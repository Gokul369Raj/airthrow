import { useEffect, useRef, useState } from "react";

// Relay audio fallback. When two peers cannot establish a direct WebRTC path
// (symmetric NAT / CGNAT / strict firewall and no TURN relay), mic audio is
// encoded as G.711 µ-law and sent over the existing signaling WebSocket relay
// (37-byte relay header + 4-byte voice header + payload). The receiver decodes
// the frames with Web Audio, so voice still works across any network distance.
const AUDIO_MAGIC = [0x41, 0x56, 0x01, 0x00];
const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;
const RELAY_CONNECT_TIMEOUT = 4500;
const RELAY_DROP_TIMEOUT = 2500;
const RELAY_PREFERRED_RATE = 16000;
const textDecoder = new TextDecoder();

const ULAW_DECODE = new Float32Array(256);
for (let value = 0; value < 256; value++) {
  const u = ~value & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + ULAW_BIAS) << exponent;
  sample -= ULAW_BIAS;
  ULAW_DECODE[value] = (sign ? -sample : sample) / 32768;
}

function encodeUlaw(float) {
  let sample = Math.round(Math.max(-1, Math.min(1, float || 0)) * 32767);
  const sign = sample < 0 ? 0x80 : 0;
  if (sign) sample = -sample;
  if (sample > ULAW_CLIP) sample = ULAW_CLIP;
  sample += ULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && !(sample & mask); mask >>= 1) exponent--;
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function makeAudioContext() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!Audio) return null;
  try {
    return new Audio();
  } catch {
    return null;
  }
}

export function useRoomVoice({ id, roomId, members, iceServers, send, sendRelay, relaySupported, report }) {
  const peers = useRef(new Map());
  const retryDelay = 4000;
  const mic = useRef(null);
  const micPending = useRef(false);
  const [micBusy, setMicBusy] = useState(false);
  const pendingSignals = useRef([]);
  const [muted, setMuted] = useState(true);
  const [streams, setStreams] = useState([]);
  const [states, setStates] = useState({});
  const room = useRef(roomId);
  room.current = roomId;
  const activeMembers = useRef(new Set());
  activeMembers.current = new Set(members.map((member) => member.id));
  const autoRoom = useRef(null);
  const relaySet = useRef(new Set());
  const relaySupportedRef = useRef(Boolean(relaySupported));
  relaySupportedRef.current = Boolean(relaySupported);
  const sendRef = useRef(send);
  sendRef.current = send;
  const sendRelayRef = useRef(sendRelay);
  sendRelayRef.current = sendRelay;
  const reportRef = useRef(report);
  reportRef.current = report;
  const sender = useRef(null);
  const player = useRef(null);

  function setPeerState(peerId, value) {
    setStates((old) => {
      if (old[peerId] === value) return old;
      const next = { ...old };
      if (value == null) delete next[peerId];
      else next[peerId] = value;
      return next;
    });
  }

  function signalPeer(peerId, data) {
    sendRef.current({ type: "discussion-voice", target: peerId, data });
  }

  function stopSender() {
    const current = sender.current;
    if (!current) return;
    sender.current = null;
    try {
      current.node.onaudioprocess = null;
      current.source.disconnect();
      current.node.disconnect();
      current.silence.disconnect();
      current.ctx.close().catch(() => {});
    } catch {}
  }

  function startSender() {
    const track = mic.current;
    if (!track || sender.current?.track === track) return;
    stopSender();
    const ctx = makeAudioContext();
    if (!ctx) return;
    let source, node, silence;
    try {
      source = ctx.createMediaStreamSource(new MediaStream([track]));
      node = ctx.createScriptProcessor(1024, 1, 1);
      silence = ctx.createGain();
      silence.gain.value = 0;
      source.connect(node);
      node.connect(silence);
      silence.connect(ctx.destination);
    } catch {
      ctx.close().catch(() => {});
      return;
    }
    // Always put 100 ms blocks of 16 kHz (1600 samples) on the wire so
    // browsers with different audio hardware rates decode at the same speed.
    const wireSamples = RELAY_PREFERRED_RATE / 10;
    const blockIn = Math.max(1, Math.round(ctx.sampleRate / 10));
    const frame = new Uint8Array(4 + wireSamples);
    frame.set(AUDIO_MAGIC, 0);
    const pending = [];
    node.onaudioprocess = (event) => {
      if (!mic.current || !relaySet.current.size) {
        pending.length = 0;
        return;
      }
      const input = event.inputBuffer.getChannelData(0);
      for (let i = 0; i < input.length; i++) pending.push(input[i]);
      while (pending.length >= blockIn) {
        for (let i = 0; i < wireSamples; i++) {
          const position = (i * blockIn) / wireSamples;
          const index = Math.floor(position);
          const next = Math.min(blockIn - 1, index + 1);
          const fraction = position - index;
          const sample = pending[index] + (pending[next] - pending[index]) * fraction;
          frame[4 + i] = encodeUlaw(sample);
        }
        pending.splice(0, blockIn);
        for (const peerId of [...relaySet.current]) sendRelayRef.current?.(peerId, frame);
      }
    };
    ctx.resume?.().catch(() => {});
    sender.current = { ctx, source, node, silence, track };
  }

  function ensurePlayer() {
    if (player.current) return player.current;
    const ctx = makeAudioContext();
    if (!ctx) return null;
    player.current = { ctx, queues: new Map() };
    ctx.resume?.().catch(() => {});
    return player.current;
  }

  function playRelay(peerId, payload) {
    const audio = ensurePlayer();
    if (!audio || !payload.length) return;
    const { ctx } = audio;
    let queue = audio.queues.get(peerId);
    if (!queue) {
      queue = { next: 0 };
      audio.queues.set(peerId, queue);
    }
    // The source buffer is always 16 kHz; the Web Audio graph resamples it to
    // the output device rate (44.1/48 kHz, etc.).
    const buffer = ctx.createBuffer(1, payload.length, RELAY_PREFERRED_RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < payload.length; i++) data[i] = ULAW_DECODE[payload[i]];
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    const now = ctx.currentTime;
    if (queue.next < now + 0.02 || queue.next > now + 0.7) queue.next = now + 0.08;
    node.start(queue.next);
    queue.next += payload.length / RELAY_PREFERRED_RATE;
  }

  function enableRelay(peerId, incoming = false) {
    if (!relaySupportedRef.current || !room.current) return;
    const peer = peers.current.get(peerId);
    if (!peer) return;
    // `incoming` is used when the other side already sends relayed audio: if it
    // chose the relay, our own WebRTC view may still say "connected" while the
    // other direction is unusable, so we must answer over the relay as well.
    if (!incoming && peer.pc.connectionState === "connected") return;
    if (relaySet.current.has(peerId)) return;
    relaySet.current.add(peerId);
    setPeerState(peerId, "relay");
    startSender();
  }

  function disableRelay(peerId) {
    if (!relaySet.current.delete(peerId)) return;
    player.current?.queues.delete(peerId);
    if (relaySet.current.size === 0) stopSender();
  }

  function armRelay(peer, delay = RELAY_CONNECT_TIMEOUT) {
    if (peer.relayTimer || !relaySupportedRef.current) return;
    peer.relayTimer = setTimeout(() => {
      peer.relayTimer = null;
      if (peers.current.get(peer.id) !== peer) return;
      if (peer.pc.connectionState !== "connected") enableRelay(peer.id);
    }, delay);
  }

  function close(peerId) {
    const peer = peers.current.get(peerId);
    if (!peer) return;
    peers.current.delete(peerId);
    clearTimeout(peer.retryTimer);
    clearTimeout(peer.answerTimer);
    clearTimeout(peer.relayTimer);
    clearTimeout(peer.leaveTimer);
    disableRelay(peerId);
    peer.pc.close();
    setStreams((old) => old.filter((item) => item.id !== peerId));
    setPeerState(peerId, null);
  }

  function ensure(peerId, initiator = false) {
    const existing = peers.current.get(peerId);
    if (existing) return existing;
    const pc = new RTCPeerConnection({ iceServers });
    const peer = { id: peerId, pc, candidates: [], queue: Promise.resolve(), sender: null, retried: false, relayTimer: null, leaveTimer: null };
    peers.current.set(peerId, peer);
    if (initiator) peer.sender = pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && peers.current.get(peerId) === peer)
        signalPeer(peerId, { candidate: candidate.toJSON() });
    };
    pc.ontrack = ({ track }) => {
      if (track.kind !== "audio") return;
      setStreams((old) => [...old.filter((item) => item.id !== peerId),
        { id: peerId, stream: new MediaStream([track]) }]);
    };
    pc.onconnectionstatechange = () => {
      if (peers.current.get(peerId) !== peer) return;
      const state = pc.connectionState;
      clearTimeout(peer.retryTimer);
      if (state === "connected") {
        peer.retried = false;
        clearTimeout(peer.relayTimer);
        peer.relayTimer = null;
        disableRelay(peerId);
      } else if (state === "failed") {
        armRelay(peer, 0);
      } else if (state === "disconnected") {
        armRelay(peer, RELAY_DROP_TIMEOUT);
      }
      if (id < peerId && !peer.retried && (state === "failed" || state === "disconnected")) {
        if (!relaySet.current.has(peerId)) setPeerState(peerId, "reconnecting");
        peer.retryTimer = setTimeout(() => {
          if (peers.current.get(peerId) === peer) {
            peer.retried = true;
            negotiate(peerId, true);
          }
        }, state === "failed" ? 0 : retryDelay);
        return;
      }
      if (relaySet.current.has(peerId) && state !== "connected") return;
      setPeerState(peerId, state);
    };
    return peer;
  }

  function negotiate(peerId, restart = false) {
    let peer;
    try { peer = ensure(peerId, true); }
    catch {
      reportRef.current("Could not establish the voice connection.");
      return;
    }
    peer.queue = peer.queue.then(async () => {
      if (peers.current.get(peerId) !== peer) return;
      if (restart && peer.pc.signalingState === "have-local-offer")
        await peer.pc.setLocalDescription({ type: "rollback" });
      if (peer.pc.signalingState !== "stable") return;
      if (!peer.sender)
        peer.sender = peer.pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
      if (mic.current) await peer.sender.replaceTrack(mic.current);
      await peer.pc.setLocalDescription(await peer.pc.createOffer(restart ? { iceRestart: true } : undefined));
      if (peers.current.get(peerId) !== peer) return;
      signalPeer(peerId, { description: peer.pc.localDescription.toJSON() });
      armRelay(peer);
      clearTimeout(peer.answerTimer);
      peer.answerTimer = setTimeout(() => {
        if (peers.current.get(peerId) !== peer || peer.pc.signalingState !== "have-local-offer") return;
        if (peer.retried) {
          if (relaySet.current.has(peerId)) return;
          setPeerState(peerId, "failed");
          return;
        }
        peer.retried = true;
        if (!relaySet.current.has(peerId)) setPeerState(peerId, "reconnecting");
        negotiate(peerId, true);
      }, 10000);
    }).catch(() => {
      if (peers.current.get(peerId) === peer && !relaySet.current.has(peerId))
        setPeerState(peerId, "failed");
    });
  }

  function receive(message) {
    if (!message.from || !message.data) return;
    if (!id || !room.current || !activeMembers.current.has(message.from) ||
        (message.room && message.room !== room.current)) {
      pendingSignals.current = [...pendingSignals.current.slice(-63), { message, at: Date.now() }];
      return;
    }
    const { from, data } = message;
    let peer;
    try { peer = ensure(from); } catch { return; }
    peer.queue = peer.queue.then(async () => {
      if (peers.current.get(from) !== peer) return;
      if (data.description) {
        await peer.pc.setRemoteDescription(data.description);
        if (data.description.type === "answer") clearTimeout(peer.answerTimer);
        for (const candidate of peer.candidates.splice(0))
          await peer.pc.addIceCandidate(candidate).catch(() => {});
        if (data.description.type === "offer") {
          armRelay(peer);
          const audio = peer.pc.getTransceivers().find((transceiver) => transceiver.receiver.track.kind === "audio");
          if (!audio) throw Error("Missing audio transceiver");
          audio.direction = "sendrecv";
          peer.sender = audio.sender;
          if (mic.current) await peer.sender.replaceTrack(mic.current);
          await peer.pc.setLocalDescription(await peer.pc.createAnswer());
          if (peers.current.get(from) === peer)
            signalPeer(from, { description: peer.pc.localDescription.toJSON() });
        }
      } else if (data.candidate) {
        if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate).catch(() => {});
        else if (peer.candidates.length < 48) peer.candidates.push(data.candidate);
      }
    }).catch(() => {
      if (peers.current.get(from) === peer && !relaySet.current.has(from))
        setPeerState(from, "failed");
    });
  }

  // Accept relay audio frames arriving on the signaling WebSocket. Returns true
  // when the frame was a voice frame so it is not passed to the file relay.
  function receiveRelay(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 37 + 5) return false;
    const view = new Uint8Array(buffer);
    if (view[36] !== 2) return false;
    if (view[37] !== AUDIO_MAGIC[0] || view[38] !== AUDIO_MAGIC[1] ||
        view[39] !== AUDIO_MAGIC[2] || view[40] !== AUDIO_MAGIC[3]) return false;
    if (!room.current) return false;
    const from = textDecoder.decode(view.subarray(0, 36));
    if (!activeMembers.current.has(from) || from === id) return false;
    let peer = peers.current.get(from);
    if (!peer) {
      try { peer = ensure(from); } catch { return false; }
    }
    // The sender only relays when its direct path with us is unusable, so treat
    // incoming relayed audio as authoritative for this peer and play it even
    // if our own connection state briefly reports connected.
    if (!relaySet.current.has(from)) enableRelay(from, true);
    playRelay(from, view.subarray(41));
    return true;
  }

  async function enableMic() {
    if (!room.current || mic.current || micPending.current) return;
    const activeRoom = room.current;
    if (!navigator.mediaDevices?.getUserMedia) {
      reportRef.current("Microphone unavailable. Allow access in your browser to speak.");
      return;
    }
    micPending.current = true;
    setMicBusy(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (room.current !== activeRoom || mic.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) return;
      mic.current = track;
      track.addEventListener("ended", () => {
        if (mic.current !== track) return;
        mic.current = null;
        setMuted(true);
        stopSender();
      }, { once: true });
      await Promise.allSettled([...peers.current.values()].map((peer) => peer.sender?.replaceTrack(track)));
      if (mic.current === track && room.current === activeRoom) {
        setMuted(false);
        if (relaySet.current.size) startSender();
      }
    } catch {
      if (room.current === activeRoom) reportRef.current("Microphone unavailable. Allow access in your browser to speak.");
    } finally {
      micPending.current = false;
      setMicBusy(false);
    }
  }

  async function disableMic() {
    if (!mic.current) return;
    mic.current.stop();
    mic.current = null;
    setMuted(true);
    stopSender();
    await Promise.allSettled([...peers.current.values()].map((peer) => peer.sender?.replaceTrack(null)));
  }

  function toggle() {
    if (!room.current || micPending.current) return;
    if (mic.current) return disableMic();
    return enableMic();
  }

  // Joining a room or answering a call starts the microphone right away so
  // people do not have to find the mic button before being heard.
  useEffect(() => {
    if (!roomId || !id || autoRoom.current === roomId) return;
    autoRoom.current = roomId;
    enableMic();
  }, [roomId, id]);

  useEffect(() => {
    if (!roomId || !id || typeof RTCPeerConnection !== "function") return;
    const targets = new Set(members.filter((member) => member.id !== id).map((member) => member.id));
    const queued = pendingSignals.current.filter((item) => Date.now() - item.at < 8000);
    pendingSignals.current = queued.filter(({ message }) => message.room !== roomId || !targets.has(message.from));
    for (const { message } of queued)
      if (message.room === roomId && targets.has(message.from)) receive(message);
    for (const [peerId, peer] of [...peers.current.entries()]) {
      if (targets.has(peerId)) {
        if (peer.leaveTimer) {
          clearTimeout(peer.leaveTimer);
          peer.leaveTimer = null;
        }
        continue;
      }
      // Member lists are synced across instances through Redis and can
      // briefly flicker; keep the audio path alive for a short grace period.
      if (!peer.leaveTimer)
        peer.leaveTimer = setTimeout(() => {
          if (peers.current.get(peerId) === peer) close(peerId);
        }, 9000);
    }
    for (const peerId of targets)
      if (id < peerId && !peers.current.has(peerId)) negotiate(peerId);
  }, [roomId, id, members]);

  useEffect(() => () => {
    autoRoom.current = null;
    mic.current?.stop();
    mic.current = null;
    micPending.current = false;
    setMicBusy(false);
    for (const peerId of [...peers.current.keys()]) close(peerId);
    relaySet.current.clear();
    stopSender();
    try { player.current?.ctx.close(); } catch {}
    player.current = null;
    setMuted(true);
  }, [roomId, id]);

  return {
    muted,
    micBusy,
    streams,
    states,
    toggle,
    receive,
    receiveRelay,
    localTrack: muted ? null : mic.current,
    retry: (peerId) => {
      if (!relaySet.current.has(peerId)) setPeerState(peerId, "reconnecting");
      if (id < peerId) negotiate(peerId, true);
      else if (!sendRef.current({ type: "discussion-voice-retry", target: peerId }) && !relaySet.current.has(peerId))
        setPeerState(peerId, "failed");
    },
    restart: (peerId) => { if (id < peerId) negotiate(peerId, true); },
  };
}

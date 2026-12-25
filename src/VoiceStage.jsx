import React, { useEffect, useRef, useState } from "react";
import { Mic, MicOff, Paperclip, PhoneOff, Send, Smile, Users } from "lucide-react";
import { profileBadge } from "./badges.js";
import { useMessageViewport } from "./messageViewport.js";

const emojiList = ["👍", "❤️", "😂", "😮", "👏", "🔥", "🎉", "👎"];

function useSpeaking(voice, self) {
  const [speaking, setSpeaking] = useState(() => new Set());
  useEffect(() => {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio || (!voice.streams.length && !voice.localTrack)) return;
    let context;
    try { context = new Audio(); } catch { return; }
    const streams = voice.localTrack
      ? [...voice.streams, { id: self, stream: new MediaStream([voice.localTrack]) }]
      : voice.streams;
    const analysers = streams.flatMap(({ id, stream }) => {
      try {
        const source = context.createMediaStreamSource(stream);
        const analyser = context.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        return [{ id, analyser, buffer: new Float32Array(512), source, last: 0 }];
      } catch { return []; }
    });
    function resume() { context.resume().catch(() => {}); }
    document.addEventListener("pointerdown", resume);
    document.addEventListener("keydown", resume);
    resume();
    const interval = setInterval(() => {
      const active = new Set();
      const now = performance.now();
      if (context.state === "running") {
        for (const entry of analysers) {
          entry.analyser.getFloatTimeDomainData(entry.buffer);
          let sum = 0;
          for (const value of entry.buffer) sum += value * value;
          if (Math.sqrt(sum / entry.buffer.length) > 0.019) entry.last = now;
          if (entry.last && now - entry.last < 620) active.add(entry.id);
        }
      }
      setSpeaking((previous) => active.size === previous.size && [...active].every((id) => previous.has(id)) ? previous : active);
    }, 100);
    return () => {
      clearInterval(interval);
      document.removeEventListener("pointerdown", resume);
      document.removeEventListener("keydown", resume);
      analysers.forEach(({ source }) => source.disconnect());
      context.close().catch(() => {});
      setSpeaking(new Set());
    };
  }, [voice.streams, voice.localTrack, self]);
  return speaking;
}

function AudioSink({ stream }) {
  const ref = useRef(null);
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const audio = ref.current;
    audio.srcObject = stream;
    audio.play().then(() => setBlocked(false)).catch(() => setBlocked(true));
    return () => { audio.srcObject = null; };
  }, [stream]);
  return <div className="voice-audio-sink"><audio ref={ref} autoPlay playsInline />{blocked && <button type="button" onClick={() => ref.current.play().then(() => setBlocked(false)).catch(() => {})}>Enable audio</button>}</div>;
}

export function VoiceStage({ state, self, voice, messages, jobs, send, onLeave, chooseFile, notice, online }) {
  const { room, members, pending } = state;
  const dialog = useRef(null);
  const messageField = useRef(null);
  useMessageViewport(dialog);
  const log = useRef(null);
  const followLatest = useRef(true);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const press = useRef(null);
  const [draft, setDraft] = useState("");
  const [recipient, setRecipient] = useState("");
  const [reactions, setReactions] = useState(false);
  const [reactionMode, setReactionMode] = useState(false);
  const [manage, setManage] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const speaking = useSpeaking(voice, self);
  const people = members.filter((person) => person.id !== self);
  const lastOther = useRef(null);
  if (room.direct && people[0]) lastOther.current = people[0];
  const other = room.direct ? people[0] || lastOther.current : null;
  const target = room.direct ? people[0]?.id : people.some((member) => member.id === recipient) ? recipient : "";
  const visible = messages.filter((item) => item.room === room.id);
  const files = jobs.filter((job) => job.direction === "Received" &&
    people.some((person) => person.id === job.peer))
    .flatMap((job) => (job.receipts || []).filter((receipt) => receipt.url)
      .map((receipt, index) => ({ ...receipt, key: job.id + ":" + index })));
  const lastMessageId = visible.at(-1)?.id;
  const lastReceiptId = files.at(-1)?.key;
  const bursts = new Map(visible.filter((item) => item.reaction && clock - (item.arrived || item.at) < 2700).map((item) => [item.sender.id, item]));
  const admin = !room.direct && room.admin.id === self;
  const title = room.direct ? other?.name || "Voice call" : room.title;
  const roomLink = new URL(`/?discussion=${room.id}`, location.origin).href;

  useEffect(() => {
    const node = dialog.current;
    const previous = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    setClock(Date.now());
    if (log.current && followLatest.current) log.current.scrollTop = log.current.scrollHeight;
    if (!followLatest.current) setHasNewMessages(true);
    const timer = setTimeout(() => setClock(Date.now()), 2800);
    return () => clearTimeout(timer);
  }, [lastMessageId, lastReceiptId]);
  useEffect(() => () => clearTimeout(press.current), []);

  function emitReaction(emoji) {
    send({ type: "discussion-reaction", target: target || undefined, emoji });
    setReactions(false);
  }
  function sendText(event) {
    event.preventDefault();
    const value = draft.trim();
    if (!value || (room.direct && !target)) return;
    const payload = emojiList.includes(value)
      ? { type: "discussion-reaction", emoji: value }
      : { type: "discussion-text", text: draft };
    if (send({ ...payload, target: target || undefined })) setDraft("");
  }

  return (
    <dialog ref={dialog} className="voice-stage" aria-label={room.direct ? "Private voice call" : "Voice room"}
      onCancel={(event) => event.preventDefault()} data-direct={room.direct}>
      <div className="voice-backdrop" aria-hidden="true" />
      <header className="voice-stage-header">
        <div>
          <small>{room.direct ? "Private call" : `${members.length} in the room`}</small>
          <h1>{title}</h1>
        </div>
        <div className="voice-controls">
          {!room.direct && (
            <button type="button" className="voice-icon" aria-label="People and room settings" aria-expanded={manage} onClick={() => setManage(!manage)}>
              <Users size={19} aria-hidden="true" />{pending.length ? <span className="voice-count">{pending.length}</span> : null}
            </button>
          )}
          <button type="button" className="voice-icon" aria-label={voice.muted ? "Turn mic on" : "Mute mic"} title={voice.muted ? "Turn mic on" : "Mute mic"}
            aria-pressed={!voice.muted} disabled={voice.micBusy || !online} onClick={voice.toggle}>{voice.muted ? <MicOff size={20} /> : <Mic size={20} />}</button>
          <button type="button" className="voice-icon voice-leave" aria-label={room.direct ? "End call" : admin ? "Close room" : "Leave room"}
            title={room.direct ? "End call" : "Leave room"} onClick={onLeave}><PhoneOff size={20} /></button>
        </div>
      </header>
      {notice && <p className="voice-notice" role="status">{notice}</p>}
      {manage && (
        <section className="voice-management" aria-label="Room settings">
          <div className="voice-share">
            <label htmlFor="stage-room-link">Room link</label>
            <input id="stage-room-link" value={roomLink} readOnly onFocus={(event) => event.target.select()} />
            <button type="button" onClick={async () => {
              try { await navigator.clipboard.writeText(roomLink); setCopied(true); }
              catch { const field = document.getElementById("stage-room-link"); field.focus(); field.select(); }
            }}>{copied ? "Copied" : "Copy link"}</button>
          </div>
          {admin && pending.map((person) => (
            <div className="voice-person-action" key={person.id}>
              <strong>{person.emoji} {person.name}</strong>
              {["approve", "deny", "block"].map((action) => (
                <button type="button" key={action} aria-label={`${action} ${person.name}`}
                  onClick={() => send({ type: "discussion-moderate", target: person.id, action })}>
                  {action === "approve" ? "Accept" : action === "deny" ? "Decline" : "Block"}
                </button>
              ))}
            </div>
          ))}
          {people.map((person) => (
            <div className="voice-person-action" key={person.id}>
              <strong>{person.emoji} {person.name}</strong>
              <button type="button" onClick={() => { setRecipient(person.id); setManage(false); messageField.current?.focus({ preventScroll: true }); }}>Message</button>
              {admin && <button type="button" onClick={() => send({ type: "discussion-moderate", target: person.id, action: "remove" })}>Remove {person.name}</button>}
              {admin && <button type="button" onClick={() => send({ type: "discussion-moderate", target: person.id, action: "block" })}>Block {person.name}</button>}
            </div>
          ))}
        </section>
      )}
      <section className="voice-participants" aria-label={room.direct ? "Caller" : "Participants"}>
        {(room.direct ? [other].filter(Boolean) : members).map((person) => {
          const audioState = voice.states[person.id] || "";
          return (
          <div className="voice-person" key={person.id} data-speaking={speaking.has(person.id)} data-audio={audioState}>
            <span className="voice-avatar">
              <img src={profileBadge(person)} alt="" />
              <span className="voice-emoji">{person.emoji}</span>
              {bursts.has(person.id) && <span key={bursts.get(person.id).id} className="voice-reaction" aria-hidden="true">{bursts.get(person.id).reaction}</span>}
            </span>
            <strong>{person.name}{person.id === self ? " (you)" : ""}</strong>
            <small title={audioState === "relay" && person.id !== self ? "Direct connection is blocked on this network — voice is relayed through the room server." : undefined}>{audioState === "relay" && person.id !== self ? "Relayed audio" : audioState === "reconnecting" ? "Reconnecting audio…" : speaking.has(person.id) ? "Speaking" : person.id === self && voice.muted ? "Mic off" : ""}</small>
            {audioState === "failed" && <button type="button" onClick={() => voice.retry(person.id)}>Retry audio</button>}
          </div>
          );
        })}
      </section>
      <div className="voice-audio-actions">
        {voice.streams.map(({ id, stream }) => <AudioSink key={id} stream={stream} />)}
      </div>
      <div className="voice-chat">
          <div className="voice-log" ref={log} role="log" aria-label="Messages" onScroll={(event) => {
            const node = event.currentTarget;
            followLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
            if (followLatest.current) setHasNewMessages(false);
          }}>
            {visible.map((item) => (
              <p key={item.id} data-self={item.sender.id === self}>
                <strong><img className="profile-mini" src={profileBadge(members.find((person) => person.id === item.sender.id) || item.sender)} alt="" />{item.sender.id === self ? "You" : item.sender.name}</strong>
                {item.to && !room.direct && <small> · to {item.to.id === self ? "you" : item.to.name}</small>}
                <span>{item.text || item.reaction}</span>
              </p>
            ))}
            {files.map((file) => (
              <p key={file.key}><a href={file.url} download={file.name}>Save {file.name}</a></p>
            ))}
          </div>
        {hasNewMessages && <button className="voice-jump" type="button" onClick={() => {
          followLatest.current = true;
          log.current.scrollTop = log.current.scrollHeight;
          setHasNewMessages(false);
        }}>Jump to latest</button>}
        {attachmentsOpen && <div className="voice-emoji-picker" aria-label="Choose file recipient">
          {people.map((person) => <button key={person.id} type="button" onClick={() => {
            setAttachmentsOpen(false); chooseFile(person);
          }}>{person.name}</button>)}
        </div>}
        {target && !room.direct && <button className="voice-recipient" type="button" onClick={() => setRecipient("")}>To {people.find((person) => person.id === target)?.name} · Send to everyone instead</button>}
        {reactions && (
          <div className="voice-emoji-picker" aria-label="Emoji options">
            <button type="button" aria-pressed={reactionMode} onClick={() => setReactionMode(!reactionMode)}>
              {reactionMode ? "Reaction" : "Add to message"}
            </button>
            {emojiList.map((emoji) => <button key={emoji} type="button" onClick={() => {
              if (reactionMode) { emitReaction(emoji); return; }
              setDraft((text) => (text + emoji).slice(0, 2000));
              setReactions(false);
              messageField.current?.focus({ preventScroll: true });
            }} aria-label={reactionMode ? `Send ${emoji} reaction` : `Add ${emoji} to message`}>{emoji}</button>)}
          </div>
        )}
        <form className="voice-composer" onSubmit={sendText}>
          <button type="button" className="voice-icon" aria-label="Emoji and reactions" aria-expanded={reactions}
            onPointerDown={() => { press.current = setTimeout(() => { setReactionMode(true); setReactions(true); }, 450); }}
            onPointerUp={() => clearTimeout(press.current)} onPointerLeave={() => clearTimeout(press.current)}
            onPointerCancel={() => clearTimeout(press.current)}
            onClick={() => { if (!reactions) setReactionMode(false); setReactions(true); }}><Smile size={20} /></button>
          <input ref={messageField} aria-label={other ? `Message ${other.name}` : "Message the room"} placeholder="Message" enterKeyHint="send"
            value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={2000} />
          <button type="button" className="voice-icon" aria-label="Send a file" disabled={!online || people.length === 0}
            onClick={() => {
              const person = people.find((member) => member.id === target);
              if (person) chooseFile(person);
              else { setReactions(false); setAttachmentsOpen(!attachmentsOpen); }
            }}><Paperclip size={18} /></button>
          <button type="submit" className="voice-icon voice-send" aria-label="Send message" disabled={!online || !draft.trim() || (room.direct && !target)}><Send size={18} /></button>
        </form>
      </div>
    </dialog>
  );
}

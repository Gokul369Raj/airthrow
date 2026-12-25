import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
const CHUNK = 65536;
const CREDIT_WINDOW = 1024 * 1024;
const MAX_BYTES = 8 * 1024 ** 3;
const MAX_FILES = 64;
const REQUEST_WAIT_MS = 25000;
const JOB_ID = /^[a-f0-9]{32}$/;
const CONTROL = /[\u0000-\u001f\u007f]/g;

function randomId() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

function cleanFileName(name) {
  if (typeof name !== "string") return "";
  return name.replace(CONTROL, "").trim().slice(0, 255);
}

function cleanFileType(type) {
  if (type == null) return "";
  if (typeof type !== "string") return null;
  const cleaned = type.replace(CONTROL, "").trim();
  return cleaned.length <= 100 ? cleaned : null;
}

/** Validate and normalize outgoing/incoming file metadata. */
function normalizeFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) return null;
  const normalized = [];
  let totalSize = 0;
  for (const file of files) {
    if (!file || typeof file !== "object") return null;
    const name = cleanFileName(file.name);
    const type = cleanFileType(file.type);
    if (!name || type === null) return null;
    if (!Number.isSafeInteger(file.size) || file.size < 0) return null;
    totalSize += file.size;
    if (totalSize > MAX_BYTES) return null;
    normalized.push({ name, size: file.size, type });
  }
  return { files: normalized, totalSize };
}

function sameFiles(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (a[i].name !== b[i].name || a[i].size !== b[i].size || a[i].type !== b[i].type)
      return false;
  return true;
}

function jobFromFiles(id, files, totalSize) {
  return {
    id,
    handoffId: null,
    name: files.length === 1 ? files[0].name : files.length + " files",
    size: totalSize,
    files: files.map((file) => ({ ...file })),
    createdAt: Date.now(),
    done: 0,
    status: "Awaiting approval",
    direction: "Received",
  };
}

export class Transfers {
  constructor(signal, update, ask, iceServers, openSink, getRelay, control) {
    this.signal = signal;
    this.update = update;
    this.ask = ask;
    this.iceServers = iceServers;
    this.openSink = openSink;
    this.getRelay = getRelay;
    this.control = control;
    this.peers = new Map();
    this.retries = new Map();
    this.signalQueues = new Map();
    this.pendingCandidates = new Map();
    this.requests = new Map();
    this.closedJobs = new Set();
  }
  rememberClosed(id) {
    this.closedJobs.add(id);
    if (this.closedJobs.size > 128) {
      const oldest = this.closedJobs.values().next().value;
      this.closedJobs.delete(oldest);
    }
  }
  receiveSignal(id, data) {
    const next = (this.signalQueues.get(id) || Promise.resolve())
      .catch(() => {})
      .then(() => this.applySignal(id, data));
    this.signalQueues.set(id, next);
    return next;
  }
  async applySignal(id, data) {
    let peer = this.peers.get(id);
    if (peer?.relay && (peer.job || peer.dcOffer || data.description?.type !== "offer"))
      return;
    if (data.description?.type === "offer") {
      if (peer?.job) {
        this.fail(peer, "Another transfer started simultaneously");
        return;
      }
      if (peer) peer.pc.close();
      peer = this.create(id);
      await this.applyDescription(peer, data.description);
      await peer.pc.setLocalDescription(await peer.pc.createAnswer());
      this.signal(id, { description: peer.pc.localDescription });
    } else if (peer && data.description) {
      await this.applyDescription(peer, data.description);
    } else if (data.candidate) {
      if (peer?.pc.remoteDescription) {
        await peer.pc.addIceCandidate(data.candidate);
        return;
      }
      const pending = this.pendingCandidates.get(id) || [];
      if (pending.length < 64) {
        pending.push(data.candidate);
        this.pendingCandidates.set(id, pending);
      }
    }
  }
  async applyDescription(peer, description) {
    await peer.pc.setRemoteDescription(description);
    const pending = this.pendingCandidates.get(peer.id) || [];
    this.pendingCandidates.delete(peer.id);
    for (const candidate of pending) await peer.pc.addIceCandidate(candidate);
  }
  create(id) {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers() }),
      p = { pc, id };
    this.peers.set(id, p);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.signal(id, { candidate: e.candidate });
    };
    pc.ondatachannel = (e) => this.bind(p, e.channel);
    pc.onconnectionstatechange = () => {
      if (
        ["failed", "disconnected", "closed"].includes(pc.connectionState) &&
        p.job
      )
        this.connectionFailed(p, "Connection lost");
    };
    return p;
  }
  bind(p, channel) {
    p.channel = channel;
    const watch = setInterval(() => {
      if (p.job && Date.now() - (p.lastProgress || p.job.createdAt) > 120000)
        this.fail(p, "Transfer timed out");
      if (channel.readyState === "closed") clearInterval(watch);
    }, 5000);
    channel.onbufferedamountlow = () => p.resume?.();
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = 256 * 1024;
    channel.onmessage = (e) => {
      const bytes =
        typeof e.data === "string" ? e.data.length * 2 : e.data.byteLength;
      p.pendingBytes = (p.pendingBytes || 0) + Math.max(bytes, 32);
      if (p.pendingBytes > 2 * 1024 ** 2) {
        if (p.job) this.fail(p, "Peer exceeded receive buffer");
        else p.pc.close();
        return;
      }
      p.queue = (p.queue || Promise.resolve())
        .then(() => {
          if (channel.readyState === "open") return this.message(p, e.data);
        })
        .catch((err) => this.fail(p, err.message))
        .finally(() => {
          p.pendingBytes -= Math.max(bytes, 32);
        });
    };
    channel.onclose = () => {
      if (p.job) this.connectionFailed(p, "Connection closed");
    };
  }
  createRelay(id, { socket, route }) {
    const encoder = new TextEncoder();
    const target = encoder.encode(id);
    const channel = {
      readyState: "open",
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
      send(data, offer = false) {
        if (socket.readyState !== WebSocket.OPEN) throw Error("Connection lost");
        const isText = typeof data === "string";
        const payload = isText ? encoder.encode(data) : new Uint8Array(data);
        if (payload.length > CHUNK) throw Error("Transfer metadata is too large.");
        const frame = new Uint8Array(37 + payload.length);
        frame.set(target);
        frame[36] = offer ? 0 : isText ? 1 : 2;
        frame.set(payload, 37);
        socket.send(frame);
      },
    };
    const p = {
      id,
      route,
      relay: true,
      pc: { close: () => { channel.readyState = "closed"; } },
    };
    this.peers.set(id, p);
    this.bind(p, channel);
    return p;
  }
  receiveRelay(frame) {
    if (frame.byteLength <= 37) return;
    const decoder = new TextDecoder();
    const id = decoder.decode(new Uint8Array(frame, 0, 36));
    const connection = this.getRelay(id);
    if (!connection) return;
    const type = new Uint8Array(frame, 36, 1)[0];
    let p = this.peers.get(id);
    if (type === 0) {
      if (p?.job || p?.dcOffer) return;
      p?.pc.close();
      p = this.createRelay(id, connection);
    }
    if (p?.relay && p.channel.readyState === "open")
      p.channel.onmessage({
        data: type === 2 ? frame.slice(37) : decoder.decode(new Uint8Array(frame, 37)),
      });
  }
  relayError(id) {
    const p = this.peers.get(id);
    if (p?.relay) this.fail(p, "The relay is busy. Try again.");
  }
  connectionFailed(p, reason) {
    if (!p.job) return;
    const connection = this.getRelay(p.id);
    if (!connection || p.relay) {
      this.fail(p, reason);
      return;
    }
    const { job, files, requestOpen, requestAccepted } = p;
    p.job = null;
    p.pc.close();
    const relay = this.createRelay(p.id, connection);
    relay.job = job;
    relay.files = files;
    relay.requestOpen = requestOpen;
    relay.requestAccepted = requestAccepted;
    this.offer(relay);
  }
  offer(p) {
    if (!p.job || p.offered || !["Awaiting approval", "Connecting"].includes(p.job.status))
      return;
    try {
      p.channel.send(
        JSON.stringify({
          type: "offer",
          job: p.job.id,
          handoffId: p.job.handoffId,
          files: p.job.files,
        }),
        p.relay,
      );
      p.offered = true;
      p.job.status = p.requestAccepted ? "Connecting" : "Awaiting approval";
      p.job.route = p.route;
      this.update({ ...p.job });
    } catch (error) {
      this.fail(p, error.message);
    }
  }
  async send(id, files, handoffId = null) {
    if (!files.length) return;
    const normalized = normalizeFiles(Array.from(files));
    if (!normalized)
      throw Error("Choose at most 64 files totaling 8 GiB or less.");
    if (this.peers.get(id)?.job)
      throw Error("A transfer is already in progress");
    const prior = this.peers.get(id);
    if (prior) prior.pc.close();
    const job = {
      id: randomId(),
      handoffId,
      name: normalized.files.length === 1 ? normalized.files[0].name : normalized.files.length + " files",
      size: normalized.totalSize,
      files: normalized.files,
      createdAt: Date.now(),
      done: 0,
      status: "Awaiting approval",
      direction: "Sent",
      peer: id,
    };
    if (!this.control?.({ type: "request", target: id, job: job.id, files: job.files }))
      throw Error("Connection unavailable. Try again after reconnecting.");
    let p;
    try {
      p = this.create(id);
      this.bind(p, p.pc.createDataChannel("files"));
    } catch (error) {
      p?.pc.close();
      const connection = this.getRelay(id);
      if (!connection) {
        this.control?.({ type: "request-cancel", job: job.id, target: id });
        throw error;
      }
      p = this.createRelay(id, connection);
    }
    p.job = job;
    p.files = Array.from(files);
    p.requestOpen = true;
    p.requestAccepted = false;
    this.retries.set(job.id, { id, files: Array.from(files) });
    if (this.retries.size > 10)
      this.retries.delete(this.retries.keys().next().value);
    this.update({ ...job });
    if (p.relay) {
      this.offer(p);
      return;
    }
    const timeout = setTimeout(() => {
      if (p.job?.status === "Awaiting approval" || p.job?.status === "Connecting")
        this.connectionFailed(p, "Could not connect to the other device.");
    }, this.getRelay(id) ? 4000 : 15000);
    p.channel.onopen = () => {
      clearTimeout(timeout);
      this.inspectRoute(p);
      this.offer(p);
    };
    try {
      await p.pc.setLocalDescription(await p.pc.createOffer());
      if (p.job && !this.signal(id, { description: p.pc.localDescription }))
        this.connectionFailed(p, "Connection unavailable");
    } catch (error) {
      clearTimeout(timeout);
      this.connectionFailed(p, error.message);
    }
  }
  async message(p, data) {
    if (typeof data === "string" && data.length > 65000)
      throw Error("Transfer metadata is too large.");
    if (typeof data !== "string") {
      if (!p.incoming || !p.job || p.job.status !== "Receiving")
        throw Error("Unexpected file data");
      const file = p.incoming[p.index];
      if (
        !file ||
        file.done + data.byteLength > file.size ||
        data.byteLength > CHUNK
      )
        throw Error("File exceeds declared size");
      await file.sink.write(data);
      p.lastProgress = Date.now();
      if (!p.job) return;
      file.hash.update(new Uint8Array(data));
      file.done += data.byteLength;
      p.job.done += data.byteLength;
      if (p.job.done - p.lastCredit >= CREDIT_WINDOW) {
        p.lastCredit = p.job.done;
        p.channel.send(JSON.stringify({ type: "credit", bytes: p.job.done }));
      }
      this.update({ ...p.job });
      return;
    }
    p.lastProgress = Date.now();
    const m = JSON.parse(data);
    if (!m || typeof m !== "object") throw Error("Invalid transfer message");
    if (m.type === "offer") {
      const normalized = normalizeFiles(m.files);
      if (
        typeof m.job !== "string" ||
        !JOB_ID.test(m.job) ||
        !normalized ||
        (m.handoffId != null && typeof m.handoffId !== "string")
      ) {
        this.rejectChannel(p, "File size or metadata exceeds receiver limits");
        return;
      }
      const req = this.requests.get(m.job);
      if (this.closedJobs.has(m.job)) {
        this.rejectChannel(p, "Request closed");
        this.rememberClosed(m.job);
        return;
      }
      if (req) {
        if (req.from !== p.id || !sameFiles(req.files, normalized.files)) {
          // Never accept data that differs from what the receiver approved.
          this.rejectChannel(p, "Transfer details changed after approval");
          if (req.from === p.id) this.closeIncoming(req, "Transfer details changed");
          return;
        }
        if (p.job && p.job.id !== req.job.id) {
          this.rejectChannel(p, "Another transfer is already in progress");
          return;
        }
        p.job = req.job;
        p.dcOffer = { files: normalized.files };
        if (p.job.status === "Awaiting approval") this.update({ ...p.job });
        if (req.state === "accepted") {
          this.accept(p, normalized.files).catch((e) => this.fail(p, e.message));
        } else if (req.state === "declined") {
          this.rejectChannel(p, "Declined");
        }
        return;
      }
      if (p.job) {
        this.rejectChannel(p, "Another transfer is already in progress");
        return;
      }
      // Compatibility path for peers that offer over the channel without a relayed request.
      const job = jobFromFiles(m.job, normalized.files, normalized.totalSize);
      job.handoffId = typeof m.handoffId === "string" ? m.handoffId : null;
      job.peer = p.id;
      p.job = job;
      p.dcOffer = { files: normalized.files };
      this.update({ ...job });
      this.ask({ ...job }, (accepted) => {
        if (!p.job || p.job.id !== job.id) return;
        if (!accepted) {
          this.rejectChannel(p, "Declined");
          this.fail(p, "Declined", false);
          return;
        }
        this.accept(p, normalized.files).catch((e) => this.fail(p, e.message));
      });
    } else if (m.type === "accept") {
      if (
        p.files &&
        p.job &&
        ["Awaiting approval", "Connecting"].includes(p.job.status)
      ) {
        p.requestOpen = false;
        this.write(p).catch((e) => this.fail(p, e.message));
      }
    } else if (m.type === "credit") {
      if (
        p.job?.status === "Sending" &&
        Number.isSafeInteger(m.bytes) &&
        m.bytes >= p.acked &&
        m.bytes <= p.job.done
      ) {
        p.acked = m.bytes;
        p.job.confirmed = m.bytes;
        this.update({ ...p.job });
        p.resume?.();
      }
    } else if (m.type === "file-end") {
      const f = p.incoming?.[p.index];
      if (!f || f.done !== f.size) throw Error("Incomplete file");
      if (bytesToHex(f.hash.digest()) !== m.hash)
        throw Error("Integrity check failed");
      p.index++;
      p.lastCredit = p.job.done;
      p.channel.send(JSON.stringify({ type: "credit", bytes: p.job.done }));
    } else if (m.type === "complete") {
      if (!p.incoming || p.index !== p.incoming.length)
        throw Error("Incomplete transfer");
      p.job.receipts = [];
      for (const f of p.incoming) {
        const receipt = await f.sink.end(true);
        if (!p.job) return;
        if (receipt) p.job.receipts.push(receipt);
        f.sink = null;
      }
      p.channel.send(JSON.stringify({ type: "ack" }));
      this.finish(p);
    } else if (m.type === "ack" && p.awaitingAck) this.finish(p);
    else if (m.type === "reject" || m.type === "cancel")
      this.fail(
        p,
        typeof m.reason === "string" && m.reason
          ? m.reason.slice(0, 160)
          : m.type === "reject"
            ? "Declined"
            : "Cancelled",
        false,
      );
  }
  rejectChannel(p, reason) {
    try {
      if (p.channel?.readyState === "open")
        p.channel.send(JSON.stringify({ type: "reject", reason }));
    } catch {}
  }
  /** Handle signaling-layer request/response messages from the server. */
  handleControl(m) {
    if (!m || typeof m.type !== "string") return;
    if (m.type === "request") {
      this.receiveRequest(m);
    } else if (m.type === "request-result") {
      const p = this.peers.get(m.from);
      if (!p?.job || p.job.id !== m.job || !JOB_ID.test(m.job)) return;
      if (m.accepted === true) {
        p.requestAccepted = true;
        if (p.job.status === "Awaiting approval") {
          p.job.status = "Connecting";
          this.update({ ...p.job });
        }
        return;
      }
      const reason =
        m.reason === "expired"
          ? "Request expired"
          : m.reason === "receiver-left"
            ? "Connection lost"
            : "Declined";
      p.requestOpen = false;
      this.fail(p, reason, false);
    } else if (m.type === "request-error") {
      if (typeof m.job !== "string" || !JOB_ID.test(m.job)) return;
      for (const p of this.peers.values()) {
        if (p.job?.id !== m.job) continue;
        const message =
          typeof m.message === "string" && m.message
            ? m.message.slice(0, 160)
            : "Request failed";
        p.requestOpen = false;
        this.fail(p, message, false);
        return;
      }
    } else if (m.type === "request-closed") {
      if (typeof m.job !== "string" || !JOB_ID.test(m.job)) return;
      const req = this.requests.get(m.job);
      if (!req || req.from !== m.from) return;
      const status =
        m.reason === "expired"
          ? "Request expired"
          : req.state === "accepted"
            ? "Connection lost"
            : "Cancelled";
      this.closeIncoming(req, status);
    }
  }
  receiveRequest(m) {
    if (
      typeof m.job !== "string" ||
      !JOB_ID.test(m.job) ||
      typeof m.from !== "string" ||
      this.requests.has(m.job) ||
      this.closedJobs.has(m.job)
    )
      return;
    const normalized = normalizeFiles(m.files);
    const expiresAt = Number(m.expiresAt);
    if (
      !normalized ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now() + 500 ||
      m.totalSize !== normalized.totalSize ||
      [...this.requests.values()].some((req) => req.state === "pending")
    ) {
      if (normalized && typeof m.from === "string")
        this.control?.({
          type: "request-response",
          job: m.job,
          from: m.from,
          accept: false,
        });
      return;
    }
    const job = jobFromFiles(m.job, normalized.files, normalized.totalSize);
    job.peer = m.from;
    job.expiresAt = Math.min(expiresAt, Date.now() + 300000);
    if (typeof m.name === "string" && m.name.trim())
      job.senderName = m.name.slice(0, 48);
    const req = {
      job,
      from: m.from,
      files: normalized.files,
      state: "pending",
      timer: null,
    };
    this.requests.set(job.id, req);
    this.update({ ...job });
    this.ask({ ...job, files: job.files.map((file) => ({ ...file })) }, (accepted) => {
      this.respondToRequest(req, accepted);
    });
  }
  respondToRequest(req, accepted) {
    if (req.state !== "pending" || !this.requests.has(req.job.id)) return;
    req.state = accepted ? "accepted" : "declined";
    if (req.timer) clearTimeout(req.timer);
    req.timer = null;
    const p = this.peers.get(req.from);
    if (!this.control?.({
      type: "request-response",
      job: req.job.id,
      from: req.from,
      accept: accepted,
    })) {
      this.closeIncoming(req, "Connection lost");
      return;
    }
    if (!accepted) {
      this.rememberClosed(req.job.id);
      if (p && p.job === req.job && p.channel?.readyState === "open") {
        this.rejectChannel(p, "Declined");
        this.fail(p, "Declined", false);
      } else {
        this.update({ ...req.job, status: "Declined" });
        if (p && p.job === req.job) {
          p.job = null;
          p.pc.close();
        }
      }
      this.requests.delete(req.job.id);
      return;
    }
    if (p?.dcOffer) {
      this.accept(p, p.dcOffer.files).catch((e) => this.fail(p, e.message));
      return;
    }
    req.job.status = "Connecting";
    this.update({ ...req.job });
    req.timer = setTimeout(() => {
      if (req.state !== "accepted" || this.requests.get(req.job.id) !== req || p?.dcOffer)
        return;
      this.closeIncoming(req, "Connection lost");
    }, REQUEST_WAIT_MS);
    req.timer.unref?.();
  }
  closeIncoming(req, status) {
    if (req.timer) clearTimeout(req.timer);
    req.timer = null;
    if (this.requests.get(req.job.id) === req) this.requests.delete(req.job.id);
    this.rememberClosed(req.job.id);
    const p = this.peers.get(req.from);
    if (p && p.job === req.job && !["Sending", "Receiving", "Completed"].includes(status)) {
      p.job = null;
      p.dcOffer = null;
      p.pc.close();
    }
    this.update({ ...req.job, status });
  }
  async inspectRoute(p) {
    if (p.relay) return;
    try {
      const stats = await p.pc.getStats();
      const transport = [...stats.values()].find(
        (item) => item.type === "transport" && item.selectedCandidatePairId,
      );
      const pair = transport
        ? stats.get(transport.selectedCandidatePairId)
        : [...stats.values()].find(
            (item) =>
              item.type === "candidate-pair" &&
              item.nominated &&
              item.state === "succeeded",
          );
      if (pair) {
        const types = [
          stats.get(pair.localCandidateId)?.candidateType,
          stats.get(pair.remoteCandidateId)?.candidateType,
        ];
        p.route = types.includes("relay")
          ? "TURN relay"
          : types.every(Boolean)
            ? "Direct"
            : "Path unknown";
      }
    } catch {}
  }
  async accept(p, files) {
    if (!p.job) return;
    const req = this.requests.get(p.job.id);
    if (req) {
      if (req.timer) clearTimeout(req.timer);
      req.timer = null;
      this.requests.delete(p.job.id);
    }
    this.inspectRoute(p);
    p.incoming = [];
    p.index = 0;
    p.lastCredit = 0;
    for (const file of files) {
      if (!p.job) return;
      const sink = await this.openSink(file, p.job.id);
      if (!p.job) {
        await sink.end(false);
        return;
      }
      p.incoming.push({ ...file, done: 0, hash: sha256.create(), sink });
    }
    p.job.status = "Receiving";
    p.job.started = Date.now();
    p.dcOffer = null;
    this.update({ ...p.job });
    p.channel.send(JSON.stringify({ type: "accept" }));
  }
  async write(p) {
    p.job.status = "Sending";
    p.requestOpen = false;
    p.acked = 0;
    p.job.started = Date.now();
    this.update({ ...p.job });
    for (const file of p.files) {
      const hash = sha256.create();
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        if (!p.job || p.channel.readyState !== "open") return;
        while (
          p.channel.bufferedAmount > 512 * 1024 ||
          p.job.done - p.acked >= CREDIT_WINDOW
        ) {
          await new Promise((resolve) => {
            const timer = setTimeout(() => p.resume?.(), 250);
            p.resume = () => {
              clearTimeout(timer);
              p.resume = null;
              resolve();
            };
          });
          if (!p.job) return;
        }
        const bytes = await file.slice(offset, offset + CHUNK).arrayBuffer();
        if (!p.job) return;
        if (bytes.byteLength !== Math.min(CHUNK, file.size - offset))
          throw Error("Source file changed during transfer");
        hash.update(new Uint8Array(bytes));
        p.channel.send(bytes);
        p.job.done += bytes.byteLength;
        p.lastProgress = Date.now();
        this.update({ ...p.job });
      }
      if (!p.job) return;
      p.channel.send(
        JSON.stringify({ type: "file-end", hash: bytesToHex(hash.digest()) }),
      );
    }
    if (p.job) {
      p.awaitingAck = true;
      p.channel.send(JSON.stringify({ type: "complete" }));
    }
  }
  finish(p) {
    if (!p.job) return;
    const request = this.requests.get(p.job.id);
    if (request) {
      if (request.timer) clearTimeout(request.timer);
      this.requests.delete(p.job.id);
    }
    this.rememberClosed(p.job.id);
    this.retries.delete(p.job.id);
    p.requestOpen = false;
    p.dcOffer = null;
    this.update({
      ...p.job,
      status: "Completed",
      done: p.job.size,
      route: p.route,
    });
    p.job = null;
    p.files = null;
    p.incoming = null;
    p.offered = false;
    p.awaitingAck = false;
    if (p.relay) p.pc.close();
  }
  fail(p, status, notify = true) {
    if (!p.job) return;
    const job = p.job;
    if (p.requestOpen) {
      p.requestOpen = false;
      this.control?.({ type: "request-cancel", job: job.id, target: p.id });
    }
    this.rememberClosed(job.id);
    if (notify && p.channel?.readyState === "open")
      try {
        p.channel.send(JSON.stringify({ type: "cancel" }));
      } catch {}
    this.update({ ...job, status });
    const incoming = p.incoming;
    p.job = null;
    p.files = null;
    p.incoming = null;
    p.dcOffer = null;
    p.requestOpen = false;
    p.requestAccepted = false;
    p.pc.close();
    for (const file of incoming || []) file.sink?.end(false).catch(() => {});
  }
  reset() {
    for (const p of this.peers.values()) {
      p.requestOpen = false;
      if (p.job) this.fail(p, "Connection lost", false);
      p.pc.close();
    }
    for (const req of [...this.requests.values()]) {
      if (req.timer) clearTimeout(req.timer);
      this.requests.delete(req.job.id);
      this.update({ ...req.job, status: "Connection lost" });
    }
    this.peers.clear();
    this.signalQueues.clear();
    this.pendingCandidates.clear();
    this.closedJobs.clear();
  }
  disconnectMissing(ids) {
    for (const id of this.pendingCandidates.keys())
      if (!ids.includes(id)) this.pendingCandidates.delete(id);
    for (const req of [...this.requests.values()]) {
      if (ids.includes(req.from)) continue;
      if (req.timer) clearTimeout(req.timer);
      this.requests.delete(req.job.id);
      this.update({ ...req.job, status: "Connection lost" });
    }
    for (const [id, p] of this.peers)
      if (!ids.includes(id)) {
        if (p.job) this.fail(p, "Connection lost");
        p.pc.close();
        this.peers.delete(id);
        this.signalQueues.delete(id);
      }
  }
  canRetry(id) {
    return this.retries.has(id);
  }
  retry(id) {
    const retry = this.retries.get(id);
    if (!retry)
      return Promise.reject(Error("Original files are no longer available"));
    return this.send(retry.id, retry.files);
  }
  cancel(id) {
    for (const p of this.peers.values())
      if (p.job?.id === id) this.fail(p, "Cancelled");
    for (const req of [...this.requests.values()])
      if (req.job.id === id) {
        this.respondToRequest(req, false);
        this.update({ ...req.job, status: "Cancelled" });
      }
  }
}

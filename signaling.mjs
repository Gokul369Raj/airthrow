import { validBadge } from "./src/badges.js";
import { createDiscussions, guestIdentity, nearbyPeople, nearbyProfiles, validEmoji } from "./discussions.mjs";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { randomBytes, randomUUID, createHmac, createHash } from "node:crypto";
import { WebSocketServer } from "ws";

const inviteTtl = 300000;
const requestTtlDefault = 60000;
const maxFiles = 64;
const maxFileName = 255;
const maxFileType = 100;
const maxTransferBytes = 8 * 1024 ** 3;
const maxPendingRequests = 512;
const pendingPerSender = 4;
const maxSocketsPerIp = 48;
const maxConnectsPerMinutePerIp = 240;
const maxMessagesPerWindow = 150;
const messageWindowMs = 10000;
const maxRequestsPerMinute = 12;
const pairingLimitPerMinute = 60;
const requestLimitPerMinutePerIp = 120;
const cleanNameChars = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const privateIp =
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

const send = (ws, message) => {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // A closing socket must never take down the signaling loop.
  }
};

export const validJobId = (value) => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

/** Strip control and bidi-override characters and bound display names. */
export function cleanName(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(cleanNameChars, "").replace(/\s+/g, " ").trim();
  const length = Array.from(cleaned).length;
  if (!length || length > 32) return null;
  return cleaned;
}

/** Validate and normalize transfer file metadata (no unknown fields forwarded). */
export function normalizeFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > maxFiles) return null;
  const normalized = [];
  let totalSize = 0;
  for (const file of files) {
    if (!file || typeof file !== "object" || Array.isArray(file)) return null;
    if (typeof file.name !== "string") return null;
    const name = file.name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!name || name.length > maxFileName) return null;
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxTransferBytes) return null;
    totalSize += file.size;
    if (totalSize > maxTransferBytes) return null;
    const type = file.type == null ? "" : file.type;
    if (typeof type !== "string" || type.length > maxFileType || /[\u0000-\u001f\u007f]/.test(type)) return null;
    normalized.push({ name, size: file.size, type });
  }
  return { files: normalized, totalSize };
}

export const validSignal = (data) =>
  Boolean(data && typeof data === "object" && !Array.isArray(data)) &&
  ((["offer", "answer"].includes(data?.description?.type) &&
    typeof data.description.sdp === "string" &&
    data.description.sdp.length > 0 &&
    data.description.sdp.length <= 56000 &&
    !data.candidate) ||
    (!data?.description &&
      typeof data?.candidate?.candidate === "string" &&
      data.candidate.candidate.length <= 2048 &&
      Object.keys(data.candidate).every((key) =>
        ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(key),
      )));

/** Hash a saved-pair key so only opaque digests are kept or shared. */
export function hashPairKey(key) {
  return createHash("sha256").update(key).digest("hex");
}

export function savedKeys(keys) {
  return new Set(
    Array.isArray(keys)
      ? keys
          .slice(0, 32)
          .filter((key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
          .map(hashPairKey)
      : [],
  );
}

export function iceServers(env) {
  const servers = [];
  const urls = (value) =>
    (value || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  const stun = urls(env.AIRWEB_STUN_URLS);
  const turn = urls(env.AIRWEB_TURN_URLS);
  if (stun.length) servers.push({ urls: stun });
  if (turn.length && env.AIRWEB_TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + 3600}:${randomUUID()}`;
    const credential = createHmac("sha1", env.AIRWEB_TURN_SECRET)
      .update(username)
      .digest("base64");
    servers.push({ urls: turn, username, credential });
  } else if (turn.length && env.AIRWEB_TURN_USERNAME && env.AIRWEB_TURN_CREDENTIAL) {
    servers.push({
      urls: turn,
      username: String(env.AIRWEB_TURN_USERNAME),
      credential: String(env.AIRWEB_TURN_CREDENTIAL),
    });
  }
  return servers;
}

/** Idle peers cannot match any discovery rule. */
export function hasDiscoveryScope(peer) {
  return Boolean(peer.room || (peer.nearby && peer.lan) || peer.geo || peer.savedPairs.size);
}

/** Number of reverse proxies trusted to supply X-Forwarded-* headers (0 = none). */
export function trustProxyHops(env = process.env) {
  const hops = Number(env.AIRWEB_TRUST_PROXY || 0);
  return Number.isInteger(hops) && hops > 0 && hops <= 2 ? hops : 0;
}

/** Whether the original client connection reached us over TLS. */
export function requestIsSecure(req, env = process.env) {
  if (req.socket?.encrypted) return true;
  if (!trustProxyHops(env)) return false;
  const proto = String(req.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return proto === "https";
}

/** Client address derived from the socket, or from trusted proxy headers only. */
export function clientIp(req, env = process.env) {
  const direct = req.socket?.remoteAddress?.replace(/^::ffff:/, "") || "unknown";
  const hops = trustProxyHops(env);
  if (!hops) return direct;
  const forwarded = String(req.headers?.["x-forwarded-for"] || "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => isIP(item));
  const index = forwarded.length - hops;
  return index >= 0 ? forwarded[index].replace(/^::ffff:/, "") : direct;
}

export function parseOrigins(value) {
  const origins = new Set();
  for (const item of String(value || "").split(",")) {
    const raw = item.trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      const local = /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
      if (url.pathname !== "/" || url.search || url.hash) continue;
      if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) continue;
      origins.add(url.origin);
    } catch {
      // Ignore malformed entries instead of widening access.
    }
  }
  return origins;
}

export function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max
    ? Math.floor(number)
    : fallback;
}

export function attachWebSignaling(server, env = process.env, options = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 65536 + 37,
    perMessageDeflate: false,
  });
  const peers = new Map(),
    invites = new Map(),
    requests = new Map(),
    accepted = new Map(),
    pendingPairs = new Map(),
    ipLimits = new Map(),
    ipRequestLimits = new Map(),
    ipConnectLimits = new Map(),
    ipSockets = new Map();
  const origins = parseOrigins(env.AIRWEB_ORIGINS);
  const nearbyEnabled = env.AIRWEB_NEARBY !== "0";
  const maxSockets = boundedInteger(env.AIRWEB_MAX_SOCKETS, 256, 48, 5000);
  const requestTtl = boundedInteger(env.AIRWEB_REQUEST_TTL_MS, requestTtlDefault, 500, 300000);
  const trustProxy = trustProxyHops(env);

  function windowed(map, key, now, windowMs, limit) {
    const current = map.get(key);
    const next = current && current.expiry > now ? current : { count: 0, expiry: now + windowMs };
    map.set(key, next);
    return ++next.count <= limit;
  }

  function scope(peer) {
    return peer.room || (peer.nearby ? peer.lan : null);
  }
  function sharedPairKey(a, b) {
    if (a.room || b.room || a.origin !== b.origin) return null;
    for (const key of a.savedPairs) if (b.savedPairs.has(key)) return key;
    return null;
  }
  function remembers(a, b) {
    return sharedPairKey(a, b) !== null;
  }
  function eligible(a, b) {
    return (
      ((scope(a) && scope(a) === scope(b)) || remembers(a, b) || (!a.room && !b.room && nearbyPeople(a, b))) &&
      !a.blocked.has(b.id) &&
      !b.blocked.has(a.id)
    );
  }
  function relayRoute(a, b) {
    if (!eligible(a, b)) return null;
    if ((a.room || remembers(a, b) || nearbyPeople(a, b)) && a.internetOrigin && a.internetOrigin === b.internetOrigin)
      return "Internet relay";
    if (a.nearby && b.nearby && a.lan && a.lan === b.lan) {
      if (!a.lan.startsWith("hosted:")) return "Local relay";
      if (a.internetOrigin && a.internetOrigin === b.internetOrigin) return "Internet relay";
    }
    return null;
  }
  let presenceTimer;
  function presence() {
    if (presenceTimer) return;
    presenceTimer = setTimeout(flushPresence, 35);
    presenceTimer.unref();
  }

  function flushPresence() {
    presenceTimer = null;
    const discoverable = [...peers.values()].filter(hasDiscoveryScope);
    for (const peer of peers.values())
      send(peer.ws, {
        type: "presence",
        room: !!peer.room,
        roomCode: peer.room?.startsWith("group:") ? peer.room.slice(6) : null,
        nearby: peer.nearby,
        nearbyProfiles: nearbyProfiles(peer, discoverable),
        devices: (hasDiscoveryScope(peer) ? discoverable : [])
          .filter((other) => other !== peer && eligible(peer, other))
          .map((other) => {
            const pairId = sharedPairKey(peer, other);
            return {
              id: other.id,
              name: other.name,
              kind: other.kind,
              emoji: validEmoji(other.emoji),
              avatar: validBadge(other.avatar),
              relay: relayRoute(peer, other),
              remembered: pairId !== null,
              ...(pairId ? { pairId } : {}),
            };
          }),
      });
  }
  const discussions = createDiscussions({
    peers: () => peers.values(),
    find: (id) => peers.get(id),
    send: (id, message) => { const target = peers.get(id); if (target) send(target.ws, message); },
    dispatch: (id, action) => {
      const target = peers.get(id);
      if (!target) return false;
      return discussions.incoming(target, action).then(() => true);
    },
    changed: presence,
    validSignal,
    eligible,
  });
  function pendingTo(target) {
    for (const request of requests.values()) if (request.to === target) return request;
    return null;
  }
  function pendingFrom(sender) {
    let count = 0;
    for (const request of requests.values()) if (request.from === sender) count++;
    return count;
  }
  function expireRequest(request) {
    if (requests.get(request.job) !== request) return;
    requests.delete(request.job);
    clearTimeout(request.timer);
    send(request.to.ws, {
      type: "request-closed",
      job: request.job,
      from: request.from.id,
      reason: "expired",
    });
    send(request.from.ws, {
      type: "request-result",
      job: request.job,
      from: request.to.id,
      accepted: false,
      reason: "expired",
    });
  }
  function resolveRequest(request, approved, reason) {
    requests.delete(request.job);
    clearTimeout(request.timer);
    if (approved) {
      accepted.set(request.job, {
        from: request.from,
        to: request.to,
        expiry: Date.now() + requestTtl,
      });
      if (accepted.size > maxPendingRequests) {
        const oldest = accepted.keys().next().value;
        accepted.delete(oldest);
      }
      send(request.from.ws, {
        type: "request-result",
        job: request.job,
        from: request.to.id,
        accepted: true,
      });
    } else {
      send(request.from.ws, {
        type: "request-result",
        job: request.job,
        from: request.to.id,
        accepted: false,
        ...(reason ? { reason } : {}),
      });
    }
  }
  function closeRequest(request, reason) {
    requests.delete(request.job);
    clearTimeout(request.timer);
    send(request.to.ws, {
      type: "request-closed",
      job: request.job,
      from: request.from.id,
      reason,
    });
  }

  server.on("upgrade", (req, socket, head) => {
    const pathname = req.url?.split("?")[0];
    if (pathname !== "/web-signal" && pathname !== "/api/web-signal") {
      if (options.standalone) socket.destroy();
      return;
    }
    socket.on("error", () => socket.destroy());
    const reject = () => {
      try {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      } catch {
        socket.destroy();
      }
    };
    const origin = req.headers.origin;
    const secure = requestIsSecure(req, env);
    const expected = `${secure ? "https" : "http"}://${req.headers.host}`;
    const ip = clientIp(req, env);
    const now = Date.now();
    if (
      !origin ||
      (origins.size ? !origins.has(origin) : origin !== expected) ||
      wss.clients.size >= maxSockets ||
      (ipSockets.get(ip) || 0) >= maxSocketsPerIp ||
      !windowed(ipConnectLimits, ip, now, 60000, maxConnectsPerMinutePerIp)
    ) {
      reject();
      return;
    }
    try {
      wss.handleUpgrade(req, socket, head, (ws) =>
        wss.emit("connection", ws, req, { ip, secure }),
      );
    } catch {
      socket.destroy();
    }
  });

  wss.on("connection", (ws, req, context = {}) => {
    const id = randomUUID();
    const ip = context.ip || clientIp(req, env);
    const secure = context.secure ?? requestIsSecure(req, env);
    ipSockets.set(ip, (ipSockets.get(ip) || 0) + 1);
    // Accept LAN discovery only on the server's directly addressed private interface.
    const localIp = req.socket.localAddress?.replace(/^::ffff:/, "");
    const subnet = (address) => address.split(".").slice(0, 3).join(".");
    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter((entry) => entry && entry.family === "IPv4" && !entry.internal && privateIp.test(entry.address))
      .map((entry) => entry.address);
    const hostHeader = req.headers.host || "";
    const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    const directLan = Boolean(
      localIp &&
        privateIp.test(ip) &&
        addresses.includes(localIp) &&
        host === localIp &&
        subnet(ip) === subnet(localIp),
    );
    // A local editor preview can join the LAN only when its destination is unambiguous.
    const localPreview =
      /^127\./.test(ip) &&
      /^127\./.test(localIp ?? "") &&
      /^(localhost|127\.0\.0\.1)$/.test(host) &&
      addresses.length === 1;
    const lanAddress =
      nearbyEnabled && !origins.size
        ? directLan
          ? localIp
          : localPreview
            ? addresses[0]
            : null
        : null;
    const lan = lanAddress ? "lan:" + subnet(lanAddress) : null;
    const lanUrl = lanAddress
      ? `${secure ? "https" : "http"}://${lanAddress}:${req.socket.localPort}/`
      : null;
    const origin = req.headers.origin;
    // HTTPS origins always qualify; plain HTTP is accepted only for loopback so
    // local development and tests can exercise the relay without TLS.
    const localOrigin = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const internetOrigin =
      env.AIRWEB_INTERNET_RELAY === "1" &&
      (origins.size ? origins.has(origin) : origin === `${secure ? "https" : "http"}://${req.headers.host}`) &&
      (origin.startsWith("https://") || localOrigin) &&
      (secure || /^(127\.0\.0\.1|::1)$/.test(ip))
        ? origin
        : null;
    const peer = {
      id,
      ws,
      ip,
      lan,
      internetOrigin,
      origin,
      canRemember:
        origin.startsWith("https://") ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin),
      savedPairs: new Set(),
      nearby: Boolean(lan),
      room: null,
      blocked: new Set(),
      name: null,
      kind: "desktop",
      alive: true,
    };
    let offerCount = 0,
      offerWindow = Date.now(),
      requestCount = 0,
      requestWindow = Date.now(),
      messages = 0,
      windowStart = Date.now();
    let closed = false;
    const identifyTimer = setTimeout(() => {
      if (!peer.name) ws.close(1008, "Identify timeout");
    }, 10000);
    identifyTimer.unref?.();

    function allowOffer() {
      if (Date.now() - offerWindow >= 60000) {
        offerWindow = Date.now();
        offerCount = 0;
      }
      if (++offerCount <= 12) return true;
      send(ws, { type: "error", message: "Too many transfer requests. Try again shortly." });
      return false;
    }
    function allowRequest() {
      const now = Date.now();
      if (now - requestWindow >= 60000) {
        requestWindow = now;
        requestCount = 0;
      }
      return (
        ++requestCount <= maxRequestsPerMinute &&
        windowed(ipRequestLimits, ip, now, 60000, requestLimitPerMinutePerIp)
      );
    }

    ws.on("pong", () => {
      peer.alive = true;
    });
    ws.on("error", () => {
      try {
        ws.terminate();
      } catch {}
    });
    send(ws, {
      type: "welcome",
      id,
      nearbyAvailable: !!lan,
      lanUrl,
      internetAvailable: Boolean(internetOrigin),
      canRemember: peer.canRemember,
      iceServers: iceServers(env),
      requestTtl,
    });

    ws.on("message", (raw, binary) => {
      if (closed) return;
      if (binary) {
        if (raw.length <= 37 || raw[36] > 2) return;
        const target = peers.get(raw.toString("ascii", 0, 36));
        if (!target || target === peer || !relayRoute(peer, target)) return;
        if (raw[36] === 0 && !allowOffer()) return;
        if (target.ws.readyState !== 1) return;
        if (target.ws.bufferedAmount > 2 * 1024 ** 2) {
          send(ws, { type: "relay-error", from: target.id });
          return;
        }
        raw.write(id, 0, 36, "ascii");
        try {
          target.ws.send(raw, { binary: true });
        } catch {}
        return;
      }
      if (Date.now() - windowStart >= messageWindowMs) {
        messages = 0;
        windowStart = Date.now();
      }
      if (raw.length > 65536 || ++messages > maxMessagesPerWindow) {
        ws.close(1008, "Message limit");
        return;
      }
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        send(ws, { type: "error", message: "Invalid signaling message." });
        return;
      }
      if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.type !== "string") return;
      if (m.type === "ping") {
        send(ws, { type: "pong" });
        return;
      }

      if (m.type === "identify" || m.type === "rename") {
        const name = cleanName(m.name);
        if (!name) return;
        peer.name = name;
        peer.kind = ["phone", "tablet", "desktop"].includes(m.kind) ? m.kind : "desktop";
        if (m.type === "identify") {
          if (peer.canRemember) peer.savedPairs = savedKeys(m.savedPairs);
          peer.guest = guestIdentity(m.guest, peer.id);
          peer.discussionSession = guestIdentity(m.discussionSession, peer.id);
          peer.emoji = validEmoji(m.emoji);
          peer.avatar = validBadge(m.avatar);
        }
        clearTimeout(identifyTimer);
        peers.set(id, peer);
        if (m.type === "identify") discussions.restore(peer).catch(() => {});
        presence();
        return;
      }
      if (!peer.name) return;

      if (m.type === "pair-ready") {
        const pending = pendingPairs.get(peer.id);
        if (
          pending &&
          pending.from === peer &&
          pending.expiry > Date.now() &&
          peers.get(pending.other.id) === pending.other &&
          pending.other.savedPairs.size < 32
        ) {
          pendingPairs.delete(peer.id);
          pending.other.savedPairs.add(pending.keyHash);
          send(pending.other.ws, { type: "remembered", key: pending.key, name: peer.name });
          send(pending.other.ws, { type: "paired" });
          presence();
        }
      } else if (m.type === "saved-pairs" && peer.canRemember) {
        peer.savedPairs = savedKeys(m.keys);
        presence();
      } else if (
        m.type === "forget" &&
        typeof m.key === "string" &&
        peer.savedPairs.delete(hashPairKey(m.key))
      ) {
        presence();
      } else if (m.type.startsWith("discussion-")) {
        discussions.handle(peer, m).catch(() => send(ws, { type: "discussion-feedback", message: "Could not update the discussion." }));
        return;
      } else if (m.type === "nearby" && lan) {
        peer.nearby = m.enabled === true;
        presence();
      } else if (
        (m.type === "leave" && !peer.room?.startsWith("discussion:")) ||
        (m.type === "leave-room" && peer.room?.startsWith("group:"))
      ) {
        peer.room = null;
        if (m.type === "leave") peer.nearby = false;
        for (const [code, invite] of invites) if (invite.peer === peer) invites.delete(code);
        presence();
      } else if (["create", "join", "create-room", "join-room"].includes(m.type)) {
        if (peer.room?.startsWith("discussion:")) {
          send(ws, { type: "error", message: "Leave the voice room before opening a file-sharing session." });
          return;
        }
        const now = Date.now();
        if (!windowed(ipLimits, ip, now, 60000, pairingLimitPerMinute)) {
          send(ws, { type: "error", message: "Too many pairing attempts. Try again in a minute." });
          return;
        }
        if (m.type === "create-room" || m.type === "join-room") {
          let code = typeof m.code === "string" ? m.code.trim().toUpperCase() : "";
          if (m.type === "create-room") {
            do {
              code = "ROOM-" + randomBytes(4).toString("hex").toUpperCase();
            } while ([...peers.values()].some((member) => member.room === "group:" + code));
          } else {
            if (!/^ROOM-[A-F0-9]{8}$/.test(code)) {
              send(ws, { type: "error", message: "That room is unavailable or full." });
              return;
            }
            const members = [...peers.values()].filter((member) => member.room === "group:" + code);
            if (!members.length || (!members.includes(peer) && members.length >= 16)) {
              send(ws, { type: "error", message: "That room is unavailable or full." });
              return;
            }
          }
          for (const [key, value] of invites) if (value.peer === peer) invites.delete(key);
          peer.room = "group:" + code;
          presence();
          return;
        }
        if (m.type === "create") {
          for (const [code, invite] of invites) if (invite.peer === peer) invites.delete(code);
          let code;
          do {
            code = randomBytes(5).toString("hex").toUpperCase();
          } while (invites.has(code));
          invites.set(code, { peer, expiry: now + inviteTtl, remember: m.remember === true });
          send(ws, { type: "invite", code, expiry: now + inviteTtl, remember: m.remember === true });
        } else {
          const code = typeof m.code === "string" ? m.code.trim().toUpperCase() : "";
          const invite = /^[A-F0-9]{10}$/.test(code) ? invites.get(code) : null;
          if (
            !invite ||
            invite.expiry <= now ||
            invite.peer === peer ||
            invite.peer.ws.readyState !== 1
          ) {
            send(ws, { type: "error", message: "That pairing code is invalid or expired." });
            return;
          }
          for (const [key, value] of invites)
            if (value.peer === peer || value.peer === invite.peer) invites.delete(key);
          const other = invite.peer;
          if (
            invite.remember &&
            m.remember === true &&
            peer.canRemember &&
            other.canRemember &&
            peer.origin === other.origin &&
            peer.savedPairs.size < 32 &&
            other.savedPairs.size < 32
          ) {
            const key = randomBytes(32).toString("hex");
            const keyHash = hashPairKey(key);
            peer.savedPairs.add(keyHash);
            peer.room = null;
            other.room = null;
            peer.nearby = false;
            other.nearby = false;
            // Complete on the creator only after the joiner confirms it stored
            // the pairing key, so both sides agree before either shows paired.
            pendingPairs.set(peer.id, { from: peer, other, key, keyHash, expiry: now + 30000 });
            send(peer.ws, { type: "remembered", key, name: other.name });
            send(peer.ws, { type: "paired", ack: true });
          } else {
            peer.room = other.room = randomUUID();
            presence();
          }
        }
      } else if (m.type === "block" && typeof m.target === "string") {
        if (peers.has(m.target) && peer.blocked.size < 128) {
          peer.blocked.add(m.target);
          presence();
        }
      } else if (m.type === "request") {
        const job = validJobId(m.job) ? m.job : null;
        const fail = (message) =>
          send(ws, requestError(job, typeof m.target === "string" ? m.target : null, message));
        if (!job) {
          fail("Invalid transfer request.");
          return;
        }
        const target = typeof m.target === "string" ? peers.get(m.target) : null;
        if (!target || target === peer || !eligible(peer, target)) {
          fail("This device is no longer available.");
          return;
        }
        const normalized = normalizeFiles(m.files);
        if (!normalized) {
          fail("Invalid transfer request.");
          return;
        }
        if (requests.has(job)) {
          fail("Invalid transfer request.");
          return;
        }
        if (!allowRequest()) {
          fail("Too many transfer requests. Try again shortly.");
          return;
        }
        if (pendingTo(target)) {
          fail("The other device is already reviewing another request.");
          return;
        }
        if (pendingFrom(peer) >= pendingPerSender || requests.size >= maxPendingRequests) {
          fail("The server is busy. Try again shortly.");
          return;
        }
        const expiresAt = Date.now() + requestTtl;
        const entry = {
          job,
          from: peer,
          to: target,
          expiry: expiresAt,
          files: normalized.files,
          totalSize: normalized.totalSize,
          timer: null,
        };
        entry.timer = setTimeout(() => expireRequest(entry), requestTtl);
        entry.timer.unref?.();
        requests.set(job, entry);
        send(target.ws, {
          type: "request",
          from: peer.id,
          job,
          files: normalized.files,
          totalSize: normalized.totalSize,
          expiresAt,
          name: peer.name,
          kind: peer.kind,
        });
      } else if (m.type === "request-response") {
        if (!validJobId(m.job) || typeof m.accept !== "boolean") return;
        const request = requests.get(m.job);
        if (!request || request.to !== peer) return;
        resolveRequest(request, m.accept);
      } else if (m.type === "request-cancel") {
        if (!validJobId(m.job)) return;
        const request = requests.get(m.job);
        if (request) {
          if (request.from !== peer) return;
          closeRequest(request, "cancelled");
          return;
        }
        // A sender may withdraw an already-accepted request before any bytes flow.
        const approval = accepted.get(m.job);
        const target = typeof m.target === "string" ? peers.get(m.target) : null;
        if (
          approval &&
          approval.from === peer &&
          approval.to === target &&
          approval.expiry > Date.now() &&
          eligible(peer, target)
        ) {
          accepted.delete(m.job);
          send(target.ws, {
            type: "request-closed",
            job: m.job,
            from: peer.id,
            reason: "cancelled",
          });
        }
      } else if (m.type === "signal") {
        const target = typeof m.target === "string" ? peers.get(m.target) : null;
        if (!target || !eligible(peer, target) || !validSignal(m.data)) return;
        if (m.data.description?.type === "offer" && !allowOffer()) return;
        send(target.ws, { type: "signal", from: id, data: m.data });
      }
    });

    ws.on("close", () => {
      if (closed) return;
      closed = true;
      clearTimeout(identifyTimer);
      const remaining = (ipSockets.get(ip) || 1) - 1;
      if (remaining > 0) ipSockets.set(ip, remaining);
      else ipSockets.delete(ip);
      const wasIdentified = peers.get(id) === peer;
      if (wasIdentified) {
        discussions.disconnect(peer);
        peers.delete(id);
      }
      if (pendingPairs.delete(id)) {
        // Joiner left before confirming; nothing else was granted.
      }
      for (const [key, pending] of pendingPairs) {
        if (pending.other !== peer) continue;
        pendingPairs.delete(key);
        send(pending.from.ws, {
          type: "error",
          message: "That pairing code is invalid or expired.",
        });
      }
      for (const [code, invite] of invites) if (invite.peer === peer) invites.delete(code);
      for (const [job, request] of requests) {
        if (request.to === peer) {
          requests.delete(job);
          clearTimeout(request.timer);
          send(request.from.ws, {
            type: "request-result",
            job,
            from: peer.id,
            accepted: false,
            reason: "receiver-left",
          });
        } else if (request.from === peer) {
          requests.delete(job);
          clearTimeout(request.timer);
          send(request.to.ws, {
            type: "request-closed",
            job,
            from: peer.id,
            reason: "sender-left",
          });
        }
      }
      for (const [job, approval] of accepted) {
        if (approval.to === peer) {
          accepted.delete(job);
          send(approval.from.ws, {
            type: "request-result",
            job,
            from: peer.id,
            accepted: false,
            reason: "receiver-left",
          });
        } else if (approval.from === peer) {
          accepted.delete(job);
          send(approval.to.ws, {
            type: "request-closed",
            job,
            from: peer.id,
            reason: "sender-left",
          });
        }
      }
      if (wasIdentified) presence();
    });
  });

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, invite] of invites) if (invite.expiry <= now) invites.delete(key);
    for (const [key, limit] of ipLimits) if (limit.expiry <= now) ipLimits.delete(key);
    for (const [key, limit] of ipRequestLimits) if (limit.expiry <= now) ipRequestLimits.delete(key);
    for (const [key, limit] of ipConnectLimits) if (limit.expiry <= now) ipConnectLimits.delete(key);
    for (const [job, approval] of accepted) if (approval.expiry <= now) accepted.delete(job);
    for (const [key, pending] of pendingPairs) if (pending.expiry <= now) pendingPairs.delete(key);
    for (const [job, request] of requests) {
      // Per-request timers handle normal expiry; this catches clock edge cases.
      if (request.expiry <= now) expireRequest(request);
    }
    for (const ws of wss.clients) {
      let peer;
      for (const candidate of peers.values())
        if (candidate.ws === ws) {
          peer = candidate;
          break;
        }
      if (!peer) continue;
      if (peer.alive === false) {
        ws.terminate();
        continue;
      }
      peer.alive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, 5000);
  timer.unref();
  server.on("close", () => {
    clearInterval(timer);
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {}
    }
    wss.close();
  });
  return wss;
}

function requestError(job, target, message) {
  return { type: "request-error", job, target, message };
}

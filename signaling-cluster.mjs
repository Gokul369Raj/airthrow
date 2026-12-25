import { validBadge } from "./src/badges.js";
import { createDiscussions, guestIdentity, nearbyPeople, nearbyProfiles, validEmoji } from "./discussions.mjs";
import { networkInterfaces } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import Redis from "ioredis";
import {
  boundedInteger,
  hasDiscoveryScope,
  cleanName,
  clientIp,
  hashPairKey,
  iceServers,
  normalizeFiles,
  parseOrigins,
  requestIsSecure,
  savedKeys,
  validJobId,
  validSignal,
} from "./signaling.mjs";

/**
 * Multi-instance AirThrow signaling for serverless Node hosts (Vercel Functions
 * WebSockets). Each function instance owns its WebSocket connections and keeps
 * its live peer snapshot in a Redis hash (`<prefix>nodes`, refreshed by a
 * heartbeat and pruned when stale). Presence is derived from all live
 * snapshots, invites and pending requests are short-lived Redis keys, and
 * directed messages (signals, requests, relay frames, pairing commands) are
 * published to the owning instance's channel.
 *
 * Without REDIS_URL this module refuses to start; the single-process server in
 * signaling.mjs remains the standalone/LAN implementation.
 */

const inviteTtl = 300000;
const requestTtlDefault = 60000;
const pendingPerSender = 4;
const maxSocketsPerIp = 48;
const maxConnectsPerMinutePerIp = 240;
const maxMessagesPerWindow = 150;
const messageWindowMs = 10000;
const maxRequestsPerMinute = 12;
const pairingLimitPerMinute = 60;
const requestLimitPerMinutePerIp = 120;
const maxSavedPairs = 32;
const nodeStaleMs = 60000;
const heartbeatMs = 15000;
const pairPendingTtlSeconds = 30;
const privateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Upstash charges and round-trips every command, so the hot request paths run
// as small atomic Lua scripts instead of a chain of sequential commands.
// Dynamic keys are fine: Upstash runs a single-node Redis, not Redis Cluster.
const luaCreateRequest = `
if redis.call('EXISTS', KEYS[1]) == 1 then return -1 end
if redis.call('EXISTS', KEYS[2]) == 1 then return -2 end
local count = tonumber(redis.call('GET', KEYS[3]) or '0')
if count >= tonumber(ARGV[5]) then return -3 end
redis.call('INCR', KEYS[3])
redis.call('EXPIRE', KEYS[3], ARGV[3])
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SET', KEYS[2], ARGV[4], 'EX', ARGV[2])
redis.call('SADD', KEYS[4], ARGV[4])
redis.call('EXPIRE', KEYS[4], ARGV[6])
return 1
`;

const luaResolveRequest = `
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
local req = cjson.decode(raw)
if req[ARGV[3]] ~= ARGV[2] then return false end
redis.call('DEL', KEYS[1])
local prefix = ARGV[4]
local slotKey = prefix .. 'reqto:' .. req.to
if redis.call('GET', slotKey) == ARGV[1] then redis.call('DEL', slotKey) end
redis.call('SREM', prefix .. 'reqfromset:' .. req.from, ARGV[1])
local counterKey = prefix .. 'reqfrom:' .. req.from
local c = tonumber(redis.call('GET', counterKey) or '0')
if c <= 1 then redis.call('DEL', counterKey)
else
  local n = redis.call('DECR', counterKey)
  if n <= 2 then redis.call('EXPIRE', counterKey, 120) end
end
return raw
`;

const luaFinishRequest = `
local raw = redis.call('GET', KEYS[1])
redis.call('DEL', KEYS[1])
local prefix = ARGV[2]
local slotKey = prefix .. 'reqto:' .. ARGV[3]
if redis.call('GET', slotKey) == ARGV[1] then redis.call('DEL', slotKey) end
redis.call('SREM', prefix .. 'reqfromset:' .. ARGV[4], ARGV[1])
local counterKey = prefix .. 'reqfrom:' .. ARGV[4]
local c = tonumber(redis.call('GET', counterKey) or '0')
if c <= 1 then redis.call('DEL', counterKey)
else
  local n = redis.call('DECR', counterKey)
  if n <= 2 then redis.call('EXPIRE', counterKey, 120) end
end
return raw
`;

const luaClaimApproval = `
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
local approval = cjson.decode(raw)
if approval[ARGV[1]] ~= ARGV[2] then return false end
redis.call('DEL', KEYS[1])
redis.call('SREM', ARGV[3] .. 'accfrom:' .. approval.from, ARGV[4])
redis.call('SREM', ARGV[3] .. 'accto:' .. approval.to, ARGV[4])
return raw
`;

const pipelineResults = (results) =>
  Array.isArray(results) ? results.map(([error, value]) => (error ? null : value)) : null;

const send = (ws, message) => {
  if (ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // A closing socket must never take down the signaling loop.
  }
};

function parseJson(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readRecord(record) {
  return {
    id: record.id,
    name: cleanName(record.name) || "Device",
    kind: ["phone", "tablet", "desktop"].includes(record.kind) ? record.kind : "desktop",
    origin: typeof record.origin === "string" ? record.origin : "",
    internetOrigin: typeof record.internetOrigin === "string" ? record.internetOrigin : null,
    lan: typeof record.lan === "string" ? record.lan : null,
    nearby: record.nearby === true,
    emoji: validEmoji(record.emoji),
    avatar: validBadge(record.avatar),
    guest: typeof record.guest === "string" ? record.guest : record.id,
    geo: record.geo || null,
    discussion: record.discussion || null,
    savedPairs: new Set(
      (Array.isArray(record.savedPairs) ? record.savedPairs : [])
        .filter((key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
        .slice(0, maxSavedPairs),
    ),
    room: typeof record.room === "string" ? record.room : null,
    blocked: new Set(
      (Array.isArray(record.blocked) ? record.blocked : [])
        .filter((id) => typeof id === "string")
        .slice(0, 128),
    ),
    canRemember: record.canRemember === true,
  };
}

function writeRecord(peer) {
  return {
    id: peer.id,
    name: peer.name,
    kind: peer.kind,
    origin: peer.origin,
    internetOrigin: peer.internetOrigin,
    lan: peer.lan,
    nearby: peer.nearby,
    emoji: peer.emoji,
    avatar: peer.avatar,
    guest: peer.guest,
    geo: peer.geo,
    discussion: peer.discussion,
    savedPairs: [...peer.savedPairs],
    room: peer.room,
    blocked: [...peer.blocked],
    canRemember: peer.canRemember,
  };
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
  if (a.nearby && b.nearby && a.lan && a.lan === b.lan) return "Local relay";
  return null;
}

function redisClient(url, label) {
  return new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 8000,
    enableOfflineQueue: false,
    connectionName: `airweb-${label}`,
    retryStrategy: (times) => Math.min(250 * times, 3000),
  });
}

function whenReady(client, timeoutMs = 5000) {
  if (client.status === "ready") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Redis connection timed out."));
    }, timeoutMs);
    timer.unref?.();
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("Redis connection closed."));
    };
    const cleanup = () => {
      clearTimeout(timer);
      client.off("ready", onReady);
      client.off("end", onEnd);
    };
    client.once("ready", onReady);
    client.once("end", onEnd);
  });
}

export function attachWebSignalingCluster(server, env = process.env, options = {}) {
  if (!env.REDIS_URL) {
    throw new Error("REDIS_URL is required for clustered AirThrow signaling.");
  }
  const prefix = options.prefix || env.AIRWEB_REDIS_PREFIX || "airweb:";
  const instanceId = options.instanceId || randomUUID();
  const nodesKey = `${prefix}nodes`;
  const busChannel = `${prefix}bus`;
  const channel = `${prefix}chan:${instanceId}`;
  const key = (name) => `${prefix}${name}`;
  const channelFor = (id) => `${prefix}chan:${id}`;

  const redis = redisClient(env.REDIS_URL, "cmd");
  const sub = redisClient(env.REDIS_URL, "sub");
  // ioredis emits errors on both connections; handlers keep them from crashing
  // the process while the bus reconnects on its own.
  redis.on("error", () => {});
  sub.on("error", () => {});

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 65536 + 37,
    perMessageDeflate: false,
  });
  const localPeers = new Map();
  const ipSockets = new Map();
  const ipLimits = new Map();
  const ipRequestLimits = new Map();
  const ipConnectLimits = new Map();
  const requestTimers = new Map();
  const remoteNodes = new Map();
  const origins = parseOrigins(env.AIRWEB_ORIGINS);
  const nearbyEnabled = env.AIRWEB_NEARBY !== "0";
  const maxSockets = boundedInteger(env.AIRWEB_MAX_SOCKETS, 256, 48, 5000);
  const requestTtl = boundedInteger(env.AIRWEB_REQUEST_TTL_MS, requestTtlDefault, 500, 300000);
  const requestTtlSeconds = Math.ceil(requestTtl / 1000) + 2;
  let remoteSignature = "";
  let subscribed = false;
  let busReady = false;
  let closed = false;
  let starting = null;
  const debug =
    env.AIRWEB_DEBUG === "1"
      ? (...args) => console.error("[airweb]", Date.now() % 100000, ...args)
      : () => {};

  async function run(fn, fallback = null) {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  }

  function windowed(map, name, now, windowMs, limit) {
    const current = map.get(name);
    const next = current && current.expiry > now ? current : { count: 0, expiry: now + windowMs };
    map.set(name, next);
    return ++next.count <= limit;
  }

  function* knownPeers() {
    for (const peer of localPeers.values()) yield peer;
    for (const peers of remoteNodes.values()) for (const peer of peers) yield peer;
  }

  function findPeer(id) {
    const local = localPeers.get(id);
    if (local) return local;
    for (const peers of remoteNodes.values()) {
      for (const peer of peers) if (peer.id === id) return peer;
    }
    return null;
  }

  function findOwner(id) {
    for (const [nodeId, peers] of remoteNodes) {
      for (const peer of peers) if (peer.id === id) return nodeId;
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
    if (closed) return;
    const discoverable = [...knownPeers()].filter(hasDiscoveryScope);
    for (const peer of localPeers.values()) {
      send(peer.ws, {
        type: "presence",
        room: !!peer.room,
        roomCode: peer.room?.startsWith("group:") ? peer.room.slice(6) : null,
        nearby: peer.nearby,
        nearbyProfiles: nearbyProfiles(peer, discoverable),
        devices: (hasDiscoveryScope(peer) ? discoverable : [])
          .filter((other) => other.id !== peer.id && eligible(peer, other))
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
  }

  function ownSnapshot() {
    return { peers: [...localPeers.values()].map(writeRecord) };
  }

  function nodeSignature(nodes) {
    return JSON.stringify(
      [...nodes.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, peers]) => [
          id,
          peers
            .map(writeRecord)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        ]),
    );
  }

  let publishing = Promise.resolve();
  function publishOwnPeers() {
    const peers = ownSnapshot().peers;
    publishing = publishing
      .then(async () => {
        if (!busReady) return;
        const results = await run(() => {
          const pipe = redis.pipeline();
          if (peers.length) {
            pipe.hset(nodesKey, instanceId, JSON.stringify({ peers, seen: Date.now() }));
            pipe.publish(busChannel, JSON.stringify({ kind: "inst", id: instanceId, peers }));
          } else {
            // An instance with no identified sockets has nothing to advertise.
            pipe.hdel(nodesKey, instanceId);
            pipe.publish(busChannel, JSON.stringify({ kind: "inst-remove", id: instanceId }));
          }
          return pipe.exec();
        });
        if (!results || results.some(([error]) => error)) debug("publishOwnPeers failed");
      })
      .catch(() => {});
    return publishing;
  }

  async function syncNodes() {
    const all = await redis.hgetall(nodesKey);
    const now = Date.now();
    const next = new Map();
    const stale = [];
    for (const [nodeId, raw] of Object.entries(all || {})) {
      if (nodeId === instanceId) continue;
      const parsed = parseJson(raw);
      const fresh =
        parsed &&
        Array.isArray(parsed.peers) &&
        typeof parsed.seen === "number" &&
        now - parsed.seen < nodeStaleMs;
      if (!fresh) {
        stale.push(nodeId);
        continue;
      }
      next.set(
        nodeId,
        parsed.peers
          .filter((record) => record && typeof record.id === "string" && uuidPattern.test(record.id))
          .map(readRecord),
      );
    }
    if (stale.length) run(() => redis.hdel(nodesKey, ...stale));
    const signature = nodeSignature(next);
    if (signature !== remoteSignature) {
      remoteSignature = signature;
      remoteNodes.clear();
      for (const [id, peers] of next) remoteNodes.set(id, peers);
      return true;
    }
    return false;
  }

  async function heartbeat() {
    if (closed || localPeers.size === 0) return;
    if (!busReady) {
      startRedis();
      return;
    }
    const body = JSON.stringify({ peers: ownSnapshot().peers, seen: Date.now() });
    const stored = await run(() => redis.hset(nodesKey, instanceId, body), null);
    if (stored === null) return;
    const changed = await run(() => syncNodes(), false);
    if (changed) presence();
  }

  function handlePairEphemeral(m) {
    const target = localPeers.get(m.to);
    if (!target || typeof m.room !== "string" || !uuidPattern.test(m.room)) return;
    target.room = m.room;
    deleteInviteFor(target.id);
    publishOwnPeers();
    presence();
  }

  async function handlePairConfirm(m) {
    const creator = localPeers.get(m.to);
    if (!creator || typeof m.key !== "string" || !/^[a-f0-9]{64}$/.test(m.key)) return;
    if (creator.savedPairs.size >= maxSavedPairs) return;
    const keyHash = hashPairKey(m.key);
    creator.savedPairs.add(keyHash);
    creator.room = null;
    creator.nearby = false;
    const name = cleanName(m.name) || "Paired device";
    await publishOwnPeers();
    send(creator.ws, { type: "remembered", key: m.key, name });
    send(creator.ws, { type: "paired" });
    presence();
  }

  function handleRemoteBinary(m) {
    const target = localPeers.get(m.to);
    if (!target || target.ws.readyState !== 1) return;
    if (typeof m.from !== "string" || !uuidPattern.test(m.from)) return;
    const control = Number(m.c);
    if (!Number.isInteger(control) || control < 0 || control > 2) return;
    const payload = Buffer.from(typeof m.data === "string" ? m.data : "", "base64");
    if (payload.length < 1 || payload.length > 65536) return;
    if (target.ws.bufferedAmount > 2 * 1024 ** 2) {
      deliver(m.from, { type: "relay-error", from: target.id });
      return;
    }
    const frame = Buffer.allocUnsafe(37 + payload.length);
    frame.write(m.from, 0, 36, "ascii");
    frame[36] = control;
    payload.copy(frame, 37);
    try {
      target.ws.send(frame, { binary: true });
    } catch {}
  }

  function dispatchDirected(message) {
    if (!message || typeof message !== "object") return;
    if (message.op === "discussion") {
      const peer = localPeers.get(message.to);
      if (peer) discussions.incoming(peer, message.action).catch(() => {});
      return;
    }
    debug("dispatch", message.op, message.to, message.msg?.type);
    if (message.op === "deliver") {
      const target = localPeers.get(message.to);
      debug("deliver target", Boolean(target), message.msg?.type, "locals", [...localPeers.keys()].length);
      if (target) send(target.ws, message.msg);
    } else if (message.op === "binary") {
      handleRemoteBinary(message);
    } else if (message.op === "pair-confirm") {
      handlePairConfirm(message);
    } else if (message.op === "pair-ephemeral") {
      handlePairEphemeral(message);
    }
  }

  async function directed(targetId, payload) {
    if (localPeers.has(targetId)) {
      dispatchDirected(payload);
      return true;
    }
    let owner = findOwner(targetId);
    if (!owner) {
      // The peer may have connected to another instance milliseconds ago;
      // reload the shared directory before dropping the message.
      await run(() => syncNodes(), false);
      owner = findOwner(targetId);
    }
    debug("directed", payload.op, targetId, "owner", owner, "remote", [...remoteNodes.keys()]);
    if (!owner) return false;
    const count = await run(() => redis.publish(channelFor(owner), JSON.stringify(payload)), 0);
    debug("published", payload.op, "receivers", count);
    return Boolean(count);
  }

  function deliver(peerId, message) {
    const local = localPeers.get(peerId);
    if (local) {
      send(local.ws, message);
      return Promise.resolve(true);
    }
    return directed(peerId, { op: "deliver", to: peerId, msg: message });
  }

  const discussions = createDiscussions({
    peers: knownPeers,
    find: findPeer,
    send: deliver,
    dispatch: (id, action) => directed(id, { op: "discussion", to: id, action }),
    changed: async () => { await publishOwnPeers(); presence(); },
    sessions: {
      load: async (id) => parseJson(await run(() => redis.get(key(`discussion-session:${id}`)))),
      save: (id, value, ttl) => run(() => redis.set(key(`discussion-session:${id}`), JSON.stringify(value), "EX", ttl)),
      remove: (id) => run(() => redis.del(key(`discussion-session:${id}`))),
    },
    validSignal,
    eligible,
    refresh: async () => { await syncNodes(); },
  });

  function deliverBinary(fromId, target, frame) {
    const local = localPeers.get(target.id);
    if (local) {
      if (local.ws.readyState !== 1) return;
      if (local.ws.bufferedAmount > 2 * 1024 ** 2) {
        send(localPeers.get(fromId)?.ws, { type: "relay-error", from: local.id });
        return;
      }
      const copy = Buffer.from(frame);
      copy.write(fromId, 0, 36, "ascii");
      try {
        local.ws.send(copy, { binary: true });
      } catch {}
      return;
    }
    const owner = findOwner(target.id);
    if (!owner) return;
    const payload = {
      op: "binary",
      to: target.id,
      from: fromId,
      c: frame[36],
      data: frame.subarray(37).toString("base64"),
    };
    run(() => redis.publish(channelFor(owner), JSON.stringify(payload)));
  }

  function startRedis() {
    if (starting) return starting;
    starting = (async () => {
      try {
        await Promise.all([whenReady(redis), whenReady(sub)]);
        if (!subscribed) {
          await sub.subscribe(busChannel, channel);
          subscribed = true;
        }
        busReady = true;
        const changed = await syncNodes();
        if (localPeers.size > 0) await publishOwnPeers();
        if (changed) presence();
      } catch (error) {
        debug("startRedis failed", error?.message);
        busReady = redis.status === "ready" && subscribed;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  // ioredis reconnects and re-subscribes on its own. Flip the readiness flag
  // and reconcile node snapshots after a reconnect so presence stays accurate.
  redis.on("close", () => {
    busReady = false;
  });
  sub.on("close", () => {
    busReady = false;
  });
  sub.on("ready", () => {
    if (!subscribed || closed) return;
    (async () => {
      const changed = await run(() => syncNodes(), false);
      if (localPeers.size > 0) await publishOwnPeers();
      if (changed) presence();
      busReady = redis.status === "ready";
    })().catch(() => {});
  });

  sub.on("message", (source, raw) => {
    if (source === busChannel) {
      const message = parseJson(raw);
      if (!message || message.id === instanceId) return;
      if (message.kind === "inst" && typeof message.id === "string") {
        remoteNodes.set(
          message.id,
          (Array.isArray(message.peers) ? message.peers : [])
            .filter((record) => record && typeof record.id === "string" && uuidPattern.test(record.id))
            .map(readRecord),
        );
        remoteSignature = nodeSignature(remoteNodes);
        presence();
      } else if (message.kind === "inst-remove" && typeof message.id === "string") {
        if (remoteNodes.delete(message.id)) {
          remoteSignature = nodeSignature(remoteNodes);
          presence();
        }
      }
    } else if (source === channel) {
      dispatchDirected(parseJson(raw));
    }
  });

  async function deleteInviteFor(peerId) {
    if (!busReady) return;
    const code = await run(() => redis.get(key(`inviteby:${peerId}`)));
    if (!code || !/^[A-F0-9]{10}$/.test(code)) return;
    await run(() =>
      redis.pipeline().del(key(`invite:${code}`)).del(key(`inviteby:${peerId}`)).exec(),
    );
  }

  async function finishRequest(request) {
    return run(() =>
      redis.eval(
        luaFinishRequest,
        1,
        key(`req:${request.job}`),
        request.job,
        prefix,
        request.to,
        request.from,
      ),
    );
  }

  async function resolveRequest(job, peerId, field) {
    return parseJson(
      await run(() => redis.eval(luaResolveRequest, 1, key(`req:${job}`), job, peerId, field, prefix)),
    );
  }

  async function claimApproval(job, peerId, field) {
    return parseJson(
      await run(() => redis.eval(luaClaimApproval, 1, key(`acc:${job}`), field, peerId, prefix, job)),
    );
  }

  async function expireRequest(job, request) {
    requestTimers.delete(job);
    const raw = await finishRequest(request);
    if (!raw) return;
    deliver(request.to, { type: "request-closed", job, from: request.from, reason: "expired" });
    deliver(request.from, {
      type: "request-result",
      job,
      from: request.to,
      accepted: false,
      reason: "expired",
    });
  }

  async function dropRequest(request, reason, notify, alreadyCleaned = false) {
    if (!alreadyCleaned) await finishRequest(request);
    if (notify === "receiver" || notify === "both")
      deliver(request.to, { type: "request-closed", job: request.job, from: request.from, reason });
    if (notify === "sender" || notify === "both")
      deliver(request.from, {
        type: "request-result",
        job: request.job,
        from: request.to,
        accepted: false,
        reason,
      });
  }

  async function cleanupPeerState(peer) {
    const [sent, received, outgoing, pendingJob, inviteCode] = (await run(() => {
      const pipe = redis.pipeline()
        .smembers(key(`accfrom:${peer.id}`))
        .smembers(key(`accto:${peer.id}`))
        .smembers(key(`reqfromset:${peer.id}`))
        .get(key(`reqto:${peer.id}`))
        .get(key(`inviteby:${peer.id}`));
      return pipe.exec().then(pipelineResults);
    }, null)) || [[], [], [], null, null];

    // Pending requests sent by this peer.
    for (const job of outgoing || []) {
      if (!validJobId(job)) continue;
      const request = await resolveRequest(job, peer.id, "from");
      if (!request || request.from !== peer.id) continue;
      clearTimeout(requestTimers.get(job));
      requestTimers.delete(job);
      await dropRequest(request, "sender-left", "receiver", true);
    }
    // A single pending request addressed to this peer.
    if (typeof pendingJob === "string" && validJobId(pendingJob)) {
      const request = await resolveRequest(pendingJob, peer.id, "to");
      if (request && request.to === peer.id) {
        clearTimeout(requestTimers.get(pendingJob));
        requestTimers.delete(pendingJob);
        await dropRequest(request, "receiver-left", "sender", true);
      }
    }
    // Accepted approvals sent or received by this peer.
    const approvalJobs = [...new Set([...(sent || []), ...(received || [])])].filter(validJobId);
    if (approvalJobs.length) {
      const raws =
        (await run(() => {
          const pipe = redis.pipeline();
          for (const job of approvalJobs) pipe.get(key(`acc:${job}`));
          return pipe.exec().then(pipelineResults);
        }, null)) || [];
      for (const raw of raws) {
        const approval = parseJson(raw);
        if (!approval) continue;
        if (approval.from === peer.id) {
          const claimed = await claimApproval(approval.job, peer.id, "from");
          if (claimed)
            deliver(claimed.to, {
              type: "request-closed",
              job: claimed.job,
              from: claimed.from,
              reason: "sender-left",
            });
        } else if (approval.to === peer.id) {
          const claimed = await claimApproval(approval.job, peer.id, "to");
          if (claimed)
            deliver(claimed.from, {
              type: "request-result",
              job: claimed.job,
              from: claimed.to,
              accepted: false,
              reason: "receiver-left",
            });
        }
      }
    }
    // Leftover indexes, the invite this peer created and an unfinished pairing.
    const pipe = redis.pipeline()
      .del(key(`accfrom:${peer.id}`))
      .del(key(`accto:${peer.id}`))
      .del(key(`reqfromset:${peer.id}`))
      .del(key(`pairpending:${peer.id}`));
    if (typeof inviteCode === "string" && /^[A-F0-9]{10}$/.test(inviteCode)) {
      pipe.del(key(`invite:${inviteCode}`)).del(key(`inviteby:${peer.id}`));
    }
    await run(() => pipe.exec());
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
      !/^https?:\/\//.test(origin) ||
      wss.clients.size >= maxSockets ||
      (ipSockets.get(ip) || 0) >= maxSocketsPerIp ||
      !windowed(ipConnectLimits, "connect:" + ip, now, 60000, maxConnectsPerMinutePerIp)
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
    // With AIRWEB_ORIGINS set, only those origins may use the internet relay.
    // Otherwise the strict same-origin check above already ties Origin to Host.
    const allowedOrigin = origins.size
      ? origins.has(origin)
      : origin === `${secure ? "https" : "http"}://${req.headers.host}`;
    const internetOrigin =
      env.AIRWEB_INTERNET_RELAY === "1" &&
      allowedOrigin &&
      origin.startsWith("https://") &&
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
      windowStart = Date.now(),
      chain = Promise.resolve(),
      closedSocket = false;
    let identifyTimer = setTimeout(() => {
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
        windowed(ipRequestLimits, "req:" + ip, now, 60000, requestLimitPerMinutePerIp)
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

    async function failRequest(job, target, message) {
      send(ws, { type: "request-error", job, target, message });
    }

    async function handleBinary(raw) {
      if (raw.length <= 37 || raw[36] > 2) return;
      const target = findPeer(raw.toString("ascii", 0, 36));
      if (!target || target.id === peer.id || !relayRoute(peer, target)) return;
      if (raw[36] === 0 && !allowOffer()) return;
      if (raw.length > 65536 + 37) return;
      if (localPeers.get(target.id)) {
        if (target.ws.readyState !== 1) return;
        if (target.ws.bufferedAmount > 2 * 1024 ** 2) {
          send(ws, { type: "relay-error", from: target.id });
          return;
        }
        const copy = Buffer.from(raw);
        copy.write(peer.id, 0, 36, "ascii");
        try {
          target.ws.send(copy, { binary: true });
        } catch {}
        return;
      }
      deliverBinary(peer.id, target, raw);
    }

    async function handleControl(m) {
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
        localPeers.set(id, peer);
        if (m.type === "identify") {
          await run(() => syncNodes(), false);
          await discussions.restore(peer);
        }
        await publishOwnPeers();
        presence();
        return;
      }
      if (!peer.name) return;

      if (m.type === "pair-ready") {
        const raw = await run(() => redis.getdel(key(`pairpending:${id}`)));
        const pending = parseJson(raw);
        if (!pending || pending.from !== id || !(pending.expiry > Date.now())) return;
        if (typeof pending.key !== "string" || typeof pending.keyHash !== "string") return;
        if (typeof pending.other !== "string") return;
        const creator = findPeer(pending.other);
        if (!creator || creator.savedPairs.size >= maxSavedPairs) return;
        await directed(pending.other, {
          op: "pair-confirm",
          to: pending.other,
          key: pending.key,
          name: peer.name,
        });
      } else if (m.type === "saved-pairs" && peer.canRemember) {
        peer.savedPairs = savedKeys(m.keys);
        publishOwnPeers();
        presence();
      } else if (m.type === "forget" && typeof m.key === "string") {
        if (peer.savedPairs.delete(hashPairKey(m.key))) {
          publishOwnPeers();
          presence();
        }
      } else if (m.type.startsWith("discussion-")) {
        await discussions.handle(peer, m);
        return;
      } else if (m.type === "nearby") {
        if (lan && peer.nearby !== (m.enabled === true)) {
          peer.nearby = m.enabled === true;
          publishOwnPeers();
          presence();
        }
      } else if (
        (m.type === "leave" && !peer.room?.startsWith("discussion:")) ||
        (m.type === "leave-room" && peer.room?.startsWith("group:"))
      ) {
        peer.room = null;
        if (m.type === "leave") peer.nearby = false;
        await deleteInviteFor(peer.id);
        publishOwnPeers();
        presence();
      } else if (["create", "join", "create-room", "join-room"].includes(m.type)) {
        if (peer.room?.startsWith("discussion:")) {
          send(ws, { type: "error", message: "Leave the voice room before opening a file-sharing session." });
          return;
        }
        const now = Date.now();
        if (!windowed(ipLimits, "pair:" + ip, now, 60000, pairingLimitPerMinute)) {
          send(ws, { type: "error", message: "Too many pairing attempts. Try again in a minute." });
          return;
        }
        if (m.type === "create-room" || m.type === "join-room") {
          let code = typeof m.code === "string" ? m.code.trim().toUpperCase() : "";
          if (m.type === "create-room") {
            let free = false;
            for (let attempt = 0; attempt < 8 && !free; attempt += 1) {
              code = "ROOM-" + randomBytes(4).toString("hex").toUpperCase();
              free = ![...knownPeers()].some((member) => member.room === "group:" + code);
            }
            if (!free) {
              send(ws, { type: "error", message: "The server is busy. Try again shortly." });
              return;
            }
          } else {
            if (!/^ROOM-[A-F0-9]{8}$/.test(code)) {
              send(ws, { type: "error", message: "That room is unavailable or full." });
              return;
            }
            // The room may have been created on another instance a moment ago;
            // refresh the snapshot before deciding it does not exist.
            await run(() => syncNodes(), false);
            const members = [...knownPeers()].filter((member) => member.room === "group:" + code);
            if (!members.length || (!members.some((member) => member.id === peer.id) && members.length >= 16)) {
              send(ws, { type: "error", message: "That room is unavailable or full." });
              return;
            }
          }
          await deleteInviteFor(peer.id);
          peer.room = "group:" + code;
          // Publish membership before exposing the room code to its creator.
          await publishOwnPeers();
          presence();
          return;
        }
        if (m.type === "create") {
          await deleteInviteFor(peer.id);
          const expiry = now + inviteTtl;
          let code = null;
          for (let attempt = 0; attempt < 8 && !code; attempt += 1) {
            const candidate = randomBytes(5).toString("hex").toUpperCase();
            const stored = await run(() =>
              redis.set(
                key(`invite:${candidate}`),
                JSON.stringify({
                  peerId: id,
                  name: peer.name,
                  kind: peer.kind,
                  expiry,
                  remember: m.remember === true,
                  origin: peer.origin,
                  canRemember: peer.canRemember,
                }),
                "EX",
                Math.ceil(inviteTtl / 1000) + 1,
                "NX",
              ),
            );
            if (stored === "OK") code = candidate;
          }
          if (!code) {
            send(ws, { type: "error", message: "Could not create an invite. Try again shortly." });
            return;
          }
          await run(() => redis.set(key(`inviteby:${id}`), code, "EX", Math.ceil(inviteTtl / 1000) + 1));
          send(ws, { type: "invite", code, expiry, remember: m.remember === true });
          return;
        }
        // m.type === "join"
        const code = typeof m.code === "string" ? m.code.trim().toUpperCase() : "";
        if (!/^[A-F0-9]{10}$/.test(code)) {
          send(ws, { type: "error", message: "That pairing code is invalid or expired." });
          return;
        }
        const invite = parseJson(await run(() => redis.get(key(`invite:${code}`))));
        const creator = invite ? findPeer(invite.peerId) : null;
        const creatorOnline =
          creator && (creator.ws ? creator.ws.readyState === 1 : true);
        if (!invite || invite.expiry <= now || invite.peerId === id || !creatorOnline) {
          send(ws, { type: "error", message: "That pairing code is invalid or expired." });
          return;
        }
        const removed = await run(() => redis.getdel(key(`invite:${code}`)));
        if (!removed) {
          send(ws, { type: "error", message: "That pairing code is invalid or expired." });
          return;
        }
        const indexed = await run(() => redis.get(key(`inviteby:${invite.peerId}`)));
        if (indexed === code) await run(() => redis.del(key(`inviteby:${invite.peerId}`)));
        if (
          invite.remember &&
          m.remember === true &&
          peer.canRemember &&
          creator.canRemember &&
          peer.origin === creator.origin &&
          peer.savedPairs.size < maxSavedPairs &&
          creator.savedPairs.size < maxSavedPairs
        ) {
          const pairKey = randomBytes(32).toString("hex");
          const keyHash = hashPairKey(pairKey);
          peer.savedPairs.add(keyHash);
          peer.room = null;
          peer.nearby = false;
          await run(() =>
            redis.set(
              key(`pairpending:${id}`),
              JSON.stringify({
                from: id,
                other: invite.peerId,
                key: pairKey,
                keyHash,
                expiry: now + 30000,
              }),
              "EX",
              pairPendingTtlSeconds,
            ),
          );
          await publishOwnPeers();
          send(ws, { type: "remembered", key: pairKey, name: creator.name });
          send(ws, { type: "paired", ack: true });
          presence();
        } else {
          const room = randomUUID();
          peer.room = room;
          publishOwnPeers();
          await directed(invite.peerId, {
            op: "pair-ephemeral",
            to: invite.peerId,
            room,
            from: id,
          });
          presence();
        }
      } else if (m.type === "block" && typeof m.target === "string") {
        if (findPeer(m.target) && peer.blocked.size < 128) {
          peer.blocked.add(m.target);
          publishOwnPeers();
          presence();
        }
      } else if (m.type === "request") {
        const job = validJobId(m.job) ? m.job : null;
        if (!job) {
          await failRequest(null, typeof m.target === "string" ? m.target : null, "Invalid transfer request.");
          return;
        }
        const target = typeof m.target === "string" ? findPeer(m.target) : null;
        if (!target || target.id === id || !eligible(peer, target)) {
          await failRequest(
            job,
            typeof m.target === "string" ? m.target : null,
            "This device is no longer available.",
          );
          return;
        }
        const normalized = normalizeFiles(m.files);
        if (!normalized) {
          await failRequest(job, target.id, "Invalid transfer request.");
          return;
        }
        if (!allowRequest()) {
          await failRequest(job, target.id, "Too many transfer requests. Try again shortly.");
          return;
        }
        const expiresAt = Date.now() + requestTtl;
        const entry = {
          job,
          from: id,
          to: target.id,
          expiry: expiresAt,
          files: normalized.files,
          totalSize: normalized.totalSize,
          name: peer.name,
          kind: peer.kind,
        };
        const created = await run(() =>
          redis.eval(
            luaCreateRequest,
            4,
            key(`req:${job}`),
            key(`reqto:${target.id}`),
            key(`reqfrom:${id}`),
            key(`reqfromset:${id}`),
            JSON.stringify(entry),
            requestTtlSeconds,
            120,
            job,
            pendingPerSender,
            180,
          ),
        );
        if (created !== 1) {
          const message =
            created === -2
              ? "The other device is already reviewing another request."
              : created === -3
                ? "The server is busy. Try again shortly."
                : "Invalid transfer request.";
          await failRequest(job, target.id, message);
          return;
        }
        const timer = setTimeout(() => expireRequest(job, entry), requestTtl);
        timer.unref?.();
        requestTimers.set(job, timer);
        const delivered = await deliver(target.id, {
          type: "request",
          from: id,
          job,
          files: normalized.files,
          totalSize: normalized.totalSize,
          expiresAt,
          name: peer.name,
          kind: peer.kind,
        });
        if (!delivered) {
          clearTimeout(timer);
          requestTimers.delete(job);
          await dropRequest(entry, "receiver-left", "sender");
        }
      } else if (m.type === "request-response") {
        if (!validJobId(m.job) || typeof m.accept !== "boolean") return;
        const request = await resolveRequest(m.job, id, "to");
        if (!request || request.to !== id) return;
        clearTimeout(requestTimers.get(m.job));
        requestTimers.delete(m.job);
        if (m.accept) {
          const approval = { job: m.job, from: request.from, to: id, expiry: Date.now() + requestTtl };
          const results = await run(() =>
            redis
              .pipeline()
              .set(key(`acc:${m.job}`), JSON.stringify(approval), "EX", requestTtlSeconds)
              .sadd(key(`accfrom:${request.from}`), m.job)
              .expire(key(`accfrom:${request.from}`), requestTtlSeconds)
              .sadd(key(`accto:${id}`), m.job)
              .expire(key(`accto:${id}`), requestTtlSeconds)
              .exec(),
          );
          if (!results || results.some(([error]) => error)) {
            send(ws, { type: "error", message: "The server is busy. Try again shortly." });
            return;
          }
          await deliver(request.from, {
            type: "request-result",
            job: m.job,
            from: id,
            accepted: true,
          });
        } else {
          await deliver(request.from, {
            type: "request-result",
            job: m.job,
            from: id,
            accepted: false,
          });
        }
      } else if (m.type === "request-cancel") {
        if (!validJobId(m.job)) return;
        const request = await resolveRequest(m.job, id, "from");
        if (request && request.from === id) {
          clearTimeout(requestTimers.get(m.job));
          requestTimers.delete(m.job);
          await dropRequest(request, "cancelled", "receiver", true);
          return;
        }
        const target = typeof m.target === "string" ? findPeer(m.target) : null;
        if (!target || target.id === id || !eligible(peer, target)) return;
        const approval = parseJson(await run(() => redis.get(key(`acc:${m.job}`))));
        if (
          approval &&
          approval.from === id &&
          approval.to === target.id &&
          approval.expiry > Date.now()
        ) {
          const claimed = await claimApproval(m.job, id, "from");
          if (claimed)
            await deliver(target.id, {
              type: "request-closed",
              job: m.job,
              from: id,
              reason: "cancelled",
            });
        }
      } else if (m.type === "signal") {
        const target = typeof m.target === "string" ? findPeer(m.target) : null;
        if (!target || target.id === id || !eligible(peer, target) || !validSignal(m.data)) return;
        if (m.data.description?.type === "offer" && !allowOffer()) return;
        await deliver(target.id, { type: "signal", from: id, data: m.data });
      }
    }

    async function handle(raw, binary) {
      if (!busReady) await startRedis();
      if (closedSocket) return;
      if (binary) {
        await handleBinary(raw);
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
      debug("recv", m.type, m.target?.slice?.(0, 8), m.job?.slice(0, 8));
      await handleControl(m);
    }

    ws.on("message", (raw, binary) => {
      if (closedSocket) return;
      if (!binary) {
        if (Date.now() - windowStart >= messageWindowMs) {
          messages = 0;
          windowStart = Date.now();
        }
        if (raw.length > 65536 || ++messages > maxMessagesPerWindow) {
          ws.close(1008, "Message limit");
          return;
        }
      }
      chain = chain
        .then(() => handle(binary ? raw : raw.toString("utf8"), binary))
        .catch((error) => debug("handler error", error?.message));
    });

    ws.on("close", () => {
      if (closedSocket) return;
      closedSocket = true;
      clearTimeout(identifyTimer);
      const remaining = (ipSockets.get(ip) || 1) - 1;
      if (remaining > 0) ipSockets.set(ip, remaining);
      else ipSockets.delete(ip);
      const wasIdentified = localPeers.get(id) === peer;
      if (wasIdentified) {
        discussions.disconnect(peer);
        localPeers.delete(id);
      }
      if (!wasIdentified) return;
      publishOwnPeers();
      presence();
      cleanupPeerState(peer).catch(() => {});
    });
  });

  const maintenance = setInterval(() => {
    const now = Date.now();
    for (const [name, limit] of ipLimits) if (limit.expiry <= now) ipLimits.delete(name);
    for (const [name, limit] of ipRequestLimits) if (limit.expiry <= now) ipRequestLimits.delete(name);
    for (const [name, limit] of ipConnectLimits) if (limit.expiry <= now) ipConnectLimits.delete(name);
    for (const ws of wss.clients) {
      let peer;
      for (const candidate of localPeers.values())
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
  maintenance.unref?.();

  const beat = setInterval(() => {
    heartbeat().catch(() => {});
  }, heartbeatMs);
  beat.unref?.();

  const initial = startRedis();
  initial.catch(() => {});

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    closed = true;
    clearInterval(maintenance);
    clearInterval(beat);
    for (const timer of requestTimers.values()) clearTimeout(timer);
    requestTimers.clear();
    if (redis.status === "ready") {
      await run(() =>
        redis
          .pipeline()
          .hdel(nodesKey, instanceId)
          .publish(busChannel, JSON.stringify({ kind: "inst-remove", id: instanceId }))
          .exec(),
      );
    }
    try {
      redis.disconnect();
      sub.disconnect();
    } catch {}
  }

  server.on("close", () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {}
    }
    wss.close();
    shutdown().catch(() => {});
  });

  wss.shutdown = shutdown;
  wss.instanceId = instanceId;
  return wss;
}

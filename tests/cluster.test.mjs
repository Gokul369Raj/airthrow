/**
 * Cross-instance signaling integration test.
 *
 * Spins up two independent signaling servers in one process, each attached to
 * the same real Redis through `attachWebSignalingCluster`, and drives WebSocket
 * clients against them. This is the topology Vercel Functions WebSockets use in
 * production (multiple function instances sharing one Redis).
 *
 * Usage:
 *   REDIS_URL=rediss://... npm run test:cluster
 * or place REDIS_URL in .env.local and run without arguments.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { attachWebSignalingCluster } from "../signaling-cluster.mjs";

function resolveRedisUrl() {
  if (process.env.REDIS_URL) return process.env.REDIS_URL;
  try {
    const envFile = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
    const line = envFile.split("\n").find((entry) => entry.startsWith("REDIS_URL="));
    return line ? line.slice("REDIS_URL=".length).trim().replace(/^"|"$/g, "") : null;
  } catch {
    return null;
  }
}

const redisUrl = resolveRedisUrl();
if (!redisUrl) {
  console.log("SKIP cluster test: REDIS_URL is not configured.");
  process.exit(0);
}

const requestTtl = 1500;
const prefix = `airweb:test:${Date.now()}:${Math.random().toString(16).slice(2, 8)}:`;
const baseEnv = {
  REDIS_URL: redisUrl,
  AIRWEB_ORIGINS: "https://airthrow.test",
  AIRWEB_TRUST_PROXY: "1",
  AIRWEB_INTERNET_RELAY: "1",
  AIRWEB_NEARBY: "1",
  VERCEL: "1",
  AIRWEB_STUN_URLS: "stun:stun.cloudflare.com:3478",
  AIRWEB_REDIS_PREFIX: prefix,
  AIRWEB_REQUEST_TTL_MS: String(requestTtl),
  ...(process.env.AIRWEB_DEBUG === "1" ? { AIRWEB_DEBUG: "1" } : {}),
};
const servers = [];
const wssList = [];
const clients = [];

async function startServer() {
  const server = createServer((req, res) => res.writeHead(426).end());
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const wss = attachWebSignalingCluster(server, baseEnv, {});
  servers.push(server);
  wssList.push(wss);
  return { port: server.address().port, wss };
}

function client(port, ip) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/web-signal`, {
    origin: "https://airthrow.test",
    headers: { host: "airthrow.test", "x-forwarded-proto": "https", "x-forwarded-for": ip, "x-vercel-forwarded-for": ip },
  });
  const inbox = [];
  const waiters = [];
  function deliver(message) {
    const index = waiters.findIndex((waiter) => waiter.match(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      inbox.push(message);
    }
  }
  ws.on("message", (data, binary) => {
    if (binary) {
      deliver({ binary: true, data });
      return;
    }
    try {
      deliver(JSON.parse(data.toString("utf8")));
    } catch {}
  });
  const waitFor = (match, label, timeout = 12000) => {
    const index = inbox.findIndex(match);
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const position = waiters.findIndex((waiter) => waiter.timer === timer);
        if (position >= 0) waiters.splice(position, 1);
        reject(new Error(`timeout waiting for ${label}: ${JSON.stringify(inbox).slice(0, 600)}`));
      }, timeout);
      waiters.push({ match, resolve, timer });
    });
  };
  const handle = {
    ws,
    inbox,
    waitFor,
    send: (message) => ws.send(JSON.stringify(message)),
    open: () =>
      new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      }),
  };
  clients.push(handle);
  return handle;
}

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  passed += 1;
  console.log(`ok ${passed} - ${message}`);
}

async function connect(port, ip, name, kind, session = randomBytes(16).toString("hex")) {
  const peer = client(port, ip);
  await peer.open();
  const welcome = await peer.waitFor((m) => m.type === "welcome", `${name} welcome`);
  peer.send({ type: "identify", name, kind, savedPairs: [], guest: session, discussionSession: session });
  const presence = await peer.waitFor((m) => m.type === "presence", `${name} presence`);
  return { peer, welcome, presence, session };
}

let failed = false;
try {
  const s1 = await startServer();
  const s2 = await startServer();
  assert(s1.wss.instanceId !== s2.wss.instanceId, "two independent signaling instances started");

  const A = await connect(s1.port, "203.0.113.10", "Alice", "desktop");
  const B = await connect(s2.port, "203.0.113.20", "Bob", "phone");
  assert(
    A.welcome.internetAvailable === true && B.welcome.internetAvailable === true,
    "welcome advertises internet relay on both instances",
  );
  assert(A.welcome.iceServers.length === 1 && A.welcome.iceServers[0].urls[0] === "stun:stun.cloudflare.com:3478", "welcome includes configured STUN");
  A.peer.send({ type: "ping" });
  const pong = await A.peer.waitFor((m) => m.type === "pong", "Alice pong");
  assert(pong.type === "pong", "application ping replies with pong");

  const nearby = await connect(s2.port, "203.0.113.30", "Nearby test", "phone");
  A.peer.send({ type: "discussion-location", enabled: true, latitude: 13, longitude: 77.6, accuracy: 20 });
  nearby.peer.send({ type: "discussion-location", enabled: true, latitude: 13.02, longitude: 77.6, accuracy: 20 });
  B.peer.send({ type: "discussion-location", enabled: true, latitude: 14, longitude: 77.6, accuracy: 20 });
  const discovery = await A.peer.waitFor((m) => m.type === "presence" && m.devices.some((device) =>
    device.name === "Nearby test"), "mutual location discovery");
  assert(discovery.devices.length === 1 && discovery.devices[0].relay === "Internet relay" &&
    !("geo" in discovery.devices[0]), "4 km discovery works across instances without exposing coordinates");
  for (const peer of [A.peer, B.peer, nearby.peer]) peer.send({ type: "discussion-location", enabled: false });

  const moderator = await connect(s1.port, "203.0.113.50", "Moderator", "desktop");
  const speaker = await connect(s2.port, "203.0.113.60", "Speaker", "phone");
  moderator.peer.send({ type: "discussion-create", title: "Cross-node discussion", listed: true });
  const created = await moderator.peer.waitFor((m) => m.type === "discussion-state" && m.room, "discussion created");
  speaker.peer.send({ type: "discussion-join", room: created.room.id });
  await moderator.peer.waitFor((m) => m.type === "discussion-state" && m.pending.some((person) =>
    person.id === speaker.welcome.id), "moderation request across nodes");
  speaker.peer.send({ type: "discussion-moderate", action: "approve", target: moderator.welcome.id });
  speaker.peer.send({ type: "discussion-sync" });
  const waiting = await speaker.peer.waitFor((m) => m.type === "discussion-state", "unapproved visitor");
  assert(!waiting.room, "a visitor cannot approve access");
  moderator.peer.send({ type: "discussion-moderate", action: "approve", target: speaker.welcome.id });
  await speaker.peer.waitFor((m) => m.type === "discussion-state" && m.room?.id === created.room.id, "approved guest");
  speaker.peer.send({ type: "discussion-text", target: moderator.welcome.id, text: "Cross-node room message" });
  await moderator.peer.waitFor((m) => m.type === "discussion-message" && m.text === "Cross-node room message", "private room text");
  moderator.peer.ws.close();
  const admin = await connect(s2.port, "203.0.113.50", "Moderator", "desktop", moderator.session);
  await admin.peer.waitFor((m) => m.type === "discussion-state" && m.room?.id === created.room.id, "restored creator");
  admin.peer.send({ type: "discussion-moderate", action: "block", target: speaker.welcome.id });
  await speaker.peer.waitFor((m) => m.type === "discussion-feedback" && /removed/.test(m.message), "room block");
  speaker.peer.send({ type: "discussion-join", room: created.room.id });
  await speaker.peer.waitFor((m) => m.type === "discussion-feedback" && /blocked/.test(m.message), "blocked guest cannot rejoin");
  assert(true, "moderation, direct text, admin reconnect and room bans work across instances");
  admin.peer.send({ type: "discussion-leave" });
  // Remembered pairing, creator on instance 1 and joiner on instance 2.
  A.peer.send({ type: "create", remember: true });
  const invite = await A.peer.waitFor((m) => m.type === "invite", "Alice invite");
  assert(/^[A-F0-9]{10}$/.test(invite.code), "invite code created");
  B.peer.send({ type: "join", code: invite.code, remember: true });
  const bobRemembered = await B.peer.waitFor((m) => m.type === "remembered", "Bob remembered");
  assert(
    bobRemembered.name === "Alice" && /^[a-f0-9]{64}$/.test(bobRemembered.key),
    "joiner receives pairing key and creator name across instances",
  );
  const bobPaired = await B.peer.waitFor((m) => m.type === "paired", "Bob paired");
  assert(bobPaired.ack === true, "joiner receives paired ack");
  B.peer.send({ type: "pair-ready" });
  const aliceRemembered = await A.peer.waitFor((m) => m.type === "remembered", "Alice remembered");
  assert(aliceRemembered.name === "Bob" && aliceRemembered.key === bobRemembered.key, "creator confirms pairing across instances");
  await A.peer.waitFor((m) => m.type === "paired", "Alice paired");

  const aSeesBob = await A.peer.waitFor(
    (m) => m.type === "presence" && m.devices.some((d) => d.name === "Bob" && d.remembered),
    "Alice sees remembered Bob",
  );
  const bobDevice = aSeesBob.devices.find((d) => d.name === "Bob");
  assert(bobDevice.relay === "Internet relay", "saved pair across instances can use internet relay");
  const bSeesAlice = await B.peer.waitFor(
    (m) => m.type === "presence" && m.devices.some((d) => d.name === "Alice" && d.remembered),
    "Bob sees remembered Alice",
  );
  assert(bSeesAlice.devices.find((d) => d.name === "Alice").relay === "Internet relay", "joiner sees internet relay route");

  // Signaling relay (WebRTC SDP/candidates) across instances.
  A.peer.send({
    type: "signal",
    target: bobDevice.id,
    data: { candidate: { candidate: "candidate:1 1 UDP 2122252543 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 } },
  });
  const signal = await B.peer.waitFor((m) => m.type === "signal", "Bob signal");
  assert(signal.from === A.welcome.id && signal.data.candidate.sdpMid === "0", "signal relayed across instances");

  // Instant transfer request: send, accept.
  const job1 = "a".repeat(32);
  A.peer.send({ type: "request", target: bobDevice.id, job: job1, files: [{ name: "x.txt", size: 5, type: "text/plain" }] });
  const request1 = await B.peer.waitFor((m) => m.type === "request" && m.job === job1, "Bob request");
  assert(request1.from === A.welcome.id && request1.files[0].name === "x.txt", "transfer request delivered across instances");
  B.peer.send({ type: "request-response", job: job1, accept: true });
  const result1 = await A.peer.waitFor((m) => m.type === "request-result" && m.job === job1, "Alice request result");
  assert(result1.accepted === true && result1.from === B.welcome.id, "accept forwarded across instances");

  // Binary relay frames across instances.
  const payload = Buffer.from("hello-relay");
  const frame = Buffer.alloc(37 + payload.length);
  frame.write(bobDevice.id, 0, 36, "ascii");
  frame[36] = 1;
  payload.copy(frame, 37);
  A.peer.ws.send(frame, { binary: true });
  const binary = await B.peer.waitFor((m) => m.binary, "Bob binary frame");
  assert(
    binary.data.toString("ascii", 0, 36) === A.welcome.id &&
      binary.data[36] === 1 &&
      binary.data.subarray(37).toString() === "hello-relay",
    "binary relay frame forwarded across instances",
  );

  // Decline and cancel.
  const job2 = "b".repeat(32);
  A.peer.send({ type: "request", target: bobDevice.id, job: job2, files: [{ name: "y.txt", size: 1, type: "text/plain" }] });
  await B.peer.waitFor((m) => m.type === "request" && m.job === job2, "Bob request 2");
  A.peer.send({ type: "request-cancel", job: job2, target: bobDevice.id });
  const cancelled = await B.peer.waitFor((m) => m.type === "request-closed" && m.job === job2, "Bob cancelled");
  assert(cancelled.reason === "cancelled", "cancel forwards request-closed across instances");
  const job3 = "c".repeat(32);
  A.peer.send({ type: "request", target: bobDevice.id, job: job3, files: [{ name: "z.txt", size: 1, type: "text/plain" }] });
  await B.peer.waitFor((m) => m.type === "request" && m.job === job3, "Bob request 3");
  B.peer.send({ type: "request-response", job: job3, accept: false });
  const declined = await A.peer.waitFor((m) => m.type === "request-result" && m.job === job3, "Alice declined");
  assert(declined.accepted === false, "decline returns request-result across instances");

  // Request expiry (AIRWEB_REQUEST_TTL_MS=1500 in this test).
  const job4 = "d".repeat(32);
  A.peer.send({ type: "request", target: bobDevice.id, job: job4, files: [{ name: "w.txt", size: 1, type: "text/plain" }] });
  await B.peer.waitFor((m) => m.type === "request" && m.job === job4, "Bob request 4");
  const expiredForBob = await B.peer.waitFor((m) => m.type === "request-closed" && m.job === job4, "Bob expiry");
  const expiredForAlice = await A.peer.waitFor((m) => m.type === "request-result" && m.job === job4, "Alice expiry");
  assert(expiredForBob.reason === "expired" && expiredForAlice.accepted === false, "request expiry notifies both sides across instances");

  // Room created on instance 1, joined from instance 2.
  const C = await connect(s1.port, "203.0.113.30", "Carol", "desktop");
  const D = await connect(s2.port, "203.0.113.40", "Dave", "desktop");
  C.peer.send({ type: "create-room" });
  const carolRoom = await C.peer.waitFor((m) => m.type === "presence" && m.roomCode, "Carol room");
  D.peer.send({ type: "join-room", code: carolRoom.roomCode });
  const davePresence = await D.peer.waitFor(
    (m) => m.type === "presence" && m.devices.some((d) => d.name === "Carol"),
    "Dave sees Carol",
  );
  assert(davePresence.room === true && davePresence.roomCode === carolRoom.roomCode, "room join across instances");
  const carolPresence = await C.peer.waitFor(
    (m) => m.type === "presence" && m.devices.some((d) => d.name === "Dave"),
    "Carol sees Dave",
  );
  assert(carolPresence.devices.some((d) => d.name === "Dave"), "room members discover each other across instances");

  // A peer disconnecting updates presence on the other instance.
  A.peer.ws.close();
  await B.peer.waitFor(
    (m) => m.type === "presence" && !m.devices.some((d) => d.name === "Alice"),
    "Bob presence after Alice leaves",
  );
  assert(true, "disconnect updates presence across instances");
  await C.peer.waitFor((m) => m.type === "presence" && !m.devices.some((d) => d.name === "Alice"), "Carol presence after Alice leaves");

  console.log(`\n${passed} cluster assertions passed against live Redis.`);
} catch (error) {
  failed = true;
  console.error(`\nCLUSTER TEST FAILED: ${error.message}`);
} finally {
  for (const entry of clients) {
    try {
      entry.ws.close();
    } catch {}
  }
  await Promise.all(wssList.map((wss) => wss.shutdown().catch(() => {})));
  for (const server of servers) server.close();
  await new Promise((resolve) => setTimeout(resolve, 250));
  process.exit(failed ? 1 : 0);
}

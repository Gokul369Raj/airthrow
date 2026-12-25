import { createServer } from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { attachWebSignaling } from "../signaling.mjs";

const target = Number(process.argv[2] ?? 5000);
if (!Number.isInteger(target) || target < 2 || target > 5000) throw new Error("Use a target of 2–5000 clients.");
const server = createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const wss = attachWebSignaling(server, { AIRWEB_NEARBY: "0", AIRWEB_TRUST_PROXY: "1", AIRWEB_MAX_SOCKETS: "5000" });
const clients = new Set();
const started = performance.now();
const cpu = process.cpuUsage();
let failures = 0;

function waitFor(socket, predicate) {
  return new Promise((resolve, reject) => {
    function finish(error, value) {
      clearTimeout(timer);
      socket.off("message", receive);
      socket.off("close", closed);
      if (error) reject(error);
      else resolve(value);
    }
    function receive(data) {
      const message = JSON.parse(data);
      if (predicate(message)) finish(null, message);
    }
    function closed() {
      finish(new Error("Socket closed before receiving the expected message."));
    }
    const timer = setTimeout(() => finish(new Error("Timed out waiting for a message.")), 8000);
    socket.on("message", receive);
    socket.once("close", closed);
  });
}

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

async function connect(index) {
  const socket = new WebSocket(origin.replace("http:", "ws:") + "/web-signal", {
    origin,
    headers: { "x-forwarded-for": `10.0.${Math.floor(index / 256)}.${index % 256}` },
  });
  clients.add(socket);
  socket.once("close", () => clients.delete(socket));
  socket.on("error", () => {});
  try {
    const welcome = await waitFor(socket, (message) => message.type === "welcome");
    socket.id = welcome.id;
    const ready = waitFor(socket, (message) => message.type === "presence");
    send(socket, { type: "identify", name: `Test guest ${index}` });
    await ready;
    return socket;
  } catch {
    failures++;
    socket.terminate();
    return null;
  }
}

async function measure(sender, receiver, count, direct) {
  const times = [];
  for (let index = 0; index < count; index++) {
    const text = `Load test ${direct ? "direct" : "room"} ${index}`;
    const response = waitFor(receiver, (message) => message.type === "discussion-message" && message.text === text);
    const start = performance.now();
    send(sender, { type: "discussion-text", text, ...(direct ? { target: receiver.id } : {}) });
    try {
      await response;
      times.push(performance.now() - start);
    } catch {
      break;
    }
    await delay(120);
  }
  times.sort((a, b) => a - b);
  const percentile = (fraction) => Number(times[Math.ceil(times.length * fraction) - 1]?.toFixed(1)) || null;
  return { attempted: count, received: times.length, p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) };
}

try {
  const [host, guest] = await Promise.all([connect(0), connect(1)]);
  if (!host || !guest) throw new Error("Cannot connect test participants.");
  for (const participant of [host, guest]) {
    const discovery = waitFor(participant, (message) => Array.isArray(message.nearby));
    send(participant, { type: "discussion-location", enabled: true, latitude: 12.97, longitude: 77.6, accuracy: 25 });
    await discovery;
  }
  for (let index = 2; index < target; index += 20) {
    await Promise.all(Array.from({ length: Math.min(20, target - index) }, (_, offset) => connect(index + offset)));
    await delay(60);
  }
  const peak = clients.size;
  const hidden = waitFor(guest, (message) => message.type === "presence" &&
    message.nearbyProfiles?.every((person) => person.id !== host.id));
  send(host, { type: "discussion-location", enabled: false });
  await hidden;
  const rediscovered = waitFor(guest, (message) => message.type === "presence" &&
    message.nearbyProfiles?.some((person) => person.id === host.id));
  const discoveryStart = performance.now();
  send(host, { type: "discussion-location", enabled: true, latitude: 12.97, longitude: 77.6, accuracy: 25 });
  await rediscovered;
  const discoveryMs = Number((performance.now() - discoveryStart).toFixed(1));
  const direct = await measure(host, guest, 20, true);
  const created = waitFor(host, (message) => message.room?.title === "Load test room");
  send(host, { type: "discussion-create", title: "Load test room", listed: false });
  const { room } = await created;
  const pending = waitFor(host, (message) => message.pending?.some((person) => person.id === guest.id));
  send(guest, { type: "discussion-join", room: room.id });
  await pending;
  const joined = waitFor(guest, (message) => message.room?.id === room.id);
  send(host, { type: "discussion-moderate", target: guest.id, action: "approve" });
  await joined;
  const roomChat = await measure(host, guest, 20, false);
  const reconnect = [...clients].slice(2, 12);
  await Promise.all(reconnect.map(async (socket) => {
    const closed = once(socket, "close");
    socket.close();
    await closed;
  }));
  const reconnected = (await Promise.all(reconnect.map((_, index) => connect(index + 2)))).filter(Boolean).length;
  const usage = process.cpuUsage(cpu);
  console.log(JSON.stringify({
    target, peak, failures, discoveryMs, direct, roomChat, reconnected,
    seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
    combinedCpuSeconds: Number(((usage.user + usage.system) / 1e6).toFixed(2)),
    combinedRssMiB: Math.round(process.memoryUsage.rss() / 1048576),
  }, null, 2));
  if (failures || peak !== target || direct.received < 20 || roomChat.received < 20 || reconnected !== reconnect.length) process.exitCode = 1;
} finally {
  for (const socket of clients) socket.terminate();
  wss.close();
  server.close();
}

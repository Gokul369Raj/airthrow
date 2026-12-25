import { createServer } from "node:http";
import { attachWebSignaling } from "../signaling.mjs";
import { attachWebSignalingCluster } from "../signaling-cluster.mjs";

/**
 * Vercel Functions WebSocket entry point.
 *
 * Vercel upgrades WebSocket connections for a Node function when its default
 * export is an `http.Server`. Each function instance accepts its own sockets;
 * with REDIS_URL set, signaling-cluster.mjs coordinates presence, invites,
 * requests and relay frames across all live instances through Redis. Without
 * REDIS_URL (for example a local `vercel dev` without env), it falls back to
 * the single-instance signaling implementation.
 */
const server = createServer((req, res) => {
  const pathname = req.url?.split("?")[0];
  if (req.method === "GET" && (pathname === "/api/web-signal" || pathname === "/healthz")) {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end("ok");
    return;
  }
  res.writeHead(426, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end("Upgrade Required");
});

const options = { standalone: true };
if (process.env.REDIS_URL) {
  attachWebSignalingCluster(server, process.env, options);
} else {
  attachWebSignaling(server, process.env, options);
}

export default server;

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { attachWebSignaling, requestIsSecure } from "./signaling.mjs";

const root = fileURLToPath(new URL("./dist/", import.meta.url));
const port = Number(process.env.AIRWEB_PORT || 5180);
const host = process.env.AIRWEB_HOST || "0.0.0.0";
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("AIRWEB_PORT must be an integer between 1 and 65535.");
}
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

await stat(path.join(root, "index.html"));

function secureHeaders(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(self), microphone=(self), geolocation=(self), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()",
  );
  res.setHeader("Content-Security-Policy", contentSecurityPolicy);
  if (requestIsSecure(req, process.env)) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }
}

const server = createServer(
  {
    maxHeaderSize: 16384,
    requestTimeout: 15000,
    headersTimeout: 12000,
    keepAliveTimeout: 5000,
    connectionsCheckingInterval: 30000,
  },
  async (req, res) => {
    secureHeaders(req, res);
    if (!["GET", "HEAD"].includes(req.method)) {
      res.setHeader("Allow", "GET, HEAD");
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" }).end("Method not allowed");
      return;
    }
    const head = req.method === "HEAD";
    if (req.url === "/healthz") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(head ? undefined : "ok");
      return;
    }
    try {
      const url = new URL(req.url, "http://localhost");
      const route = decodeURIComponent(url.pathname);
      if (route.includes("\0") || route.includes("\\")) throw Error("Invalid path");
      const target = path.resolve(
        root,
        "." + (route === "/" ? "/index.html" : route),
      );
      if (target !== root.slice(0, -1) && !target.startsWith(root)) throw Error("Missing");
      const payload = await readFile(target);
      res.setHeader(
        "Content-Type",
        types[path.extname(target).toLowerCase()] || "application/octet-stream",
      );
      if (route.startsWith("/assets/")) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (route === "/share-worker.js") {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Service-Worker-Allowed", "/");
      } else if (route.startsWith("/badges/")) {
        res.setHeader("Cache-Control", "public, max-age=604800");
      } else if (route.startsWith("/airthrow-")) {
        res.setHeader("Cache-Control", "public, max-age=86400");
      } else {
        res.setHeader("Cache-Control", "no-cache");
      }
      res.end(head ? undefined : payload);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(head ? undefined : "Not found");
    }
  },
);

server.maxHeadersCount = 64;
server.maxRequestsPerSocket = 1000;
server.on("clientError", (error, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  else socket.destroy();
});

const wss = attachWebSignaling(server, process.env, { standalone: true });
server.listen(port, host, () => {
  console.log("AirThrow Web listening on", server.address().port);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`AirThrow Web shutting down (${signal})`);
  for (const client of wss.clients) {
    try {
      client.close(1001, "Server shutting down");
    } catch {}
  }
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

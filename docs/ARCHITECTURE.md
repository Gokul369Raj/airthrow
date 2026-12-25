# Batchit (AirThrow Web) — Architecture & Security

This document describes the standalone Batchit web app in this repository (published as the web-only repository): how voice rooms and relayed audio work, how instant transfer requests work, how devices pair and reconnect across networks, how the signaling tier scales with Redis, how the service worker and notifications fit in, and the hardening applied so a public or LAN deployment resists common web and signaling attacks.

## 1. Components

| Part | File | Responsibility |
|---|---|---|
| Static + signaling server | `server.mjs` | Serves the built PWA from `dist`, adds security headers, exposes `/healthz`, attaches the in-memory WebSocket signaling endpoint at `/api/web-signal` (and `/web-signal`). |
| Signaling relay (single process) | `signaling.mjs` | Presence, nearby discovery, pairing invites, temporary rooms, saved-pairing handshakes, instant transfer requests, approval routing, WebRTC signal relay, optional in-memory byte relay, ping/pong keepalive. |
| Signaling cluster (multi-instance) | `signaling-cluster.mjs` | Same protocol across serverless function instances using Redis: peer snapshots in a hash, pub/sub directed messages, atomic Lua scripts for pending requests and approvals, heartbeats and stale-node pruning. |
| Vercel Function entry | `api/web-signal.mjs` | Exports an `http.Server` for Vercel Functions WebSockets; uses the Redis cluster when `REDIS_URL` is set and falls back to in-memory signaling otherwise. |
| Voice rooms & calls | `discussions.mjs`, `src/voice.js`, `src/VoiceStage.jsx`, `src/DiscussionsPanel.jsx` | Moderated public rooms, nearby private calls, room chat/reactions and file sharing; WebRTC audio mesh with automatic microphone start, ICE retry and G.711 µ-law relayed-audio fallback over the signaling WebSocket. |
| Client bundle | `src/*` | React PWA (`main.jsx`), transfer state machine (`transfer.js`), download/sink storage (`storage.js`), copy (`language.js`), design tokens and visuals (`style.css`, `ParticleRays.jsx`), badge mapping (`badges.js`). |
| Service worker | `public/share-worker.js` | Offline app shell cache, Web Share Target inbox, notification display/actions, notification click routing. |
| PWA & SEO metadata | `index.html`, `public/*` | Install metadata, share target, theme colors, Open Graph/Twitter/JSON-LD, `robots.txt`, `sitemap.xml`, `llms.txt`, icons and `og-image.png`. |

Without `REDIS_URL`, all signaling state lives in one Node process's memory; there is no database, no account system, and no server-side file storage. With `REDIS_URL`, multiple function instances share presence and routing through short-lived Redis keys; file bytes still travel peer-to-peer (WebRTC) or in memory through the optional relay.

## 2. Instant request protocol

PairDrop-style parity: a receiver learns about a pending transfer immediately over WebSocket, before any WebRTC or DataChannel negotiation completes. No file bytes move until the receiver accepts.

```
Sender                         Server                          Receiver
  |  request{job,target,files}   |                                |
  |----------------------------->| validate target/eligibility    |
  |                              | validate+normalize file meta   |
  |                              | rate limits, busy check        |
  |                              | store pending (TTL 60s)        |
  |                              |  request{job,from,files,...}   |
  |                              |------------------------------->| instant dialog + title/
  |  (parallel: RTCPeerConnection + DataChannel/relay setup)      | favicon/badge/chime/SW notification
  |                              |                                |
  |                              |   request-response{job,accept} |
  |                              |<-------------------------------|
  |  request-result{job,accepted}|                                |
  |<-----------------------------|                                |
  |== DTLS-encrypted DataChannel (or LAN/internet relay) bytes ==|
  |         offer{job,files} over channel only after acceptance  |
  |<------------------------------------------------------------>|
```

Key points implemented in `transfer.js` and the signaling modules:

- **Instant push**: the `request` message is forwarded as soon as the server validates it. Latency is one WebSocket hop; the receiver UI and notification do not wait for ICE/DataChannel setup.
- **Metadata binding**: the server normalizes `files` (`name`, `size`, `type` only, control characters stripped, ≤ 64 files, ≤ 8 GiB total). The receiver stores the approved metadata. A DataChannel `offer` is auto-accepted only when `job`, sender id and exact normalized file metadata match the approved request. A mismatched offer is rejected and the request is closed.
- **One pending request per receiver** (server-enforced) and at most **4 pending per sender**, **512** total pending requests.
- **Fail fast**: decline sends `request-result{accepted:false}` immediately; sender marks the job "Declined". Receiver disconnect sends `receiver-left`; sender disconnect sends `request-closed{sender-left}`; expiry sends both `request-result{reason:"expired"}` to the sender and `request-closed{reason:"expired"}` to the receiver.
- **Precise expiry**: each pending request has its own timer (`AIRWEB_REQUEST_TTL_MS`, default 60000 ms, clamped 500–300000 ms). The receiver dialog shows a live countdown and closes when the server expires it.
- **Safe cancellation**: `request-cancel` is honored only from the sender that owns the pending request, or from the approved sender for a job in the short-lived `accepted` map. Bystanders cannot close other users' prompts.
- **Late offers** after decline/expiry are rejected (`Request closed` / `Declined`).
- **Legacy fallback**: if a peer sends an `offer` over the DataChannel without a prior relayed request, the existing receiver prompt path still works.

### Message reference

Client → server:

| Type | Fields | Notes |
|---|---|---|
| `ping` | — | Application-level keepalive; server replies `pong`. Allowed before `identify`. |
| `identify` | `name`, `kind`, `savedPairs[]` | Name ≤ 32 chars after control/bidi stripping. 10 s timeout to identify. |
| `rename` / `saved-pairs` / `forget` / `block` | as named | Saved pair keys are 64 lowercase hex chars, max 32. |
| `nearby` | `enabled` | Only honored when the connection has a direct LAN scope. |
| `create`, `join`, `create-room`, `join-room`, `leave`, `leave-room` | code/flags | Pairing codes: 10 uppercase hex, single use, 5 min TTL. `create`/`join` take `remember`; rooms: `ROOM-[A-F0-9]{8}`, max 16 members. |
| `request` | `job`, `target`, `files[]` | `job` = 32 lowercase hex. |
| `request-response` | `job`, `accept` | Only the addressed receiver can answer. |
| `request-cancel` | `job`, `target` | Pending or recently accepted job owned by this sender. |
| `signal` | `target`, `data` | SDP offer/answer or ICE candidate, validated shape and size. |
| `pair-ready` | — | Joiner confirms it stored the pairing key; server then completes the remembered pairing on the creator side. |
| binary relay frames | 36-byte target + 1 type + payload | Type 0 offer, 1 text, 2 binary (files) or 2 with an `AV\x01\x00` magic prefix (relayed voice), only for eligible relay routes, ≤ 2 MiB buffered on target. |
| `discussion-*` | room/direct message variants | `discussion-sync`, `discussion-create`, `discussion-join`, `discussion-moderate`, `discussion-leave`, `discussion-text`, `discussion-reaction`, `discussion-call`, `discussion-call-accept`, `discussion-call-decline`, `discussion-voice`, `discussion-voice-retry`. Voice signals are valid SDP/ICE payloads forwarded only between members of the same room. |

Server → client: `welcome`, `presence`, `invite` (echoes `remember`), `paired`, `remembered`, `pong`, `request`, `request-result`, `request-error`, `request-closed`, `signal`, `relay-error`, `error`. `presence.devices[]` entries carry `{id, name, kind, relay, remembered, pairId?}`; `pairId` is the SHA-256 hash of a shared pairing key and is never the key itself.

## 3. Pairing, discovery and eligibility

- Devices are eligible to interact only when they share a scope: a temporary room, a direct private-LAN nearby scope, or a saved pairing on the same origin.
- **Pairing codes and invite links**: `create` returns a 40-bit single-use code valid for 5 minutes. The invite link is `/?pair=<code>&remember=1` (or `remember=0` when the creator unchecks "Remember this pairing on both devices"). Opening the link auto-joins once after the WebSocket `welcome` handshake and immediately strips the query string with `history.replaceState`. Room links (`/?room=ROOM-…`) stay manual-join.
- **Remembered pairing handshake**: when both sides opt in on `https://` (or localhost), the joiner receives a 256-bit random key, stores it and acknowledges with `pair-ready`; only then does the creator store the key, receive `remembered` and show the paired check badge. Both sides leave nearby/room isolation so the two devices stay connected on any network. Saved pairings reconnect automatically on reload or app restart because every `identify` carries the stored keys.
- **Offline saved devices**: the client stores saved pairings in `localStorage` under `airweb-pairs`; when a saved peer is not currently online, its tile stays visible in a dimmed "Saved devices" state (or in place, disabled) with "Waiting for connection"/"Offline", and reconnects automatically once the connection returns or the peer opens AirThrow.
- `AIRWEB_NEARBY` is **on by default** for direct private-LAN / localhost preview. LAN scope requires the socket's local address and peer address to be in the same private `/24` and the request `Host` to be that LAN IP; localhost preview requires a single private IPv4 interface. When `AIRWEB_ORIGINS` is configured, LAN discovery is disabled.
- The local relay (fallback when WebRTC fails) requires both peers in the same eligible scope. The internet relay additionally requires `AIRWEB_INTERNET_RELAY=1`, an allowlisted HTTPS origin, TLS or loopback proxy connection, and a room or saved pairing.

## 4. Cross-network signaling, Redis cluster and reconnects

### Signaling path

The client connects to `VITE_SIGNAL_PATH` or `/api/web-signal`. Both signaling implementations, the Vite dev middleware and the Vercel Function accept `/api/web-signal` and legacy `/web-signal`.

### Multi-instance cluster (`signaling-cluster.mjs`)

Vercel Functions WebSockets may run many concurrent instances, so per-socket state cannot live in one process alone. With `REDIS_URL` set:

- Each instance owns its local WebSocket connections and publishes its live peer snapshot to a Redis hash `<prefix>nodes` (`AIRWEB_REDIS_PREFIX`, default `airweb:`). A heartbeat every 15 s refreshes the instance entry; entries older than 60 s are pruned, and clean disconnects publish `node-remove`.
- Presence is computed from the union of all live snapshots, so saved pairings, rooms and nearby scopes work across instances.
- Directed messages (WebRTC `signal`, `request`, `request-result`, `request-closed`, relay frames, pairing commands) are published to the owning instance's Redis channel and fanned out to local sockets by target id. Broadcast changes (presence, room state) publish an instance snapshot update to the shared bus channel.
- Invites and pending requests live in short-lived Redis keys (`invite:*`, `request:*`, `reqto:*`, `reqfrom:*`, approval sets). Hot request create/resolve/finish and approval claim paths run as single atomic Lua scripts to keep round trips (and Upstash command counts) low.
- The standalone in-memory implementation stays the default for local development and self-hosted single-process servers.

### Reconnect strategy

Vercel Hobby Fluid Functions cap a WebSocket connection at roughly 300 seconds (close code 1006), and mobile browsers suspend sockets when backgrounded. The client therefore treats disconnects as routine:

- Reconnect uses exponential backoff (0.5 s → 8 s) with ±20% jitter, resets after a successful `welcome`, and deduplicates concurrent connects. A 15 s connect timeout and a 55 s silence watchdog close stuck sockets.
- `online`, `offline` and `visibilitychange` events wake or pause the connection immediately; background tabs come back with a fresh handshake.
- The client sends an application-level `{"type":"ping"}` every 20 s and expects any message (including `pong`) as proof of life; the server additionally pings at the WS protocol level every 5 s and terminates unresponsive sockets.
- Every reconnect re-sends `identify` with the stored `savedPairs` keys, so the device is immediately re-eligible for its paired peers. Pending transfer requests are still subject to TTL/expiry and are not replayed by the server; the UI marks the job as reconnecting/failed accordingly.

### Voice rooms, calls and relayed audio

- **Rooms & calls**: `discussions.mjs` manages moderated public rooms (host approves/declines/blocks/removes guests, up to six speaking participants), nearby private calls and room chat, reactions and file sharing. Room state snapshots are shared across signaling instances through Redis; directed messages are published to the owning instance. When an instance has not yet received a peer's record, `directed()` and the discussion handlers reload the shared directory once before dropping a message, which removes cross-instance races during joins.
- **Signaling**: clients exchange `discussion-voice` offers/answers and ICE candidates through the server (`validSignal` validates each payload). Each peer pair runs a WebRTC audio connection (`sendrecv`) in a mesh; the member with the lexicographically smaller id initiates.
- **Microphone lifecycle**: joining a room or answering a call calls `getUserMedia` automatically so participants do not need to find the mic button first. The user can mute/unmute at any time; if permission is denied or the device has no microphone, the room stays muted and a notice explains it. Mic acquisition is guarded against duplicate prompts, room changes while the permission prompt is open, and tracks ending mid-call.
- **Direct audio first**: WebRTC uses the configured STUN servers and optional TURN credentials from `iceServers(env)`. A peer that reaches `connected` cancels its relay timer and returns to direct audio.
- **Relayed-audio fallback**: when a peer connection does not reach `connected` within 4.5 s, reports `failed`, or stays `disconnected` for 2.5 s, the client enables relayed audio for that peer. The microphone is resampled from the AudioContext rate to a fixed 16 kHz mono stream, encoded with G.711 µ-law (about 64 kbps) in 100 ms blocks of 1600 samples, and sent as binary WebSocket frames: 36-byte target id + type `2` + 4-byte magic `AV\x01\x00` + µ-law payload. The server relays these frames with the same eligibility checks as file relay bytes (`relayRoute`: room membership, saved pairing or LAN/direct scope, HTTPS origin and `AIRWEB_INTERNET_RELAY=1` for internet relay). The receiver decodes µ-law to float samples in 16 kHz `AudioBuffer`s (Web Audio resamples them to the output device rate) through a per-peer jitter queue (80 ms target lead, resynchronising if it drifts beyond 0.7 s), and the participant card shows **Relayed audio** (`data-audio="relay"`).
- **Asymmetric failures**: incoming relayed audio from a room member is authoritative. If one peer receives relay frames, it switches that peer to relay (and starts sending its own relayed audio) even if its local `RTCPeerConnection` still reports `connected`; this covers one-way failures where only one side can no longer reach the other. Relayed audio continues alongside negotiation retries and switches back to direct audio automatically once a WebRTC path connects.
- **Member-list flapping**: presence/member snapshots can briefly flicker across Redis instances; closing a voice peer is delayed by a 9 s grace period while the member reappears, so audio does not cut out during a transient sync glitch.
- **Storage & privacy**: relayed audio is forwarded in memory and in Redis pub/sub between function instances; it is never stored or recorded. Relayed audio is encrypted in transit by HTTPS/WSS between browser and server, but is not end-to-end encrypted at the server (unlike WebRTC DTLS-SRTP audio).

### NAT traversal and relay

- Default ICE uses STUN only (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`, `stun:stun1.l.google.com:19302`). `AIRWEB_STUN_URLS` overrides this.
- TURN is optional: `AIRWEB_TURN_URLS` plus either `AIRWEB_TURN_SECRET` (coturn-style HMAC time-limited credentials) or static `AIRWEB_TURN_USERNAME` / `AIRWEB_TURN_CREDENTIAL` (server-side, never shipped as shared public credentials).
- If WebRTC cannot connect within four seconds and the peer route allows a relay, transfer bytes fall back to the signaling server: locally in memory, or over the internet relay when `AIRWEB_INTERNET_RELAY=1` and the origin is allowed. Internet relay requires HTTPS (or loopback with `AIRWEB_TRUST_PROXY=1`), and unless `AIRWEB_ORIGINS` is set, strict same-origin (`Origin` equals the request host's `https://` origin). The standalone Node server additionally accepts plain `http://localhost` / `http://127.0.0.1` origins for internet relay when `AIRWEB_INTERNET_RELAY=1` so local tests can exercise relayed voice; the Redis cluster (Vercel) requires HTTPS origins.
- Voice uses the same relay eligibility for its µ-law frames, with a 4.5 s connection timeout and the asymmetric-incoming rule described above. Configure TURN to avoid relaying voice through the application server when lower latency and server bandwidth matter.
- Symmetric NAT on both sides may still require TURN for direct transfers; the server relay works for small/medium payloads but is limited by mobile data, function bandwidth and the ~300 s WebSocket lifetime on Vercel Hobby. Configure TURN for reliable large cross-network transfers.

## 5. Threat model and mitigations

| Threat | Mitigation |
|---|---|
| Cross-site WebSocket hijacking | Upgrade requires an `Origin` header matching the request host or an allowlisted `AIRWEB_ORIGINS` entry; missing/foreign origins get HTTP 403 before upgrade. |
| XSS / injected scripts | Strict CSP: `default-src 'self'`, `script-src 'self'`, `style-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `form-action 'self'`. No inline scripts/styles; React escapes all rendered strings. Vite emits external CSS/JS. `img-src` allows only self/data/blob for previews and favicons. |
| Supply-chain / dependency confusion | Runtime `import()` only for bundled chunks (`fflate`), no CDN or remote fonts. Inter is bundled via `@fontsource/inter`; badge artwork, icons and fonts are self-hosted. |
| Clickjacking | `X-Frame-Options: DENY` plus CSP `frame-ancestors 'none'`. |
| MIME sniffing / content injection | `X-Content-Type-Options: nosniff`; explicit MIME table (including `.xml`); manifest served as `application/manifest+json`. Vercel responses repeat the same CSP and header set. |
| Referrer leakage | `Referrer-Policy: no-referrer`. |
| Cross-origin data leaks | `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, restrictive `Permissions-Policy` (`camera=(self)` only for the in-app QR scanner, everything else off). |
| Path traversal / null bytes / backslashes | URLs are parsed and decoded; `\0` and `\` rejected; resolved path must stay under `dist/`. Encoded traversal returns 404. |
| HTTP method abuse | Only `GET`/`HEAD` allowed; others get `405` with `Allow`. |
| Slowloris / header floods / connection exhaustion | `maxHeaderSize: 16384`, `requestTimeout: 15000`, `headersTimeout: 12000`, `keepAliveTimeout: 5000`, `maxHeadersCount: 64`, `maxRequestsPerSocket: 1000`, `clientError` returns 400 and closes. |
| Signaling floods | Per-socket message budget (150 / 10 s), 64 KiB JSON frames, `maxPayload` 65536 + 37, `perMessageDeflate: false`; WS socket caps: 48 per IP, 256 global, 240 connects/min/IP; identify timeout 10 s; server ping/pong liveness every 5 s; application ping/pong. |
| Pairing brute force | 40-bit single-use codes with 5 min TTL, max 60 pairing actions/min/IP, per-room 16-member cap, 30 s pairing-ack window. |
| Request spam / notification bombing | 12 requests/min/socket and 120/min/IP; one pending per receiver; 4 pending per sender; 512 global pending; pending cleanup and `unref()`'d timers. |
| Malicious peer metadata | File names/types stripped of control characters, length caps, format validation for job ids, SDP and ICE candidates, target/scope checks before any relay. |
| Memory abuse | Accepted-job map is capped and expires after one TTL; rate-limit maps pruned every 5 s; relay target buffered amount capped at 2 MiB; cluster request counters expire. |
| Transport downgrade / MITM | TLS terminates at the host/proxy; when `requestIsSecure` is true (direct TLS or trusted `X-Forwarded-Proto`), HSTS is sent (`max-age=31536000`) and internet relay/secure origins are enabled. `X-Forwarded-*` headers are trusted only when `AIRWEB_TRUST_PROXY` (0–2 hops) is configured. |
| IP spoofing for rate limits | Client IP comes from the socket unless trusted proxy hops are configured, in which case the right-most forwarded address is selected and validated with `net.isIP`. |
| Stored data tampering (localStorage) | Stored display name and paired keys are re-validated on load (length/format whitelist, control-character stripping, max 32 entries). Pairing keys are 256-bit server-generated random values, not derivable from user input. |
| Notification spoofing / stale alerts | Notifications use a fixed tag (`airthrow-incoming`), fixed title `Incoming AirThrow transfer`, body built only from current pending request metadata, and `data` carries only job/sender ids. All incoming notifications and the title/badge are cleared when the request is resolved. |
| Service worker cache poisoning | Only same-origin responses with `response.ok && response.type === "basic"` are cached. Navigation `/` is cached from network responses regardless of query string; `/api/*`, `/web-signal`, `/healthz`, `/share-target` are never cached. Old shell caches are deleted on activate; `airthrow-share-inbox` is preserved for share-target handoff. |
| Shared-computer leftovers | Share-target inbox entries are consumed on open and expire after 10 minutes (only the newest three are retained). Received in-memory files live only for the page session and are revoked when cleared. |
| Redis credential exposure | `REDIS_URL` is server-side only (Vercel env / `.env.local`, never committed; `.env*` is ignored and excluded from Vercel uploads). Upstash TLS (`rediss://`) is used in production; the browser never receives Redis credentials. |

### Response headers

Every HTTP response includes:

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()
Strict-Transport-Security: max-age=31536000   (only when the request is HTTPS)
```

Cache policy: `/assets/*` immutable for one year (Vite content hashes), `/share-worker.js` `no-store` with `Service-Worker-Allowed: /`, device badge drawings (`/badges/*.webp`) seven days, icons one day, other static files `no-cache`/must-revalidate, `/healthz` `no-store`, `.webp` served as `image/webp`. On Vercel the same policy is encoded in `vercel.json` headers.

## 6. Receiver notifications, offline shell and install

- When a `request` arrives, the client immediately opens the "Incoming transfer" dialog, sets `document.title` to `<sender> wants to send <files>`, swaps the favicon to an alert badge, calls `navigator.setAppBadge(1)` when available, and plays a soft two-tone WebAudio chime if notifications were enabled in the menu.
- If notifications are enabled, permission is `granted`, and the tab is hidden, the service worker shows a system notification with **Accept** and **Decline** actions and tag `airthrow-incoming`.
- Clicking the notification body focuses/opens `/`. Clicking an action focuses the app window and posts `{type:"airthrow-notification", action, job, from}` to the page, which routes to the same `accept`/`decline` handlers as the dialog. Messages for other jobs are ignored.
- The chime is intentionally quiet and only plays after an explicit user opt-in; browsers that block autoplay audio simply skip it.
- The menu's **Install app** entry opens a platform-aware instructions dialog (iPhone/iPad Safari Share → Add to Home Screen, Android Chrome menu → Install app/Add to Home screen, Chrome/Edge desktop install icon/menu, Mac Safari Add to Dock) and offers a native **Install now** button when `beforeinstallprompt` has fired. In standalone display mode the entry is hidden.

Service worker fetch strategy (`share-worker.js`, cache `airthrow-shell-v3`):

| Request | Strategy |
|---|---|
| POST `/share-target` | Read multipart form with size/count caps, store in `airthrow-share-inbox` cache under a random token, redirect to `/?share=…&created=…`. |
| GET navigation | Network first; cache the clean `/` HTML for any `/` navigation (query strings still cache under `/`); on network failure fall back to cached `/`. |
| GET `/assets/*`, `/badges/*.webp`, `/airthrow-*.png|svg`, `/apple-touch-icon.png`, `/favicon*`, `/manifest.webmanifest` | Cache first, then network and cache. |
| `/api/*`, `/web-signal`, `/healthz`, `/share-target` | Always bypass the service worker. |
| Other cross-origin requests | Bypass. |

On install the worker precaches `/`, the manifest, icons, favicons and all 18 badge drawings, then parses the cached HTML for hashed `/assets/*` JS/CSS and caches those plus the Latin `woff2` font files referenced by the CSS, so the app shell, fonts, icons and badges render offline after the first load. Only same-origin `basic` responses are cached.

## 7. Deployment checklist

### Local / self-hosted single process

1. Build with `npm run build`; run `server.mjs` under a process manager (Node 22+). Health check: `GET /healthz` returns `ok`.
2. For LAN use on Wi-Fi, keep `AIRWEB_HOST=0.0.0.0` and `AIRWEB_NEARBY=1`; open the printed LAN URL on the other device.
3. Behind a reverse proxy, terminate TLS, set `AIRWEB_HOST=127.0.0.1`, `AIRWEB_ORIGINS=https://your.domain`, `AIRWEB_TRUST_PROXY=1` (or the exact hop count) and `AIRWEB_NEARBY=0`. WebSocket proxying must forward `Upgrade`/`Connection` and `Origin` unchanged; allow idle timeouts ≥ 75 s.
4. Set `AIRWEB_INTERNET_RELAY=1` only if cross-network server relay is acceptable for your bandwidth/abuse budget.
5. Configure TURN (`AIRWEB_STUN_URLS`, `AIRWEB_TURN_URLS`, `AIRWEB_TURN_SECRET` or static username/credential) for reliable cross-network WebRTC.

Example Nginx location:

```nginx
location / {
    proxy_pass http://127.0.0.1:5180;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
location /api/web-signal {
    proxy_pass http://127.0.0.1:5180;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header Origin $http_origin;
    proxy_read_timeout 75s;
}
```

### Vercel + Upstash Redis (production)

1. Import the repository in Vercel (framework Vite, build `npm run build`, output `dist`). `vercel.json` configures the `api/web-signal.mjs` function with Fluid compute (`maxDuration: 300`) and the security/cache headers.
2. Create an Upstash Redis database (TLS `rediss://`) and add `REDIS_URL` to Production/Preview/Development environment variables (or connect the Upstash integration). Without it the function falls back to single-instance memory signaling and peers on different instances will not see each other.
3. Set `AIRWEB_TRUST_PROXY=1`, `AIRWEB_INTERNET_RELAY=1`, `AIRWEB_NEARBY=0`, `AIRWEB_STUN_URLS=stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302`. Optionally set `AIRWEB_ORIGINS=https://your.domain` if you want to pin allowed origins instead of strict same-origin; add TURN variables for reliable cross-network direct transfers.
4. Deploy. Verify `GET /api/web-signal` returns `ok`, a WebSocket upgrade receives `welcome` with `internetAvailable: true`, and `/healthz`-style caching headers and CSP are present on `/`.
5. Vercel Hobby Fluid WebSockets are capped at ~300 s; the client reconnects automatically and re-identifies with saved pairings. For long uninterrupted relayed transfers or heavy use, use TURN and/or a single-process deployment with longer socket lifetimes.
6. `api/web-signal.mjs`, `signaling-cluster.mjs` and `vercel.json` are included in the web-only repository; `tests/cluster.test.mjs` runs the same Redis topology locally given `REDIS_URL`.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `AIRWEB_PORT` | `5180` | Local static + WS server port. |
| `AIRWEB_HOST` | `0.0.0.0` | Local bind address (`127.0.0.1` behind a proxy). |
| `AIRWEB_ORIGINS` | unset (same-origin) | Comma-separated exact allowed origins for WS upgrades and internet relay. Required for LAN-off public deployments if using a different public origin. |
| `AIRWEB_TRUST_PROXY` | unset | Number of trusted proxy hops (0–2); honors `X-Forwarded-For`/`X-Forwarded-Proto`. Set to `1` on Vercel. |
| `AIRWEB_NEARBY` | `1` local; `0` on Vercel | Enables direct private-LAN discovery. |
| `AIRWEB_INTERNET_RELAY` | unset | Allows relayed file bytes and relayed voice (µ-law) through the signaling server for eligible HTTPS-origin peers (plain loopback HTTP is also accepted by the standalone server for local tests). |
| `AIRWEB_STUN_URLS` | Cloudflare + Google STUN | Comma-separated STUN URLs. |
| `AIRWEB_TURN_URLS` | unset | Comma-separated TURN/TURNS URLs. |
| `AIRWEB_TURN_SECRET` | unset | coturn shared secret for time-limited HMAC TURN credentials. |
| `AIRWEB_TURN_USERNAME`, `AIRWEB_TURN_CREDENTIAL` | unset | Static TURN credentials when not using a shared secret. |
| `AIRWEB_REQUEST_TTL_MS` | `60000` | Transfer request expiry (500–300000 ms). |
| `REDIS_URL` | unset | Upstash/Redis URL enabling the multi-instance cluster. |
| `AIRWEB_REDIS_PREFIX` | `airweb:` | Key/channel prefix for Redis state (useful for shared Redis databases/tests). |
| `VITE_SIGNAL_PATH` | `/api/web-signal` | Client WebSocket path override (legacy `/web-signal` also accepted). |

## 8. Verification

Automated coverage (`npm run build && npm test`, 26 Playwright scenarios in `tests/` across a normal server and a relay-enabled server, and 23 assertions in `tests/cluster.test.mjs` against live Redis):

- Instant protocol: immediate relay, metadata normalization, one-pending-per-receiver, self/bystander response rejection, decline/accept, spoofed cancel rejection, malformed request errors, request rate limiting (12/min/socket), precise expiration with a short TTL server and late-accept rejection, application ping/pong.
- Browser instant flow: receiver dialog within 2 s with no bytes sent, hidden-tab system notification content/actions, accept and decline from notification actions, title reset, drag-anywhere overlay, in-app QR scanner joining a pairing invite, offline shell reload, security headers/CSP/cache policy/traversal/405 checks.
- Existing coverage retained: private invite isolation and single-use links, exact-byte multi-file transfers, 68 MiB streaming writable handle, decline/retry/disconnect during approval, LAN discovery and relay fallback, rooms and pasted text, saved pairings (auto-join, default-on remembering, offline saved device tile and reconnect, opt-out links, both sides ack before showing paired, forget), share-target staging, install instructions dialog, Hindi language persistence, mobile layout/keyboard dialog/375 px overflow check, badge artwork with visible device names and matching identity badges (no badge footer), malformed/oversized WebSocket abuse.
- Voice rooms & relayed audio (5 Playwright scenarios): 4 km discovery with moderated join/block/approval, automatic microphone start and mute toggle, private voice call from a nearby card with reconnect, two-way WebRTC audio between room members outside nearby range, and a room where WebRTC is forced to fail (`iceTransportPolicy: "relay"` with no TURN) that falls back to relayed audio in both directions with Web Audio playback verified on both sides.
- Cluster integration (`tests/cluster.test.mjs`, requires `REDIS_URL`): two independent signaling instances sharing Redis cover welcome/internet relay/STUN, invite creation, cross-instance pairing key and ack, remembered pair relay route, signal/request/accept/relay frames/decline/cancel/expiry, room join and discovery, cross-node moderation/join consistency, and disconnect presence updates.

## 9. Known limitations

- Without TURN, symmetric NAT on both sides may not establish direct WebRTC. File bytes and voice then use the server relay fallback: a trusted-server path, limited on Vercel Hobby by the ~300 s WebSocket cap and by function bandwidth/latency (relayed voice adds a server round trip per ~100 ms frame and ~64 kbps per direction), and over plain HTTP it is not encrypted. Configure `AIRWEB_TURN_*` variables for TURN-assisted direct media whenever available.
- Signaling state is single-process in memory unless `REDIS_URL` is configured; Redis adds short-lived routing keys and snapshots, not durable accounts or offline message queues.
- System notifications require HTTPS (or localhost), an installed/controllable service worker, granted permission and a hidden tab. iOS Safari support for notification actions varies; the in-app dialog always appears.
- The in-app QR scanner relies on `BarcodeDetector` + camera permission; the button is hidden where unsupported. Physical phone camera scanning was not hardware-tested.
- The app does not verify real-world identities; eligibility comes from network scope, room membership or previously exchanged pairing keys.
- Notification chime requires prior user interaction/opt-in due to browser autoplay policies.
- The canonical public URL is `https://airthrow-chi.vercel.app/`; search-engine indexing and ranking depend on external crawlers and backlinks.

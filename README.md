# Batchit

**Voice rooms, nearby discovery and private file sharing — right in the browser.**

[![Live site](https://img.shields.io/badge/live-airthrow--chi.vercel.app-2731db)](https://airthrow-chi.vercel.app/)
[![PWA](https://img.shields.io/badge/PWA-installable-2731db)](https://airthrow-chi.vercel.app/)
[![License](https://img.shields.io/badge/license-MIT-2731db)](LICENSE)

Batchit (formerly AirThrow Web) is a free, accountless web app for talking with people and sharing files. Join a moderated voice room, start a private call with someone nearby, or send photos, files, text and clipboard content from one device to another — on the same Wi-Fi or across different networks and states.

It installs as a PWA, works on phones and desktops, and keeps files out of server storage: transfers go peer-to-peer over encrypted WebRTC whenever possible, and voice falls back automatically to relayed audio when a direct connection is blocked.

**Try it live → [airthrow-chi.vercel.app](https://airthrow-chi.vercel.app/)**

![Batchit landing page](docs/screenshots/landing-desktop.png)

## Screenshots

| Voice room | Relayed audio across blocked networks |
| --- | --- |
| ![Voice room with two participants, messages and a reaction](docs/screenshots/voice-room.png) | ![Voice room showing "Relayed audio" under a distant participant](docs/screenshots/voice-room-relayed.png) |

| Nearby discovery | Phone view |
| --- | --- |
| ![Nearby results showing a person within 4 km](docs/screenshots/nearby.png) | <img src="docs/screenshots/landing-mobile.png" alt="Batchit on a phone" width="300" /> |

## Features

- **Voice rooms with moderation** — create a public or link-only room, approve, decline, remove or block guests, and talk in a WebRTC audio mesh with up to six participants. Rooms include text chat, emoji reactions and member-approved file transfers.
- **Private calls from nearby** — allow approximate location (matching within ~4 km, coordinates are rounded on the client and never shared) and call someone nearby directly.
- **Cross-network voice that actually connects** — the microphone turns on automatically when you enter a room or answer a call. Direct WebRTC audio is tried first; if no direct path connects within ~4.5 seconds, or it fails later (symmetric NAT, carrier-grade NAT, strict firewalls), audio switches automatically to **relayed audio** over the WebSocket connection in both directions. The card shows *Relayed audio*, and voice returns to direct WebRTC when a path recovers.
- **Instant file sharing** — pick files on a device card; the receiver sees a request with file names, size and expiry before any bytes move. Accepting streams files over an encrypted WebRTC DataChannel (or an eligible relay fallback) with SHA-256 verification. Drag-and-drop, paste, multi-file batches and ZIP download are included.
- **Pairing and rooms across networks** — one-time QR codes, 10-character codes, invite links and temporary rooms for up to 16 devices. Saved pairings reconnect after a reload.
- **Notifications & background UX** — incoming transfer notifications with Accept/Decline actions, title and favicon alerts, and a soft chime where the browser permits.
- **Installable PWA** — offline app shell, Web Share Target where supported, self-hosted fonts/icons/badges and a strict Content Security Policy.
- **English and Hindi** UI with a dark/light cobalt design.

## How it works

```
 Browser A                    Batchit signaling                     Browser B
┌──────────┐   WebSocket /api/web-signal   ┌──────────────────┐   WebSocket   ┌──────────┐
│  React   │◄──────────────────────────────►│ presence, rooms, │◄─────────────►│  React   │
│  client  │  presence · room state ·      │ approvals, chat, │               │  client  │
│          │  chat · reactions · files     │ file/voice relay │               │          │
└────┬─────┘                                └──────────────────┘               └─────┬────┘
     │                                                                               │
     │◄═══════════ WebRTC voice (SRTP) or file DataChannel (DTLS) when direct ══════►│
     │◄─────────── WebSocket relay fallback for files and G.711 µ-law voice ────────►│
```

### Voice

1. Joining a room or answering a private call requests microphone access immediately. You can mute or unmute at any time; if permission is denied, the room stays muted and shows a notice.
2. Peers establish a WebRTC audio connection (STUN, plus TURN when configured). The member with the smaller id initiates the offer; offers, answers and ICE candidates are relayed through `discussion-voice` messages, validated by the server and forwarded only to members of the same room.
3. If a peer connection does not reach `connected` within 4.5 s, fails, or stays disconnected for 2.5 s, each side switches that peer to relayed audio:
   - Microphone samples are resampled to a fixed 16 kHz stream, encoded with **G.711 µ-law** in 100 ms blocks of 1600 samples (about 64 kbps), and sent as binary WebSocket frames: `36-byte target id + type byte 2 + magic "AV\x01\x00" + µ-law payload`.
   - The server validates the target, room membership and relay eligibility, and forwards the frame — in memory on a single server, or across Vercel function instances via Redis pub/sub.
   - The receiver decodes the µ-law payload into 16 kHz Web Audio buffers (resampled to the device rate by the browser) and schedules it through a per-peer jitter queue (80 ms lead, resynchronising if drift exceeds 0.7 s). The participant card shows **Relayed audio**.
4. Incoming relayed audio is authoritative: if one side receives relay frames, it answers over the relay too, even if its local WebRTC state still says connected. This fixes one-way failures where only one participant's network blocks the direct path.
5. When a direct WebRTC path connects, relay sending stops and audio returns to peer-to-peer.

Relayed voice is held in memory only and is never recorded. It is protected in transit by HTTPS/WSS, but — unlike direct WebRTC audio — it is forwarded by the server. For the lowest latency and server bandwidth on large deployments, configure TURN (see [Configuration](#configuration)).

### Files, pairing and rooms

1. **Instant request** — selecting files sends a transfer request with metadata over WebSocket before WebRTC negotiation starts. The receiver sees the incoming dialog immediately; nothing is sent until they accept.
2. **Transfer** — after acceptance, ordered 64 KiB chunks stream over a DTLS-encrypted RTCDataChannel with a 1 MiB receiver credit window, incremental SHA-256 verification and a declared-size cap (up to 64 files / 8 GiB per request; 64 MiB for in-memory browser downloads; use *Choose save folder* with the File System Access API to stream larger batches to disk).
3. **Fallback** — if WebRTC cannot connect within 4 s and the relay route is eligible, bytes go through the signaling relay (local in-memory, or internet relay when `AIRWEB_INTERNET_RELAY=1`).
4. **Pairing** — QR/invite links and codes are single-use and expire after 5 minutes. Saved pairings use 256-bit keys derived/stored between the two devices and reconnect automatically.
5. **Scale** — multiple signaling instances coordinate through Redis (`REDIS_URL`): peer snapshots, pub/sub routing and atomic request scripts. The design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Tech stack

- **Frontend:** React 19, Vite, plain CSS with design tokens, `lucide-react` icons, Web Audio, WebRTC, Service Worker + Notifications API
- **Server:** Node.js 22 ESM HTTP + WebSocket (`ws`), optional Upstash/Redis via `ioredis`
- **Serverless:** Vercel Functions WebSockets (`api/web-signal.mjs`) with [Fluid compute](https://vercel.com/docs/fluid-compute)
- **Tests:** Playwright (real Chrome) and a Redis cluster integration script

## Quick start

Requires **Node.js 22 or newer**.

```bash
git clone https://github.com/Gokul369Raj/airthrow.git
cd airthrow
npm install

# production build + local server
npm run build
npm start
# open http://localhost:5180

# development (Vite HMR + signaling on the same port)
npm run dev

# browser tests (Playwright, uses installed Google Chrome)
npm test

# multi-instance signaling test (needs REDIS_URL in .env.local or environment)
npm run test:cluster
```

For LAN testing, open `http://<your-lan-ip>:5180` on a phone connected to the same Wi-Fi. Local-network discovery works automatically for private `/24` clients served directly from a LAN address.

> Running tests: `npm test` starts two local servers — port `5181` (normal) and `5182` (internet relay enabled) — and runs 26 Playwright scenarios. The relayed-voice test forces WebRTC to fail (`iceTransportPolicy: "relay"` with no TURN) and verifies Web Audio playback in both browsers over the WebSocket relay.

## Configuration

Copy `.env.example` to `.env` for local use, or set these on your deployment (e.g. Vercel project environment variables).

| Variable | Default | Purpose |
| --- | --- | --- |
| `AIRWEB_PORT` | `5180` | Local HTTP + WebSocket port. |
| `AIRWEB_HOST` | `0.0.0.0` | Bind address (`127.0.0.1` behind a reverse proxy). |
| `AIRWEB_ORIGINS` | unset (same-origin) | Comma-separated exact allowed origins for WebSocket upgrades and internet relay. |
| `AIRWEB_TRUST_PROXY` | unset | Trusted proxy hops (0–2) for `X-Forwarded-For` / `X-Forwarded-Proto`. Set `1` on Vercel. |
| `AIRWEB_NEARBY` | `1` local / `0` hosted | Enables direct private-LAN discovery. |
| `AIRWEB_INTERNET_RELAY` | unset | Enables cross-network relay of files and relayed voice through the signaling server for eligible HTTPS-origin peers. |
| `AIRWEB_STUN_URLS` | Cloudflare + Google STUN | Comma-separated STUN URLs. |
| `AIRWEB_TURN_URLS` | unset | Comma-separated TURN/TURNS URLs (recommended for lowest-latency direct media). |
| `AIRWEB_TURN_SECRET` | unset | coturn shared secret for time-limited HMAC TURN credentials. |
| `AIRWEB_TURN_USERNAME`, `AIRWEB_TURN_CREDENTIAL` | unset | Static TURN credentials when not using a shared secret. |
| `AIRWEB_REQUEST_TTL_MS` | `60000` | Transfer request expiry (500–300000 ms). |
| `AIRWEB_MAX_SOCKETS` | `256` | Per-instance WebSocket cap (range 48–5000). |
| `REDIS_URL` | unset | Redis URL (e.g. Upstash `rediss://…`) for multi-instance signaling. |
| `AIRWEB_REDIS_PREFIX` | `airweb:` | Key/channel prefix (useful for shared Redis databases). |
| `VITE_SIGNAL_PATH` | `/api/web-signal` | Client WebSocket path override. |

## Deploy to Vercel

1. Import this repository in Vercel. `vercel.json` sets the Vite build (`npm run build` → `dist`), Fluid compute for the WebSocket Function `api/web-signal.mjs`, and security/cache headers.
2. Add an Upstash Redis database and set `REDIS_URL` in Production, Preview and Development. Without it, signaling falls back to single-instance memory and clients on different instances cannot see each other.
3. Production environment variables:
   ```sh
   AIRWEB_TRUST_PROXY=1
   AIRWEB_INTERNET_RELAY=1
   AIRWEB_NEARBY=0
   AIRWEB_STUN_URLS=stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302
   ```
   Add `AIRWEB_TURN_URLS` + `AIRWEB_TURN_SECRET` if you have a TURN service.
4. Deploy and verify:
   - `GET /api/web-signal` returns `ok`;
   - a WebSocket connection to `wss://<domain>/api/web-signal` receives `welcome` with `internetAvailable: true` and your STUN/TURN servers;
   - the CSP and `Permissions-Policy` headers are present on `/`.

Vercel Hobby Fluid WebSockets are capped at roughly 300 seconds; the client reconnects automatically, re-identifies and resumes relayed voice/file sessions.

## Testing

- `npm test` — 26 Playwright scenarios in installed Chrome: instant request protocol, browser transfer flows, drag-and-drop, QR scanner, offline shell and security headers, LAN discovery and relay, saved pairings, room chat/reactions/files, 4 km nearby discovery, private calls, WebRTC voice, and relayed voice fallback from a forced WebRTC failure.
- `npm run test:cluster` — 23 assertions against two independent signaling instances sharing a real Redis: cross-instance presence, invites, pairing, signaling relay, room discovery, and moderation/join consistency. Requires `REDIS_URL` (or `.env.local`).
- `node tests/load.mjs 1000` — loopback WebSocket load harness (signaling/chat only; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)).
- Cross-network voice was also verified against the live production deployment with two browsers, including forced-relay and asymmetric cases (one peer connected directly, the other forced to relay).

## Security & privacy

- Strict CSP and hardening headers on every response (`default-src 'self'`, no inline scripts/styles, `frame-ancestors 'none'`, `object-src 'none'`, `nosniff`, `no-referrer`, COOP/CORP, HSTS on HTTPS).
- WebSocket upgrades require a matching or allowlisted `Origin`; messages, names, file metadata, SDP/ICE payloads and relay targets are validated and size-limited; rate limits cover sockets, connections, pairing, requests and chat.
- No accounts, no analytics, no third-party scripts or CDNs. Fonts, icons and badge artwork are self-hosted.
- No server-side file storage and no voice recording. Relay state is short-lived and held in memory/Redis.
- Relayed transfers and relayed voice are forwarded by the server and are only as private as the connection to it — always serve over HTTPS in production. Prefer WebRTC/TURN for end-to-end encrypted media where possible.

Detailed threat model and protocol reference: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Limits

- Voice rooms support up to six participants; temporary file rooms up to 16 devices; up to 32 saved pairings per browser.
- Up to 64 files or 8 GiB per transfer request; browser in-memory downloads are capped at 64 MiB (use a save folder for larger files on supported browsers).
- Relayed voice uses ~64 kbps per direction per peer and adds a server round trip of latency; the relay is a fallback for networks where direct WebRTC cannot connect. TURN is recommended for heavy or latency-sensitive use.
- Pairing codes are single-use and expire after 5 minutes; unanswered transfer requests expire after 60 seconds by default.
- The in-app QR scanner requires `BarcodeDetector` support and camera permission; elsewhere use the code or link.

## Project structure

```
api/web-signal.mjs       Vercel Function entry (WebSocket upgrade)
signaling.mjs            Single-process HTTP static server + signaling + relay
signaling-cluster.mjs    Redis-backed multi-instance signaling + relay
discussions.mjs          Voice rooms, nearby calls, moderation, chat, reactions
server.mjs               Local production static file server (dist/)
src/main.jsx             React app, WebSocket wiring, discovery & transfers
src/voice.js             useRoomVoice: WebRTC mesh, auto-mic, relayed-audio codec
src/VoiceStage.jsx       Voice room / call UI, participants, chat, reactions
src/transfer.js          WebRTC data channels + relay framing + verification
src/style.css            Design tokens and responsive UI
public/                  Icons, badges, service worker, SEO files
tests/                   Playwright specs + cluster + load harness
docs/                    Architecture & security reference, screenshots
```

## Credits & license

Built by [Gokul Raj](https://github.com/Gokul369Raj). Source code is released under the [MIT License](LICENSE). Third-party libraries, fonts and artwork remain under their own licenses — see [NOTICE.md](NOTICE.md). Batchit was previously named AirThrow Web.

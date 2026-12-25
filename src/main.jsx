import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Send,
  Link2,
  Clipboard,
  QrCode,
  Wifi,
  X,
  Download,
  Ellipsis,
  Pencil,
  Waves,
  CircleCheck,
  Maximize2,
  Bell,
  BellOff,
  MessagesSquare,
  ScanLine,
  Check,
} from "lucide-react";
import QRCode from "qrcode";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import { Transfers } from "./transfer.js";
import { DiscussionsPanel } from "./DiscussionsPanel.jsx";
import { useRoomVoice } from "./voice.js";
import { useMessageViewport } from "./messageViewport.js";
import jsQR from "jsqr";
import { createStorage, memoryLimit, supportsDirectory } from "./storage.js";
import { translate } from "./language.js";
import { BADGE_KINDS, badgeFor, badgeSrc, profileBadge, validBadge } from "./badges.js";

const loadVoiceStage = () => import("./VoiceStage.jsx");
const VoiceStage = React.lazy(() => loadVoiceStage().then(({ VoiceStage }) => ({ default: VoiceStage })));
const names = [
  "Blue Panda",
  "Silver Fox",
  "Amber Otter",
  "Mint Robin",
  "Violet Finch",
  "Indigo Lynx",
];
const kind =
  /iPad|Tablet/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    ? "tablet"
    : /Mobile|Android/i.test(navigator.userAgent)
      ? "phone"
      : "desktop";
const get = (key, fallback) => {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};
const cleanName = (value, fallback = "") => {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, 32).join("");
};
const size = (bytes) =>
  bytes >= 1024 ** 2
    ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
    : bytes >= 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`;
const active = (job) =>
  ["Connecting", "Awaiting approval", "Sending", "Receiving"].includes(
    job.status,
  );
const signalPath = import.meta.env.VITE_SIGNAL_PATH || "/api/web-signal";
const initialParams = new URLSearchParams(location.search);
const discussionLink = initialParams.get("discussion");
const discussionGuest = (() => {
  const previous = get("airweb-guest", "");
  if (/^[a-f0-9]{32}$/.test(previous)) return previous;
  const value = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  save("airweb-guest", value);
  return value;
})();
const discussionSession = (() => {
  const value = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  try {
    const stored = sessionStorage.getItem("airweb-discussion-session");
    if (/^[a-f0-9]{32}$/.test(stored || "")) return stored;
    sessionStorage.setItem("airweb-discussion-session", value);
  } catch {}
  return value;
})();
const emptyDiscussion = { room: null, rooms: [], members: [], pending: [], nearby: [], requested: null };
const initialRoom = (initialParams.get("room") || "").trim().toUpperCase();
const initialPairCode = (initialParams.get("pair") || "").trim().toUpperCase();
const initialCode = initialRoom || initialPairCode;
const initialRemember = initialParams.get("remember") !== "0";
const initialAutoPair =
  !initialRoom && /^[A-F0-9]{10}$/.test(initialPairCode) ? initialPairCode : "";
if (
  initialCode ||
  initialParams.has("share") ||
  initialParams.has("share-error") ||
  initialParams.has("remember")
)
  history.replaceState(null, "", location.pathname);

const pairHash = (key) =>
  bytesToHex(sha256(new TextEncoder().encode(key)));

function storedPairs() {
  try {
    const value = JSON.parse(get("airweb-pairs", "[]"));
    return Array.isArray(value)
      ? value
          .filter(
            (pair) =>
              typeof pair?.name === "string" &&
              /^[a-f0-9]{64}$/.test(pair.key),
          )
          .map((pair) => ({
            key: pair.key,
            name: cleanName(pair.name, "Paired device"),
            pairId: pairHash(pair.key),
          }))
          .slice(0, 32)
      : [];
  } catch {
    return [];
  }
}

function downloadFile(url, filename) {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
}

async function downloadZip(receipts) {
  const { zipSync } = await import("fflate");
  const files = Object.create(null);
  for (const [index, receipt] of receipts.entries()) {
    const filename = receipt.name.replace(/^\.+/, "_");
    files[`${index + 1}-${filename}`] = new Uint8Array(
      await receipt.file.arrayBuffer(),
    );
  }
  const url = URL.createObjectURL(
    new Blob([zipSync(files, { level: 0 })], { type: "application/zip" }),
  );
  downloadFile(url, "Batchit-files.zip");
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const faviconState = { link: null, original: null };
function setFaviconAlert(on) {
  try {
    if (!faviconState.link) {
      faviconState.link = document.querySelector('link[rel="icon"]');
      faviconState.original =
        faviconState.link?.getAttribute("href") || "/airthrow-192.png";
    }
    const link = faviconState.link;
    if (!link) return;
    if (!on) {
      link.setAttribute("href", faviconState.original);
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const drawBadge = () => {
      ctx.clearRect(0, 0, 64, 64);
      ctx.fillStyle = "#0071e3";
      ctx.beginPath();
      ctx.roundRect?.(4, 4, 56, 56, 16);
      if (ctx.roundRect) ctx.fill();
      else ctx.fillRect(4, 4, 56, 56);
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.moveTo(18, 33);
      ctx.lineTo(44, 19);
      ctx.lineTo(34, 33);
      ctx.lineTo(43, 46);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.arc(49, 15, 11, 0, Math.PI * 2);
      ctx.fillStyle = "#ff3b30";
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      link.setAttribute("href", canvas.toDataURL("image/png"));
    };
    const img = new Image();
    img.onload = () => {
      ctx.clearRect(0, 0, 64, 64);
      ctx.drawImage(img, 0, 0, 64, 64);
      ctx.beginPath();
      ctx.arc(49, 15, 11, 0, Math.PI * 2);
      ctx.fillStyle = "#ff3b30";
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      link.setAttribute("href", canvas.toDataURL("image/png"));
    };
    img.onerror = drawBadge;
    img.src = faviconState.original;
  } catch {}
}

function playChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const context = new Ctx();
    context.resume?.().catch(() => {});
    const start = context.currentTime;
    for (const [frequency, offset] of [
      [880, 0],
      [1318.5, 0.12],
    ]) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.07, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.36);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + 0.4);
    }
    setTimeout(() => context.close().catch(() => {}), 1000);
  } catch {}
}

function MediaPreview({ receipt }) {
  if (receipt.preview === "image")
    return <img className="preview-full" src={receipt.url} alt={receipt.name} />;
  if (receipt.preview === "video")
    return (
      <video
        className="preview-full"
        src={receipt.url}
        controls
        preload="metadata"
      />
    );
  return (
    <audio
      className="preview-full"
      src={receipt.url}
      controls
      preload="metadata"
    />
  );
}

function Dialog({ title, close, closeLabel = "Close dialog", children, variant }) {
  const dialog = useRef(null);
  useMessageViewport(dialog, variant === "message");
  useEffect(() => {
    const node = dialog.current,
      previous = document.activeElement;
    if (!node.open) node.showModal();
    return () => {
      if (node.open) node.close();
      const target =
        previous?.isConnected && previous.getClientRects?.().length
          ? previous
          : previous?.closest?.("details")?.querySelector("summary");
      target?.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label={title}
      data-variant={variant}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button
          type="button"
          className="icon"
          aria-label={closeLabel}
          onClick={close}
        >
          <X size={19} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

function App() {
  const [language, setLanguage] = useState(() => {
    const saved = get("airweb-language", "en");
    return ["en", "hi"].includes(saved) ? saved : "en";
  });
  const t = (text) => translate(language, text);
  useEffect(() => {
    document.documentElement.lang = language;
    save("airweb-language", language);
  }, [language]);
  const [name, setName] = useState(() =>
    cleanName(
      get("airweb-name", "") ||
        names[crypto.getRandomValues(new Uint8Array(1))[0] % names.length],
    ),
  );
  const [online, setOnline] = useState(false),
    [devices, setDevices] = useState([]),
    [room, setRoom] = useState(false);
  const [discoveryReady, setDiscoveryReady] = useState(() => navigator.onLine === false);
  const [groupCode, setGroupCode] = useState(null);
  const [roomQr, setRoomQr] = useState("");
  const [canRemember, setCanRemember] = useState(false);
  const [remembered, setRemembered] = useState(storedPairs);
  const [remember, setRemember] = useState(initialRemember);
  const [draft, setDraft] = useState("");
  const [discoveryView, setDiscoveryView] = useState("public");
  const [selfId, setSelfId] = useState("");
  const [discussion, setDiscussion] = useState(emptyDiscussion);
  const [discussionMessages, setDiscussionMessages] = useState([]);
  const [discussionNotice, setDiscussionNotice] = useState("");
  const [discussionInvite, setDiscussionInvite] = useState(null);
  const [dialing, setDialing] = useState("");
  const [acceptingCall, setAcceptingCall] = useState(false);
  const shownDiscussion = useRef(null);
  const leavingDiscussion = useRef(null);
  const [guestEmoji] = useState(() => get("airweb-emoji", "🙂"));
  const [locationOn, setLocationOn] = useState(false);
  const [locationBusy, setLocationBusy] = useState(false);
  const sharedLocation = useRef(null);
  const locationRequest = useRef(0);
  const [avatar, setAvatar] = useState(() => validBadge(get("airweb-avatar", "")));
  const [draftAvatar, setDraftAvatar] = useState(avatar);
  const approvedAvatar = useRef(avatar);
  approvedAvatar.current = avatar;
  const [notifications, setNotifications] = useState(
    () => get("airweb-notifications", "0") === "1",
  );
  const [recipient, setRecipient] = useState("");
  const [messagePreview, setMessagePreview] = useState("");
  const [zipping, setZipping] = useState(false);
  const [autoSave, setAutoSave] = useState(false);
  const [nearbyAvailable, setNearbyAvailable] = useState(false),
    [nearby, setNearby] = useState(false);
  const [lanUrl, setLanUrl] = useState(null);
  const [internetAvailable, setInternetAvailable] = useState(false);
  const [pastedFiles, setPastedFiles] = useState([]);
  const [panel, setPanel] = useState(
    discussionLink ? "discussion" :
    initialParams.has("room") ? "rooms" : initialCode ? "pair" : "",
  ),
    [inputCode, setInputCode] = useState(initialCode);
  const [invite, setInvite] = useState(null),
    [qr, setQr] = useState(""),
    [alias, setAlias] = useState("");
  const [jobs, setJobs] = useState([]),
    [incoming, setIncoming] = useState(null),
    [notice, setNotice] = useState("");
  const [preview, setPreview] = useState(null);
  const [saving, setSaving] = useState(false);
  const [dropTarget, setDropTarget] = useState(null);
  const [pageDrag, setPageDrag] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [now, setNow] = useState(Date.now());
  const autoSaveJobs = useRef(new Set());
  const ws = useRef(null),
    ice = useRef([]),
    nameRef = useRef(name),
    transfer = useRef(null),
    storage = useRef(null),
    offer = useRef(null);
  const chooser = useRef(null),
    target = useRef(null),
    devicesRef = useRef([]),
    rememberRef = useRef(remember),
    autoJoin = useRef(initialAutoPair);
  rememberRef.current = remember;
  const videoRef = useRef(null);
  const scanStream = useRef(null);
  const scanTimer = useRef(null);
  const dropRef = useRef(null);
  const landingDevicesRef = useRef([]);
  const menuRef = useRef(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const actionsRef = useRef({});
  nameRef.current = name;
  useEffect(() => {
    save("airweb-name", cleanName(name, "Device"));
  }, [name]);
  if (!storage.current) storage.current = createStorage();
  function send(message) {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(message));
      return true;
    }
    setNotice("Connection unavailable. Try again after reconnecting.");
    return false;
  }
  const voice = useRoomVoice({
    id: selfId, roomId: discussion.room?.id, members: discussion.members,
    iceServers: ice.current, send, report: setDiscussionNotice,
    relaySupported: internetAvailable,
    sendRelay: (target, payload) => {
      const socket = ws.current;
      if (!socket || socket.readyState !== WebSocket.OPEN || payload.length > 16000) return false;
      const frame = new Uint8Array(37 + payload.length);
      for (let i = 0; i < 36; i++) frame[i] = target.charCodeAt(i) & 0x7f;
      frame[36] = 2;
      frame.set(payload, 37);
      try { socket.send(frame); return true; } catch { return false; }
    },
  });
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  useEffect(() => {
    if (!online || !(["discussion", "call-invite", "dialing"].includes(panel) || discussion.room || locationOn)) return;
    const poll = () => send({ type: "discussion-sync", room: discussionLink });
    poll();
    const timer = setInterval(poll, 2600 + Math.round(Math.random() * 1000));
    return () => clearInterval(timer);
  }, [online, panel, discussion.room?.id, locationOn]);

  function requestNearby() {
    if (!navigator.geolocation) {
      setDiscussionNotice("Location discovery requires a secure browser with location access.");
      return;
    }
    setLocationBusy(true);
    const request = ++locationRequest.current;
    navigator.geolocation.getCurrentPosition((position) => {
      if (request !== locationRequest.current) return;
      const { latitude, longitude, accuracy } = position.coords;
      setLocationBusy(false);
      if (accuracy > 2000) {
        setDiscussionNotice("Your browser could not get a precise enough location. Move to an open area and try again.");
        return;
      }
      const location = {
        latitude: Math.round(latitude * 1000) / 1000,
        longitude: Math.round(longitude * 1000) / 1000,
        accuracy,
      };
      sharedLocation.current = { location, observedAt: Date.now() };
      if (ws.current?.readyState === WebSocket.OPEN)
        send({ type: "discussion-location", enabled: true, ...location });
      setLocationOn(true);
      setDiscussionNotice("");
    }, (error) => {
      if (request !== locationRequest.current) return;
      setLocationBusy(false);
      if (error.code === 1 || !sharedLocation.current ||
          Date.now() - sharedLocation.current.observedAt >= 600000) {
        sharedLocation.current = null;
        setLocationOn(false);
        if (ws.current?.readyState === WebSocket.OPEN)
          send({ type: "discussion-location", enabled: false });
      }
      setDiscussionNotice(error.code === 1
        ? "Allow location in your browser settings to find people nearby."
        : "We couldn’t get your location. Try again.");
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  }
  function toggleNearby() {
    if (locationOn) {
      locationRequest.current++;
      sharedLocation.current = null;
      setLocationOn(false);
      setLocationBusy(false);
      if (ws.current?.readyState === WebSocket.OPEN)
        send({ type: "discussion-location", enabled: false });
    } else requestNearby();
  }
  useEffect(() => {
    if (!locationOn || !online) return;
    const timer = setInterval(requestNearby, 4 * 60 * 1000);
    return () => clearInterval(timer);
  }, [locationOn, online]);

  if (!transfer.current)
    transfer.current = new Transfers(
      (targetId, data) => send({ type: "signal", target: targetId, data }),
      (job) => {
        setJobs((old) =>
          old.some((item) => item.id === job.id)
            ? old.map((item) => (item.id === job.id ? job : item))
            : [job, ...old],
        );
        if (!active(job)) {
          if (
            autoSaveJobs.current.delete(job.id) &&
            job.status === "Completed" &&
            job.receipts?.[0]?.url
          ) {
            if (job.receipts.length === 1) {
              const receipt = job.receipts[0];
              downloadFile(receipt.url, receipt.name);
            } else {
              downloadZip(job.receipts).catch(() =>
                setNotice(
                  "Could not download the ZIP automatically. Save files from Transfers.",
                ),
              );
            }
          }
          storage.current.finish(job.id);
          if (offer.current?.job.id === job.id) {
            offer.current = null;
            setIncoming(null);
          }
        }
      },
      (job, respond) => {
        if (offer.current) {
          respond(false);
          return;
        }
        setNotice("");
        setPreview(null);
        setAutoSave(false);
        setPanel((current) => current === "discussion" && shownDiscussion.current ? current : "");
        offer.current = { job, respond };
        setIncoming(offer.current);
      },
      () => ice.current,
      (file, id) => storage.current.open(file, id),
      (id) => {
        const route = devicesRef.current.find(
          (device) => device.id === id,
        )?.relay;
        const socket = ws.current;
        return route && socket?.readyState === WebSocket.OPEN
          ? { socket, route }
          : null;
      },
      (message) => send(message),
    );
  useEffect(() => {
    let stopped = false;
    let timer = null;
    let delay = 500;
    let socket = null;
    let openedAt = 0;
    let lastMessage = 0;
    let pingTimer = null;
    let watchdogTimer = null;

    function clearTimers() {
      if (timer) clearTimeout(timer);
      timer = null;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (watchdogTimer) clearInterval(watchdogTimer);
      watchdogTimer = null;
    }

    function resetPeerState() {
      setOnline(false);
      setDiscoveryReady(true);
      devicesRef.current = [];
      setDevices([]);
      setRoom(false);
      setGroupCode(null);
      setNearby(false);
      setInternetAvailable(false);
      setInvite(null);
      setDiscussion((current) => current.room ? current : { ...emptyDiscussion, nearby: current.nearby });
      transfer.current.reset();
    }

    function schedule(ms) {
      if (stopped || timer) return;
      const jittered = Math.max(
        200,
        Math.round(ms * (0.8 + Math.random() * 0.4)),
      );
      timer = setTimeout(() => {
        timer = null;
        connect();
      }, jittered);
    }

    function connect() {
      if (stopped) return;
      if (
        socket &&
        (socket.readyState === WebSocket.OPEN ||
          socket.readyState === WebSocket.CONNECTING)
      )
        return;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (watchdogTimer) clearInterval(watchdogTimer);
      watchdogTimer = null;
      const next = new WebSocket(
        new URL(signalPath, location.href).href.replace(/^http/, "ws"),
      );
      socket = next;
      ws.current = next;
      openedAt = Date.now();
      lastMessage = openedAt;
      next.binaryType = "arraybuffer";
      next.onmessage = async ({ data }) => {
        if (socket !== next) return;
        lastMessage = Date.now();
        if (data instanceof ArrayBuffer) {
          if (!voiceRef.current?.receiveRelay?.(data)) transfer.current.receiveRelay(data);
          return;
        }
        let m;
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (!m || typeof m !== "object") return;
        if (m.type === "welcome") {
          delay = 500;
          setOnline(true);
          setSelfId(m.id);
          ice.current = m.iceServers;
          setNearbyAvailable(m.nearbyAvailable);
          setLanUrl(m.lanUrl);
          setInternetAvailable(m.internetAvailable);
          setCanRemember(m.canRemember);
          next.send(
            JSON.stringify({
              type: "identify",
              name: cleanName(nameRef.current, "Device"),
              kind,
              savedPairs: storedPairs().map((pair) => pair.key),
              guest: discussionGuest,
              discussionSession,
              emoji: guestEmoji,
              avatar: approvedAvatar.current,
            }),
          );
          if (leavingDiscussion.current)
            next.send(JSON.stringify({ type: "discussion-leave" }));
          const savedLocation = sharedLocation.current;
          if (savedLocation && Date.now() - savedLocation.observedAt < 600000) {
            next.send(JSON.stringify({
              type: "discussion-location", enabled: true, ...savedLocation.location,
            }));
          } else if (savedLocation) {
            sharedLocation.current = null;
            requestNearby();
          }
          if (autoJoin.current) {
            const code = autoJoin.current;
            autoJoin.current = false;
            next.send(
              JSON.stringify({
                type: "join",
                code,
                remember: rememberRef.current,
              }),
            );
          }
        } else if (m.type === "pong") {
          return;
        } else if (m.type === "discussion-state") {
          if (m.room?.id && leavingDiscussion.current === m.room.id) return;
          if (!m.room && m.awaitingRoom && shownDiscussion.current === m.awaitingRoom) return;
          if (!m.room) leavingDiscussion.current = null;
          setDiscussion(m);
          if (m.room && (!m.room.direct || m.members.length > 1) && shownDiscussion.current !== m.room.id) {
            shownDiscussion.current = m.room.id;
            setDiscussionInvite(null);
            setAcceptingCall(false);
            setDialing("");
            setDiscussionNotice("");
            setPanel("discussion");
          } else if (!m.room && shownDiscussion.current) {
            shownDiscussion.current = null;
            setPanel((current) => current === "discussion" ? "" : current);
          }
        } else if (m.type === "discussion-invited") {
          setDiscussionInvite(m.room);
          setAcceptingCall(false);
          setPanel(m.room.direct ? "call-invite" : "discussion");
        } else if (m.type === "discussion-call-cancelled") {
          setDiscussionInvite((current) => current?.id === m.room ? null : current);
          setAcceptingCall(false);
          setPanel((current) => current === "call-invite" ? "" : current);
        } else if (m.type === "discussion-feedback") {
          setDiscussionNotice(m.message);
          setNotice(m.message);
          if (m.message === "Call declined." || m.message === "Call ended.") {
            setDialing("");
            setPanel((current) => current === "dialing" ? "" : current);
          }
        } else if (m.type === "discussion-voice") {
          voiceRef.current.receive(m);
        } else if (m.type === "discussion-voice-retry") {
          voiceRef.current.restart(m.from);
        } else if (m.type === "discussion-message") {
          setDiscussionMessages((previous) => [...previous.slice(-149), { ...m, arrived: Date.now() }]);
        } else if (m.type === "presence") {
          setDiscoveryReady(true);
          devicesRef.current = m.devices;
          setDevices(m.devices);
          setRoom(m.room);
          setGroupCode(m.roomCode);
          setNearby(m.nearby);
          if (Array.isArray(m.nearbyProfiles))
            setDiscussion((current) => ({ ...current, nearby: m.nearbyProfiles }));
          transfer.current.disconnectMissing(
            m.devices.map((device) => device.id),
          );
          const stored = storedPairs();
          let renamed = false;
          const synced = stored.map((pair) => {
            const seen = m.devices.find(
              (device) =>
                device.pairId === pair.pairId && device.name !== pair.name,
            );
            if (!seen) return pair;
            renamed = true;
            return { ...pair, name: seen.name };
          });
          if (renamed) {
            save(
              "airweb-pairs",
              JSON.stringify(
                synced.map(({ key, name }) => ({ key, name })),
              ),
            );
            setRemembered(synced);
          }
          if (m.room) {
            setInvite(null);
            if (!m.roomCode)
              setPanel((current) => (current === "pair" ? "" : current));
            setNotice("");
          }
        } else if (m.type === "remembered") {
          const nextPairs = [
            ...storedPairs().filter((pair) => pair.key !== m.key),
            {
              key: m.key,
              name: cleanName(m.name, "Paired device"),
              pairId: pairHash(m.key),
            },
          ];
          save("airweb-pairs", JSON.stringify(nextPairs));
          setRemembered(nextPairs);
        } else if (m.type === "paired") {
          if (m.ack) send({ type: "pair-ready" });
          setInvite(null);
          setPanel("");
        } else if (m.type === "invite") {
          setInvite(m);
        } else if (m.type === "error") {
          setNotice(m.message);
        } else if (m.type === "relay-error") {
          transfer.current.relayError(m.from);
        } else if (
          ["request", "request-result", "request-error", "request-closed"].includes(
            m.type,
          )
        ) {
          transfer.current.handleControl(m);
        } else if (m.type === "signal") {
          try {
            await transfer.current.receiveSignal(m.from, m.data);
          } catch {
            setNotice("A peer connection could not be negotiated.");
          }
        }
      };
      next.onclose = () => {
        if (socket !== next) return;
        socket = null;
        if (ws.current === next) ws.current = null;
        clearTimers();
        if (stopped) return;
        resetPeerState();
        schedule(delay);
        delay = Math.min(delay * 2, 8000);
      };
      next.onerror = () => {
        try {
          next.close();
        } catch {}
      };
      pingTimer = setInterval(() => {
        if (next.readyState === WebSocket.OPEN) {
          try {
            next.send(JSON.stringify({ type: "ping" }));
          } catch {}
        }
      }, 20000);
      watchdogTimer = setInterval(() => {
        if (
          next.readyState === WebSocket.CONNECTING &&
          Date.now() - openedAt > 15000
        ) {
          try {
            next.close();
          } catch {}
        } else if (
          next.readyState === WebSocket.OPEN &&
          Date.now() - lastMessage > 55000
        ) {
          try {
            next.close();
          } catch {}
        }
      }, 5000);
    }

    function wake() {
      if (stopped || navigator.onLine === false) return;
      if (socket?.readyState === WebSocket.OPEN) {
        if (Date.now() - lastMessage > 45000) {
          delay = 500;
          try {
            socket.close();
          } catch {}
        } else {
          try {
            socket.send(JSON.stringify({ type: "ping" }));
          } catch {}
        }
        return;
      }
      if (socket?.readyState === WebSocket.CONNECTING) {
        delay = 500;
        try {
          socket.close();
        } catch {}
        return;
      }
      delay = 500;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      connect();
    }

    function handleOffline() {
      resetPeerState();
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        delay = 500;
        try {
          socket.close();
        } catch {}
      }
    }

    function handleVisibility() {
      if (document.visibilityState === "visible") wake();
    }

    window.addEventListener("online", wake);
    window.addEventListener("offline", handleOffline);
    document.addEventListener("visibilitychange", handleVisibility);
    connect();
    return () => {
      stopped = true;
      clearTimers();
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", handleOffline);
      document.removeEventListener("visibilitychange", handleVisibility);
      if (socket) {
        try {
          socket.close();
        } catch {}
      }
      if (ws.current === socket) ws.current = null;
      transfer.current.reset();
    };
  }, []);
  useEffect(() => {
    function syncPairings(event) {
      if (event.key !== "airweb-pairs" && event.key !== null) return;
      const next = storedPairs();
      setRemembered(next);
      if (ws.current?.readyState === WebSocket.OPEN)
        ws.current.send(
          JSON.stringify({
            type: "saved-pairs",
            keys: next.map((pair) => pair.key),
          }),
        );
    }
    window.addEventListener("storage", syncPairings);
    return () => window.removeEventListener("storage", syncPairings);
  }, []);
  const inviteLink = invite
    ? new URL(
        `/?pair=${invite.code}&remember=${invite.remember === false ? "0" : "1"}`,
        lanUrl || location.origin,
      ).href
    : "";
  useEffect(() => {
    if (!window.isSecureContext || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/share-worker.js", { scope: "/", updateViaCache: "none" })
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    function onMessage(event) {
      const data = event.data;
      if (!data || data.type !== "airthrow-notification") return;
      const current = offer.current;
      if (!current) return;
      if (data.job && current.job.id !== data.job) return;
      if (data.action === "decline") actionsRef.current.decline?.();
      else if (data.action === "accept") actionsRef.current.accept?.("memory");
    }
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);
  const incomingId = incoming?.job?.id || null;
  useEffect(() => {
    if (!incomingId) {
      document.title = "Batchit — Voice rooms and file sharing";
      setFaviconAlert(false);
      navigator.clearAppBadge?.().catch(() => {});
      navigator.serviceWorker?.ready
        ?.then((registration) => registration.getNotifications?.({ tag: "airthrow-incoming" }))
        .then((list) => list?.forEach((item) => item.close()))
        .catch(() => {});
      return;
    }
    const job = incoming.job;
    const who =
      job.senderName ||
      devicesRef.current.find((device) => device.id === job.peer)?.name ||
      "A nearby device";
    const summary =
      job.files.length === 1 ? job.files[0].name : `${job.files.length} files`;
    document.title = `${who} wants to send ${summary}`;
    setFaviconAlert(true);
    navigator.setAppBadge?.(1).catch(() => {});
    const preferencesOn = get("airweb-notifications", "0") === "1";
    if (preferencesOn) playChime();
    if (
      document.hidden &&
      preferencesOn &&
      typeof Notification === "function" &&
      Notification.permission === "granted" &&
      navigator.serviceWorker?.ready
    ) {
      navigator.serviceWorker.ready
        .then((registration) => {
          if (!registration.showNotification) return;
          return registration.showNotification("Incoming Batchit transfer", {
            body: `${who} wants to send ${summary} (${size(job.size)}). Tap to accept or decline.`,
            icon: "/airthrow-192.png",
            badge: "/airthrow-192.png",
            tag: "airthrow-incoming",
            renotify: true,
            data: { job: job.id, from: job.peer },
            actions: [
              { action: "accept", title: "Accept" },
              { action: "decline", title: "Decline" },
            ],
          });
        })
        .catch(() => {});
    }
  }, [incomingId]);
  useEffect(() => {
    if (!incoming?.job?.expiresAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [incoming?.job?.expiresAt]);
  useEffect(() => {
    function paste(event) {
      if (
        document.querySelector("dialog[open]") ||
        event.target.closest?.("input, textarea, [contenteditable]")
      )
        return;
      const files = Array.from(event.clipboardData?.files || []);
      const text = event.clipboardData?.getData?.("text/plain");
      if (files.length) {
        event.preventDefault();
        setPastedFiles(files);
      } else if (text?.trim() && devicesRef.current.length) {
        event.preventDefault();
        setDraft(text.slice(0, 16000));
        setRecipient(devicesRef.current[0].id);
        setPanel("text");
      }
    }
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, []);
  useEffect(() => {
    let depth = 0;
    const hasFiles = (event) =>
      Array.from(event.dataTransfer?.types || []).includes("Files");
    function onEnter(event) {
      if (!hasFiles(event) || document.querySelector("dialog[open]")) return;
      depth++;
      if (landingDevicesRef.current.length) setPageDrag(true);
    }
    function onOver(event) {
      if (
        !hasFiles(event) ||
        !landingDevicesRef.current.length ||
        document.querySelector("dialog[open]")
      )
        return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setPageDrag(true);
    }
    function onLeave(event) {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth || event.relatedTarget === null) {
        depth = 0;
        setPageDrag(false);
      }
    }
    function onDrop(event) {
      depth = 0;
      setPageDrag(false);
      if (
        !hasFiles(event) ||
        !landingDevicesRef.current.length ||
        document.querySelector("dialog[open]")
      )
        return;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) return;
      event.preventDefault();
      dropRef.current?.(files);
    }
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);
  useEffect(() => {
    if (!invite) {
      setQr("");
      return;
    }
    let current = true;
    QRCode.toDataURL(inviteLink, { width: 208, margin: 2 })
      .then((url) => {
        if (current) setQr(url);
      })
      .catch(() => {});
    const timer = setTimeout(
      () => setInvite(null),
      Math.max(0, invite.expiry - Date.now()),
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [invite, inviteLink]);

  const roomLink = groupCode
    ? new URL(`/?room=${groupCode}`, lanUrl || location.origin).href
    : "";
  useEffect(() => {
    let current = true;
    setRoomQr("");
    if (roomLink)
      QRCode.toDataURL(roomLink, { width: 208, margin: 2 })
        .then((url) => {
          if (current) setRoomQr(url);
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [roomLink]);
  useEffect(() => {
    let current = true;
    setMessagePreview("");
    if (preview?.preview === "text")
      preview.file
        .slice(0, 64 * 1024)
        .text()
        .then((text) => {
          if (current) setMessagePreview(text);
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [preview]);
  const transferring = jobs.some((job) =>
    ["Sending", "Receiving"].includes(job.status),
  );
  useEffect(() => {
    if (!transferring) return;
    function warn(event) {
      event.preventDefault();
      event.returnValue = "";
    }
    let lock;
    let requesting = false;
    let stopped = false;
    async function keepAwake() {
      if (
        document.hidden ||
        requesting ||
        (lock && !lock.released) ||
        !navigator.wakeLock
      )
        return;
      requesting = true;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (stopped) await next.release();
        else lock = next;
      } catch {
        // Some browsers refuse wake locks without changing transfer behavior.
      } finally {
        requesting = false;
      }
    }
    window.addEventListener("beforeunload", warn);
    document.addEventListener("visibilitychange", keepAwake);
    keepAwake();
    return () => {
      stopped = true;
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("visibilitychange", keepAwake);
      lock?.release().catch(() => {});
    };
  }, [transferring]);

  function stopScan() {
    if (scanTimer.current) {
      clearTimeout(scanTimer.current);
      scanTimer.current = null;
    }
    scanStream.current?.getTracks().forEach((track) => track.stop());
    scanStream.current = null;
    setScanning(false);
  }
  useEffect(() => {
    if (panel !== "pair") stopScan();
  }, [panel]);
  useEffect(
    () => () => {
      if (scanTimer.current) clearTimeout(scanTimer.current);
      scanStream.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );
  useEffect(() => {
    if (!scanning || !videoRef.current || !scanStream.current) return;
    const video = videoRef.current;
    video.srcObject = scanStream.current;
    video.play().catch(() => {});
    let cancelled = false;
    let detector;
    try {
      if ("BarcodeDetector" in window)
        detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch {}
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    async function tick() {
      if (cancelled) return;
      try {
        if (video.readyState >= 2) {
          let value;
          if (detector) {
            try {
              const codes = await detector.detect(video);
              value = codes[0]?.rawValue;
            } catch {
              detector = null;
            }
          }
          if (!detector && context && video.videoWidth) {
            const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const frame = context.getImageData(0, 0, canvas.width, canvas.height);
            value = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" })?.data;
          }
          if (value && handleScanned(value)) return;
        }
      } catch {}
      if (!cancelled) scanTimer.current = setTimeout(tick, 250);
    }
    tick();
    return () => {
      cancelled = true;
      if (scanTimer.current) clearTimeout(scanTimer.current);
    };
  }, [scanning]);
  async function startScan() {
    setNotice("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      scanStream.current = stream;
      setScanning(true);
    } catch {
      setNotice("Camera access is unavailable.");
    }
  }
  function handleScanned(raw) {
    const value = String(raw || "").trim();
    if (!value) return false;
    let roomCode = null;
    let pairCode = null;
    let scannedRemember = null;
    try {
      const url = new URL(value);
      roomCode = url.searchParams.get("room");
      pairCode = url.searchParams.get("pair");
      if (url.searchParams.has("remember"))
        scannedRemember = url.searchParams.get("remember") !== "0";
    } catch {
      if (/^ROOM-[A-F0-9]{8}$/i.test(value)) roomCode = value;
      else if (/^[A-F0-9]{10}$/i.test(value)) pairCode = value;
    }
    const roomValue = roomCode?.trim().toUpperCase();
    const pairValue = pairCode?.trim().toUpperCase();
    if (roomValue && /^ROOM-[A-F0-9]{8}$/.test(roomValue)) {
      stopScan();
      send({ type: "join-room", code: roomValue });
      return true;
    }
    if (pairValue && /^[A-F0-9]{10}$/.test(pairValue)) {
      stopScan();
      setInputCode(pairValue);
      send({
        type: "join",
        code: pairValue,
        remember: scannedRemember ?? rememberRef.current,
      });
      return true;
    }
    setNotice("That QR code is not an Batchit invite.");
    return false;
  }

  async function saveZip(job) {
    setZipping(true);
    try {
      await downloadZip(job.receipts);
    } catch {
      setNotice("Could not create the ZIP. You can save each file individually.");
    } finally {
      setZipping(false);
    }
  }
  async function shareFile(receipt) {
    try {
      await navigator.share({ files: [receipt.file] });
    } catch (error) {
      if (error.name !== "AbortError")
        setNotice("This file could not be shared. Use Save to download it.");
    }
  }
  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(messagePreview);
      setNotice("Text copied.");
    } catch {
      const field = document.getElementById("message-preview");
      field?.focus();
      field?.select();
      setNotice("Copy the selected text.");
    }
  }

  async function copyInvite(link = inviteLink, fieldId = "invite-link") {
    try {
      await navigator.clipboard.writeText(link);
      setNotice("Invite link copied.");
    } catch {
      const field = document.getElementById(fieldId);
      field?.focus();
      field?.select();
      setNotice("Copy the selected link to share it.");
    }
  }

  async function shareInvite() {
    try {
      await navigator.share({ title: "Connect to Batchit", url: inviteLink });
    } catch (error) {
      if (error.name !== "AbortError") await copyInvite();
    }
  }

  function choose(device, event) {
    if (event && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const button = event.currentTarget;
      const rect = button.getBoundingClientRect();
      const wave = button.querySelector(".tap-wave");
      if (wave) {
        wave.style.left = `${event.detail ? event.clientX - rect.left : rect.width / 2}px`;
        wave.style.top = `${event.detail ? event.clientY - rect.top : rect.height / 2}px`;
        wave.getAnimations?.().forEach((animation) => animation.cancel());
        wave.animate?.(
          [
            { transform: "translate(-50%, -50%) scale(.2)", opacity: 0.75 },
            { transform: "translate(-50%, -50%) scale(7)", opacity: 0 },
          ],
          { duration: 700, easing: "cubic-bezier(.16, 1, .3, 1)" },
        );
      }
    }
    if (pastedFiles.length) {
      filesTo(device.id, pastedFiles);
      setPastedFiles([]);
      return;
    }
    target.current = device.id;
    chooser.current.click();
  }
  function filesTo(id, files) {
    if (!files.length) return;
    if (!devicesRef.current.some((device) => device.id === id)) {
      setNotice("This device has disconnected.");
      return;
    }
    setNotice("");
    transfer.current
      .send(id, Array.from(files))
      .catch((error) => setNotice(error.message));
  }
  dropRef.current = (files) => {
    const available = landingDevicesRef.current;
    if (available.length === 1) {
      filesTo(available[0].id, files);
      return;
    }
    setPastedFiles(files);
  };
  async function accept(mode) {
    const entry = offer.current;
    if (!entry) return;
    setSaving(true);
    setNotice("");
    try {
      await storage.current.accept(entry.job, mode);
      if (offer.current !== entry) {
        storage.current.finish(entry.job.id);
        return;
      }
      if (autoSave && mode === "memory")
        autoSaveJobs.current.add(entry.job.id);
      setAutoSave(false);
      offer.current = null;
      entry.respond(true);
      setIncoming(null);
    } catch (error) {
      setNotice(
        error.name === "AbortError"
          ? "Folder selection cancelled."
          : error.message,
      );
    } finally {
      setSaving(false);
    }
  }
  function decline() {
    const entry = offer.current;
    if (!entry) return;
    setAutoSave(false);
    offer.current = null;
    setIncoming(null);
    entry.respond(false);
  }
  actionsRef.current = { accept, decline };
  const nameFor = (id) =>
    devices.find((device) => device.id === id)?.name || "Peer device";
  const supported =
    typeof RTCPeerConnection === "function" ||
    nearbyAvailable ||
    internetAvailable;
  const canScan =
    window.isSecureContext &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  function callNearby(person) {
    setDiscussionNotice("");
    if (send({ type: "discussion-call", target: person.id })) {
      if (!discussion.room) {
        setDialing(person.name);
        setPanel("dialing");
      } else setPanel("discussion");
    }
  }
  function leaveVoice() {
    leavingDiscussion.current = discussion.room?.id ?? null;
    send({ type: "discussion-leave" });
    shownDiscussion.current = null;
    setDiscussion((old) => ({ ...old, room: null, members: [], pending: [] }));
    setDialing("");
    setNotice("");
    setPanel("");
  }
  useEffect(() => {
    if (!dialing) return;
    const timeout = setTimeout(() => {
      leaveVoice();
      setNotice("No answer. Try calling again.");
    }, 45000);
    return () => clearTimeout(timeout);
  }, [dialing]);
  useEffect(() => {
    if (online || !discussion.room) return;
    const timer = setTimeout(() => {
      shownDiscussion.current = null;
      setDiscussion((old) => ({ ...old, room: null, members: [], pending: [] }));
      setPanel("");
      setNotice("The call ended because Batchit could not reconnect.");
    }, 18000);
    return () => clearTimeout(timer);
  }, [online, discussion.room?.id]);
  useEffect(() => {
    if (["discussion", "dialing", "call-invite"].includes(panel)) loadVoiceStage().catch(() => {});
  }, [panel]);
  const openStage = !!discussion.room && panel === "discussion";
  const discussionMode = discussionLink || discussionInvite ? "public" : discoveryView;
  const avatarResults = discussionMode === "nearby" && locationOn &&
    discussion.nearby.some((person) => person.id !== selfId);
  const nearbyIds = new Set(discussion.nearby.map((person) => person.id));
  const landingDevices = room ? devices : devices.filter((device) => device.remembered || !nearbyIds.has(device.id));
  landingDevicesRef.current = landingDevices;
  const activeByPeer = new Map(
    jobs.filter(active).map((job) => [job.peer, job]),
  );
  const remaining =
    incoming?.job?.expiresAt != null
      ? Math.max(0, Math.ceil((incoming.job.expiresAt - now) / 1000))
      : null;
  const incomingSender = incoming
    ? incoming.job.senderName || nameFor(incoming.job.peer)
    : "";
  const offlinePairs = remembered.filter(
    (pair) =>
      !devices.some(
        (device) => device.pairId && device.pairId === pair.pairId,
      ),
  );
  const offlineTiles = offlinePairs.map((pair) => (
    <div key={pair.key} className="peer offline" data-offline="true">
      <button
        type="button"
        className="peer-main"
        disabled
        aria-label={`${pair.name} — ${online ? t("Offline") : t("Waiting for connection")}`}
        title={pair.name}
      >
        <span className="peer-avatar">
          <span className="peer-icon">
            <img
              className="peer-badge"
              src={badgeFor(pair.name)}
              alt=""
              draggable="false"
            />
          </span>
          <span className="peer-paired" aria-hidden="true">
            <Check size={12} strokeWidth={3.2} />
          </span>
        </span>
        <span className="peer-name">{pair.name}</span>
        <span className="peer-status">
          {online ? t("Offline") : t("Waiting for connection")}
        </span>
      </button>
    </div>
  ));
  return (
    <div className="app" data-online={online ? "true" : "false"}>
      <a className="skip-link" href="#main">
        {t("Skip to content")}
      </a>
      <header className="top">
        <div className="brand">
          <img
            className="mark"
            src="/batchit-icon.svg"
            alt=""
            width="32"
            height="32"
            draggable="false"
            aria-hidden="true"
          />
          <span className="brand-name">Batchit</span>
        </div>
        <div className="tools">
          <details
            className="sharing-options"
            ref={menuRef}
            onToggle={(event) => setMenuOpen(event.currentTarget.open)}
          >
            <summary
              className="icon"
              aria-label={t("More options")}
              title={t("More options")}
            >
              <Ellipsis size={21} aria-hidden="true" />
            </summary>
            <div
              className="options-menu"
              onClick={(event) => {
                if (!event.target.closest("button")) return;
                if (menuRef.current) {
                  menuRef.current.open = false;
                  menuRef.current.querySelector("summary")?.focus();
                }
                setMenuOpen(false);
              }}
            >
              <button
                type="button"
                className="primary"
                disabled={!online || !supported}
                onClick={() => {
                  setPanel("pair");
                  setNotice("");
                }}
              >
                <QrCode size={18} aria-hidden="true" />{" "}
                {t("Connect with QR / Code")}
              </button>
              {(room || nearby) && (
                <button
                  type="button"
                  onClick={() =>
                    send({ type: discussion.room ? "discussion-leave" : groupCode ? "leave-room" : "leave" })
                  }
                >
                  Leave{" "}
                  {groupCode
                    ? "temporary room"
                    : discussion.room
                      ? "voice room"
                      : room
                      ? "private connection"
                      : "nearby mode"}
                </button>
              )}
              {nearbyAvailable && !room && !nearby && (
                <button
                  type="button"
                  onClick={() => send({ type: "nearby", enabled: true })}
                >
                  <Wifi size={17} aria-hidden="true" /> Find nearby
                </button>
              )}
              <label className="menu-language">
                <span>{language === "hi" ? "भाषा" : "Language"}</span>
                <select
                  value={language}
                  onChange={(event) => setLanguage(event.target.value)}
                >
                  <option value="en">English</option>
                  <option value="hi">हिन्दी</option>
                </select>
              </label>
              {window.isSecureContext && typeof Notification === "function" && (
                <button
                  type="button"
                  onClick={async () => {
                    const enabled =
                      !notifications &&
                      (await Notification.requestPermission().catch(
                        () => "denied",
                      )) === "granted";
                    save("airweb-notifications", enabled ? "1" : "0");
                    setNotifications(enabled);
                    if (!notifications && !enabled)
                      setNotice("Notifications are disabled in this browser.");
                  }}
                >
                  {notifications ? (
                    <BellOff size={17} aria-hidden="true" />
                  ) : (
                    <Bell size={17} aria-hidden="true" />
                  )}{" "}
                  {notifications
                    ? t("Turn off notifications")
                    : t("Turn on notifications")}
                </button>
              )}
              {devices.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setRecipient(devices[0].id);
                    setPanel("text");
                  }}
                >
                  {t("Send text")}
                </button>
              )}
              {remembered.length > 0 && (
                <button type="button" onClick={() => setPanel("remembered")}>
                  {t("Saved pairings")}
                </button>
              )}
              {devices.map((device) => (
                <button
                  type="button"
                  key={device.id}
                  onClick={() =>
                    send({ type: "block", target: device.id })
                  }
                >
                  Hide {device.name}
                </button>
              ))}
            </div>
          </details>
        </div>
      </header>
      {menuOpen && (
        <div
          className="menu-scrim"
          aria-hidden="true"
          onClick={() => {
            if (menuRef.current) menuRef.current.open = false;
            setMenuOpen(false);
          }}
        />
      )}
      <main
        id="main"
        className="field-layout"
        data-transfers={jobs.length > 0}
      >
        <section className="batchit-hero" aria-labelledby="batchit-title">
          <div className="batchit-hero-copy">
            <h1 id="batchit-title">Batchit<span aria-hidden="true">.</span></h1>
            <p>Talk to people nearby or join a voice room. No account needed.</p>
            <div className="batchit-actions">
              <button type="button" disabled={!online} onClick={() => {
                setDiscoveryView("nearby"); setPanel("discussion");
                if (!locationOn && !locationBusy) requestNearby();
              }}>Find Nearby Users</button>
              <button type="button" disabled={!online} onClick={() => {
                setDiscoveryView("public"); setPanel("discussion");
              }}>Find Public Rooms</button>

            </div>
          </div>
          <div className="batchit-art" aria-hidden="true">
            <img src="/badges/a0.webp" alt="" width="188" height="188" fetchPriority="high" />
            <img src="/badges/b1.webp" alt="" width="130" height="130" decoding="async" />
            <img src="/badges/a5.webp" alt="" width="102" height="102" decoding="async" />
          </div>
        </section>
        <section className="devices" aria-labelledby="devices-title">
          <h2 id="devices-title" className="sr-only">
            {groupCode
              ? t("Temporary room")
              : room
                ? t("Private connection")
                : t("Nearby devices")}
          </h2>
          {groupCode && (
            <button
              type="button"
              className="room-chip"
              onClick={() => setPanel("rooms")}
            >
              {t("Room")} {groupCode.slice(5)}
            </button>
          )}
          {discussion.room && <div className="actions">
            <button type="button" className="primary pill" disabled={!online} onClick={() => setPanel("discussion")}>
              <MessagesSquare size={19} aria-hidden="true" />
              {discussion.room ? `${discussion.room.direct ? "Voice call" : discussion.room.title} · Mic ${voice.muted ? "off" : "on"}${discussion.pending.length ? ` · ${discussion.pending.length} waiting` : ""}` : "Voice rooms & nearby people"}
            </button>
          </div>}
          {discussionInvite && <button onClick={() => setPanel(discussionInvite.direct ? "call-invite" : "discussion")}>
            {discussionInvite.direct ? `Call from ${discussionInvite.admin.name}` : `Room invitation: ${discussionInvite.title}`}
          </button>}
          <span className="device-count sr-only" role="status">
            {discoveryReady ? `${landingDevices.length} ${t("available")}` : ""}
          </span>
          {!discoveryReady ? (
            <div className="empty discovery-empty" role="status">
              <p className="hero-copy">{t("Finding devices…")}</p>
            </div>
          ) : !supported ? (
            <div className="empty discovery-empty">
              <h2>{t("This browser cannot share files peer to peer.")}</h2>
              <p className="hero-copy">
                This browser does not support WebRTC file sharing.
              </p>
            </div>
          ) : landingDevices.length === 0 ? (
            (pastedFiles.length > 0 || offlinePairs.length > 0) && <div className="empty discovery-empty">
              {pastedFiles.length > 0 && <p className="hero-copy">
                {pastedFiles.length} shared {pastedFiles.length === 1 ? "file is" : "files are"} ready to send when a device connects.
              </p>}
              {supported && offlinePairs.length > 0 && (
                <div className="saved-offline" aria-label={t("Saved devices")}>
                  <p className="saved-offline-title">{t("Saved devices")}</p>
                  <p className="saved-offline-copy">
                    {online
                      ? t(
                          "They reconnect automatically when they open Batchit.",
                        )
                      : t("Your devices will appear once the connection is back.")}
                  </p>
                  <div className="grid offline-grid">{offlineTiles}</div>
                </div>
              )}
            </div>
          ) : (
            <>
              <p className="send-hint">
                {pastedFiles.length
                  ? t("Choose who receives the pasted files")
                  : t("Choose a device to send files")}
              </p>
              {pastedFiles.length > 0 && (
                <div className="clipboard-banner">
                  <Clipboard size={16} aria-hidden="true" />
                  <span role="status">
                    {pastedFiles.length} pasted{" "}
                    {pastedFiles.length === 1 ? "file" : "files"}
                  </span>
                  <button type="button" onClick={() => setPastedFiles([])}>
                    {t("Clear")}
                  </button>
                </div>
              )}
              <div className="grid">
                {landingDevices.map((device) => {
                  const job = activeByPeer.get(device.id);
                  const done =
                    job?.direction === "Sent"
                      ? job.confirmed ?? 0
                      : job?.done ?? 0;
                  const percent = job?.size
                    ? Math.min(100, Math.floor((done / job.size) * 100))
                    : 0;
                  const moving =
                    job?.status === "Sending" || job?.status === "Receiving";
                  return (
                    <div
                      key={device.id}
                      className="peer"
                      data-dragging={dropTarget === device.id}
                      data-paired={device.remembered ? "true" : undefined}
                      onDragOver={(event) => {
                        if (!event.dataTransfer.types.includes("Files")) return;
                        event.preventDefault();
                        event.stopPropagation();
                        event.dataTransfer.dropEffect = "copy";
                        setDropTarget(device.id);
                      }}
                      onDragLeave={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget))
                          setDropTarget(null);
                      }}
                      onDrop={(event) => {
                        event.stopPropagation();
                        if (!event.dataTransfer.files.length) return;
                        event.preventDefault();
                        setDropTarget(null);
                        filesTo(device.id, event.dataTransfer.files);
                      }}
                    >
                      <button
                        type="button"
                        className="peer-main"
                        aria-label={`${device.name}${device.remembered ? ` — ${t("Paired device")}` : ""}${job ? ` — ${t(job.status)}${moving ? ` · ${percent}%` : ""}` : ""} — ${pastedFiles.length ? t("Send pasted files") : t("Choose files")}`}
                        title={device.name}
                        onClick={(event) => choose(device, event)}
                      >
                        <span className="tap-wave" aria-hidden="true" />
                        <span className="peer-avatar">
                          <span
                            className="peer-icon"
                            data-progress={moving}
                            style={
                              moving
                                ? { "--peer-progress": `${percent}%` }
                                : undefined
                            }
                          >
                            <img
                              className="peer-badge"
                              src={profileBadge(device)}
                              alt=""
                              draggable="false"
                            />
                          </span>
                          {device.remembered && (
                            <span className="peer-paired" aria-hidden="true">
                              <Check size={12} strokeWidth={3.2} />
                            </span>
                          )}
                        </span>
                        <span className="peer-name">{device.name}</span>
                      </button>
                      {dropTarget === device.id && (
                        <span className="drop-label">{t("Drop to send")}</span>
                      )}
                    </div>
                  );
                })}
                {offlineTiles}
              </div>
            </>
          )}
          {notice && !panel && !incoming && (
            <p className="notice" role="status">
              {notice}
            </p>
          )}
          <input
            ref={chooser}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              filesTo(target.current, event.target.files);
              event.target.value = "";
            }}
          />
        </section>
        {jobs.length > 0 && (
          <section className="activity" aria-labelledby="transfers-title">
            <div className="heading">
              <h2 id="transfers-title">{t("Transfers")}</h2>
            </div>
            {jobs.map((job) => {
              const done =
                job.status === "Sending" ? job.confirmed ?? 0 : job.done;
              const rate = job.started
                ? done / Math.max(1, (Date.now() - job.started) / 1000)
                : 0;
              return (
                <article
                  key={job.id}
                  className="job"
                  data-state={
                    job.status === "Completed"
                      ? "complete"
                      : active(job)
                        ? "active"
                        : "ended"
                  }
                >
                  <div className="job-title">
                    {job.status === "Completed" ? (
                      <CircleCheck size={18} aria-hidden="true" />
                    ) : (
                      <Waves size={18} aria-hidden="true" />
                    )}
                    <strong>{job.name}</strong>
                  </div>
                  <small role="status">
                    {job.direction === "Sent" ? "To" : "From"}{" "}
                    {nameFor(job.peer)} ·{" "}
                    {job.status === "Completed" &&
                    job.receipts?.some((r) => r.url)
                      ? t("Ready to download")
                      : t(job.status)}{" "}
                    {job.route && " · " + job.route}
                  </small>
                  {active(job) && (
                    <>
                      <progress
                        aria-label={t("Transfer progress")}
                        value={done}
                        max={job.size || 1}
                      />
                      <small>
                        {job.size > 0 &&
                          `${Math.floor((done / job.size) * 100)}% · `}
                        {size(done)} / {size(job.size)}
                        {rate > 0 &&
                          ` · ${size(rate)}/s · ~${Math.ceil((job.size - done) / rate)}s left`}
                      </small>
                      <button
                        type="button"
                        onClick={() => transfer.current.cancel(job.id)}
                      >
                        {t("Cancel")}
                      </button>
                    </>
                  )}
                  {job.status !== "Completed" &&
                    !active(job) &&
                    job.direction === "Sent" &&
                    transfer.current.canRetry(job.id) &&
                    devices.some((device) => device.id === job.peer) && (
                      <button
                        type="button"
                        onClick={() =>
                          transfer.current
                            .retry(job.id)
                            .catch((error) => setNotice(error.message))
                        }
                      >
                        {t("Retry")}
                      </button>
                    )}
                  {job.receipts?.map((receipt, i) =>
                    receipt.url ? (
                      <div className="receipt" key={i}>
                        {receipt.preview && (
                          <button
                            type="button"
                            className="preview-tile"
                            onClick={() => setPreview(receipt)}
                            aria-label={`${t("Preview")} ${receipt.name}`}
                          >
                            {receipt.preview === "image" ? (
                              <img
                                src={receipt.url}
                                alt=""
                                loading="lazy"
                                decoding="async"
                              />
                            ) : (
                              <strong className="preview-label">
                                Preview {receipt.preview}
                              </strong>
                            )}
                            <span>
                              <Maximize2 size={15} aria-hidden="true" />
                            </span>
                          </button>
                        )}
                        <a
                          className="download"
                          href={receipt.url}
                          download={receipt.name}
                        >
                          <Download size={16} aria-hidden="true" /> {t("Save")}{" "}
                          {receipt.name}
                        </a>
                        {navigator.canShare?.({ files: [receipt.file] }) && (
                          <button
                            type="button"
                            onClick={() => shareFile(receipt)}
                          >
                            Share {receipt.name}
                          </button>
                        )}
                      </div>
                    ) : (
                      <p key={i}>
                        Saved {receipt.name} in {receipt.folder}
                      </p>
                    ),
                  )}
                  {job.receipts?.length > 1 &&
                    job.receipts.every((receipt) => receipt.file) && (
                      <button
                        type="button"
                        disabled={zipping}
                        onClick={() => saveZip(job)}
                      >
                        {zipping ? t("Preparing ZIP…") : t("Download ZIP")}
                      </button>
                    )}
                  {!active(job) && (
                    <button
                      type="button"
                      aria-label={`Clear ${job.name}`}
                      onClick={() => {
                        job.receipts?.forEach((receipt) => receipt.release?.());
                        setJobs((old) =>
                          old.filter((item) => item.id !== job.id),
                        );
                      }}
                    >
                      {t("Clear")}
                    </button>
                  )}
                </article>
              );
            })}
          </section>
        )}
        <footer className="presence">
          <button
            type="button"
            className="identity"
            aria-label={t("Rename device")}
            onClick={() => {
              setAlias(name);
              setDraftAvatar(avatar);
              setPanel("rename");
            }}
          >
            <img
              className="identity-badge"
              src={profileBadge({ name, avatar })}
              alt=""
              draggable="false"
              aria-hidden="true"
            />
            <span className="identity-label">{t("This device")}</span>
            <strong>{name}</strong>
            <span>Edit profile</span><Pencil size={13} aria-hidden="true" />
          </button>
        </footer>
      </main>
      {pageDrag && landingDevices.length > 0 && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-panel">
            <span className="drop-icon">
              <Download size={26} aria-hidden="true" />
            </span>
            <strong>
              {landingDevices.length === 1
                ? `${t("Drop to send to")} ${landingDevices[0].name}`
                : t("Drop files to send")}
            </strong>
            <small>
              {landingDevices.length === 1
                ? t("Release to send")
                : t("Release to choose a device")}
            </small>
          </div>
        </div>
      )}
      {preview && !incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title={preview.name}
          close={() => setPreview(null)}
        >
          {preview.preview === "text" ? (
            <>
              <textarea
                id="message-preview"
                aria-label={t("Received text")}
                readOnly
                value={messagePreview}
              />
              <button type="button" className="primary" onClick={copyMessage}>
                {t("Copy text")}
              </button>
              {notice && <p role="status">{notice}</p>}
            </>
          ) : (
            <MediaPreview receipt={preview} />
          )}
          <a className="download" href={preview.url} download={preview.name}>
            <Download size={16} aria-hidden="true" /> {t("Save")}{" "}
            {preview.name}
          </a>
        </Dialog>
      )}
      {panel === "pair" && !incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title={t("Connect a device")}
          close={() => {
            stopScan();
            autoJoin.current = false;
            setPanel("");
            setNotice("");
          }}
        >
          <p>
            {internetAvailable
              ? t("Send a private invite to someone on any network.")
              : t("Open Batchit on the other device. Internet sharing requires a hosted HTTPS link.")}
          </p>
          {canRemember && (
            <>
              <label className="check-option">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(event) => setRemember(event.target.checked)}
                />
                {t("Remember this pairing on both devices")}
              </label>
              <p className="field-note">
                {t(
                  "Remembered devices reconnect automatically on any Wi-Fi, even after both apps restart.",
                )}
              </p>
            </>
          )}
          <button
            type="button"
            className="primary pill wide"
            disabled={!online}
            onClick={() => {
              setNotice("");
              send({ type: "create", remember });
            }}
          >
            {t("Create QR / Code")}
          </button>
          {canScan && !invite && (
            <div className="scanner-wrap">
              {scanning ? (
                <div className="scanner">
                  <video
                    ref={videoRef}
                    muted
                    playsInline
                    aria-label={t("QR camera preview")}
                  />
                  <button type="button" onClick={stopScan}>
                    {t("Stop scanning")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="secondary pill wide"
                  onClick={startScan}
                >
                  <ScanLine size={17} aria-hidden="true" />{" "}
                  {t("Scan QR code")}
                </button>
              )}
            </div>
          )}
          {invite && (
            <div className="invite">
              {qr && (
                <div className="qr-shell">
                  <img
                    alt="Scan to connect to this private session"
                    src={qr}
                  />
                </div>
              )}
              <strong>{invite.code}</strong>
              <small>{t("Single use · valid for 5 minutes")}</small>
              <label htmlFor="invite-link">{t("Invite link")}</label>
              <input
                id="invite-link"
                value={inviteLink}
                readOnly
                onFocus={(event) => event.target.select()}
              />
              <div className="actions">
                <button type="button" onClick={() => copyInvite()}>
                  <Link2 size={15} aria-hidden="true" /> {t("Copy link")}
                </button>
                {typeof navigator.share === "function" && (
                  <button type="button" onClick={shareInvite}>
                    <Send size={15} aria-hidden="true" /> {t("Share")}
                  </button>
                )}
              </div>
            </div>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setNotice("");
              send({ type: "join", code: inputCode, remember });
            }}
          >
            <label htmlFor="pair-code">{t("Pairing code")}</label>
            <div className="field">
              <input
                id="pair-code"
                maxLength={10}
                autoComplete="off"
                value={inputCode}
                onChange={(e) => setInputCode(e.target.value.toUpperCase())}
              />
              <button disabled={!online || inputCode.trim().length !== 10}>
                {t("Connect")}
              </button>
            </div>
          </form>
          {notice && (
            <p role="status" className="notice">
              {notice}
            </p>
          )}
        </Dialog>
      )}
      {panel === "rooms" && !incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title={t("Temporary rooms")}
          close={() => setPanel("")}
        >
          <p>
            {t(
              "Anyone with the room code can join while someone is still connected.",
            )}
          </p>
          {groupCode ? (
            <div className="invite">
              {roomQr && (
                <div className="qr-shell">
                  <img src={roomQr} alt="Scan to join this room" />
                </div>
              )}
              <strong>{groupCode}</strong>
              <label htmlFor="room-link">{t("Room link")}</label>
              <input
                id="room-link"
                value={roomLink}
                readOnly
                onFocus={(event) => event.target.select()}
              />
              <button
                type="button"
                onClick={() => copyInvite(roomLink, "room-link")}
              >
                {t("Copy room link")}
              </button>
              <button
                type="button"
                onClick={() => send({ type: "leave-room" })}
              >
                {t("Leave room")}
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                className="primary pill wide"
                disabled={!online}
                onClick={() => send({ type: "create-room" })}
              >
                {t("Create room")}
              </button>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  send({ type: "join-room", code: inputCode });
                }}
              >
                <label htmlFor="room-code">{t("Room code")}</label>
                <div className="field">
                  <input
                    id="room-code"
                    maxLength={13}
                    value={inputCode}
                    onChange={(event) =>
                      setInputCode(event.target.value.toUpperCase())
                    }
                  />
                  <button
                    disabled={
                      !online || !/^ROOM-[A-F0-9]{8}$/.test(inputCode.trim())
                    }
                  >
                    {t("Join room")}
                  </button>
                </div>
              </form>
            </>
          )}
          {notice && <p role="status">{notice}</p>}
        </Dialog>
      )}
      {panel === "dialing" && dialing && !incoming && (
        <Dialog variant="voice-setup" title={`Calling ${dialing}`} close={leaveVoice}>
          <p role="status">{discussionNotice || "Waiting for an answer…"}</p>
          <button type="button" onClick={leaveVoice}>Cancel call</button>
        </Dialog>
      )}
      {panel === "call-invite" && discussionInvite?.direct && !incoming && (
        <Dialog variant="voice-setup" title="Incoming voice call" close={() => {
          send({ type: "discussion-call-decline", room: discussionInvite.id });
          setDiscussionInvite(null);
          setPanel("");
        }}>
          <div className="voice-invite">
            <img width="66" height="66" src={profileBadge(discussionInvite.admin)} alt="" />
            <p><strong>{discussionInvite.admin.name}</strong> wants to talk to you.</p>
          </div>
          <div className="actions">
            <button type="button" className="primary" disabled={acceptingCall} onClick={() => {
              if (send({ type: "discussion-join", room: discussionInvite.id })) setAcceptingCall(true);
            }}>{acceptingCall ? "Connecting…" : "Accept call"}</button>
            <button type="button" onClick={() => {
              send({ type: "discussion-call-decline", room: discussionInvite.id });
              setDiscussionInvite(null);
              setPanel("");
            }}>Decline call</button>
          </div>
          {discussionNotice && <p role="status">{discussionNotice}</p>}
        </Dialog>
      )}
      {openStage && (
        <React.Suspense fallback={<div className="voice-loading" role="status">Opening voice…</div>}>
        <VoiceStage key={discussion.room.id} state={discussion} self={selfId} voice={voice}
          messages={discussionMessages} jobs={jobs} send={send} onLeave={leaveVoice} chooseFile={(person) => choose(person)}
          notice={online ? discussionNotice : "Reconnecting…"} online={online} />
        </React.Suspense>
      )}
      {panel === "discussion" && !discussion.room && !incoming && (
        <Dialog closeLabel={t("Close dialog")} title="Discussions" close={() => setPanel("")}
          variant={avatarResults ? "nearby-avatars" : undefined}>
          <DiscussionsPanel
            mode={discussionMode}
            state={discussion} self={selfId}
            notice={discussionNotice} online={online}
            locationOn={locationOn} locationBusy={locationBusy} toggleLocation={toggleNearby}
            send={send}
            openCreate={() => setDiscoveryView("create")}
            invited={discussionInvite} clearInvite={() => setDiscussionInvite(null)} callNearby={callNearby}
          />
        </Dialog>
      )}
      {panel === "remembered" && !incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title={t("Saved pairings")}
          close={() => setPanel("")}
        >
          {remembered.length ? (
            remembered.map((pair) => (
              <div className="saved-pair" key={pair.key}>
                <strong>{pair.name}</strong>
                <button
                  type="button"
                  onClick={() => {
                    const next = remembered.filter(
                      (item) => item.key !== pair.key,
                    );
                    save("airweb-pairs", JSON.stringify(next));
                    setRemembered(next);
                    send({ type: "forget", key: pair.key });
                  }}
                >
                  {t("Forget")} {pair.name}
                </button>
              </div>
            ))
          ) : (
            <p>{t("No saved pairings on this browser.")}</p>
          )}
        </Dialog>
      )}
      {panel === "text" && !incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title={t("Send text")}
          variant="message"
          close={() => setPanel("")}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (
                !draft.trim() ||
                !devices.some((device) => device.id === recipient)
              )
                return;
              filesTo(recipient, [
                new File([draft], "Message.txt", { type: "text/plain" }),
              ]);
              setDraft("");
              setPanel("");
            }}
          >
            <label htmlFor="text-recipient">{t("Send to")}</label>
            <select
              id="text-recipient"
              value={recipient}
              onChange={(event) => setRecipient(event.target.value)}
            >
              {!devices.some((device) => device.id === recipient) && (
                <option value="">{t("Select a device")}</option>
              )}
              {devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </select>
            <label htmlFor="text-message">{t("Message")}</label>
            <textarea
              id="text-message"
              value={draft}
              maxLength={16000}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  event.currentTarget.form.requestSubmit();
                }
              }}
            />
            <button
              className="primary pill wide"
              disabled={
                !draft.trim() ||
                !devices.some((device) => device.id === recipient)
              }
            >
              {t("Send text")}
            </button>
          </form>
        </Dialog>
      )}
      {panel === "rename" && !incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title="Edit profile"
          close={() => setPanel("")}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const next = cleanName(alias);
              if (next) {
                setName(next);
                save("airweb-name", next);
                if (online) send({ type: "rename", name: next, kind });
                setAvatar(draftAvatar);
                save("airweb-avatar", draftAvatar || "");
                if (online) send({ type: "discussion-profile", emoji: guestEmoji, avatar: draftAvatar });
                setPanel("");
              }
            }}
          >
            <div className="profile-preview">
              <img src={profileBadge({ name: alias, avatar: draftAvatar })} alt="" width="72" height="72" />
              <strong>{alias.trim() || name}</strong>
            </div>
            <fieldset className="avatar-picker">
              <legend>Choose an avatar</legend>
              <div className="avatar-grid">
                {BADGE_KINDS.map((badge, index) => (
                  <label key={badge}>
                    <input type="radio" name="profile-avatar" value={badge} checked={draftAvatar === badge}
                      onChange={() => setDraftAvatar(badge)} aria-label={`Avatar ${index + 1}`} />
                    <img src={badgeSrc(badge)} width="56" height="56" alt="" />
                  </label>
                ))}
              </div>
            </fieldset>
            <label htmlFor="device-name">{t("Device name")}</label>
            <div className="field">
              <input
                id="device-name"
                maxLength={32}
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
              />
              <button>{t("Save")}</button>
            </div>
          </form>
        </Dialog>
      )}
      {incoming && (
        <Dialog
          closeLabel={t("Close dialog")}
          title={t("Incoming transfer")}
          close={decline}
          variant="incoming"
        >
          <div className="incoming-hero">
            <span className="incoming-icon" aria-hidden="true">
              <img
                src={badgeFor(incomingSender)}
                alt=""
                draggable="false"
              />
            </span>
            <div>
              <p className="incoming-lead">
                <strong>{incomingSender}</strong> wants to send{" "}
                {incoming.job.files.length}{" "}
                {incoming.job.files.length === 1 ? "file" : "files"} ·{" "}
                {size(incoming.job.size)}
              </p>
              {remaining !== null && (
                <span className="incoming-countdown" role="timer">
                  {t("Expires in")} {remaining}s
                </span>
              )}
            </div>
          </div>
          <ul className="file-list">
            {incoming.job.files.map((file, index) => (
              <li key={index}>
                <span>{file.name}</span>
                <small>{size(file.size)}</small>
              </li>
            ))}
          </ul>
          <p>
            {supportsDirectory()
              ? t("Accept to download from Transfers, or save directly to a folder.")
              : t("After accepting, save the files from Transfers.")}
          </p>
          {incoming.job.size <= memoryLimit && (
            <label className="check-option">
              <input
                type="checkbox"
                checked={autoSave}
                onChange={(event) => setAutoSave(event.target.checked)}
              />
              {incoming.job.files.length > 1
                ? t("Download ZIP automatically after transfer")
                : t("Download automatically after transfer")}
            </label>
          )}
          <div className="actions incoming-actions">
            <button type="button" onClick={decline}>
              {t("Decline")}
            </button>
            <button
              type="button"
              className="primary pill"
              disabled={saving || incoming.job.size > memoryLimit}
              onClick={() => accept("memory")}
            >
              {t("Accept")}
            </button>
            {supportsDirectory() && (
              <button
                type="button"
                disabled={saving}
                onClick={() => accept("directory")}
              >
                {t("Choose save folder")}
              </button>
            )}
          </div>
          {incoming.job.size > memoryLimit && (
            <p>
              Browser downloads are limited to 64 MiB.{" "}
              {supportsDirectory()
                ? "Choose a folder for this transfer."
                : "Ask the sender to send a smaller batch."}
            </p>
          )}
          {notice && (
            <p className="notice" role="status">
              {notice}
            </p>
          )}
        </Dialog>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")).render(<App />);

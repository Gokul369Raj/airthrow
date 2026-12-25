import { validBadge } from "./src/badges.js";
import { randomUUID, createHash } from "node:crypto";

export const roomLimit = 6;
const maxPending = 20;
const locationTtl = 10 * 60 * 1000;
const clean = (value, max) => typeof value === "string"
  ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max)
  : "";
export const profileEmojis = ["🙂", "😀", "😎", "🤔", "🌟", "🚀", "🐱", "👋", "🎧", "💬", "🔥", "💙"];
const reactions = new Set(["👍", "👎", "❤️", "😂", "😮", "👏", "🔥", "🎉"]);
export const validEmoji = (value) => profileEmojis.includes(value) ? value : "🙂";
export function guestIdentity(token, fallback) {
  return typeof token === "string" && /^[a-f0-9]{32}$/.test(token)
    ? createHash("sha256").update(token).digest("hex")
    : fallback;
}
export function shareLocation(data) {
  const { latitude, longitude, accuracy } = data;
  if (![latitude, longitude, accuracy].every(Number.isFinite) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || accuracy < 0 || accuracy > 2000)
    return null;
  return {
    latitude: Math.round(latitude * 1000) / 1000,
    longitude: Math.round(longitude * 1000) / 1000,
    until: Date.now() + locationTtl,
  };
}
export function nearbyPeople(a, b, now = Date.now()) {
  if (a.origin !== b.origin || !a.geo || !b.geo ||
      a.geo.until <= now || b.geo.until <= now) return false;
  const rad = Math.PI / 180;
  const lat = (b.geo.latitude - a.geo.latitude) * rad;
  const lng = (b.geo.longitude - a.geo.longitude) * rad;
  const haversine = Math.sin(lat / 2) ** 2 +
    Math.cos(a.geo.latitude * rad) * Math.cos(b.geo.latitude * rad) * Math.sin(lng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, haversine))) <= 4;
}

const publicPeer = (peer) => ({ id: peer.id, name: peer.name, emoji: validEmoji(peer.emoji), avatar: validBadge(peer.avatar) });
export function nearbyProfiles(peer, candidates) {
  const now = Date.now();
  if (!peer.geo || peer.geo.until <= now) return [];
  const nearby = [];
  for (const other of candidates) {
    if (other.id === peer.id || !nearbyPeople(peer, other, now) ||
        peer.blocked.has(other.id) || other.blocked.has(peer.id)) continue;
    nearby.push(publicPeer(other));
    if (nearby.length === 60) break;
  }
  return nearby;
}

const roomKey = (id) => "discussion:" + id;
const memberOf = (peer, room) => peer?.room === roomKey(room?.id);

export function createDiscussions({ peers, find, send, dispatch, changed, validSignal, eligible, sessions, refresh }) {
  const managed = new Map();
  const recent = new Map();
  // In a multi-instance deployment a peer can act before this instance has
  // heard about it over Redis pub/sub. Reload the shared peer directory once
  // before giving up on an unknown peer or room.
  async function findFresh(id) {
    let found = id ? find(id) : null;
    if (!found && id && refresh) {
      try { await refresh(); } catch {}
      found = find(id);
    }
    return found;
  }
  async function roomFresh(id) {
    let owner = id ? byId(id) : null;
    if (!owner && id && refresh) {
      try { await refresh(); } catch {}
      owner = byId(id);
    }
    return owner;
  }
  const byId = (id) => [...peers()].filter((peer) => peer.discussion?.id === id)
    .sort((a, b) => b.discussion.updated - a.discussion.updated)[0];
  const sessionTtl = 900;
  function sessionKey(peer) {
    return peer.discussionSession && peer.origin + "|" + peer.discussionSession;
  }
  async function persist(peer) {
    const key = sessionKey(peer);
    if (!key || !peer.room?.startsWith("discussion:")) return;
    const owner = peer.discussion && managed.get(peer.discussion.id);
    const value = {
      room: peer.room,
      discussion: owner ? peer.discussion : null,
      blocked: owner ? [...owner.banned] : [],
      pending: owner ? [...owner.pending.keys()] : [],
      until: Date.now() + sessionTtl * 1000,
    };
    peer.discussionSavedAt = Date.now();
    if (sessions) await sessions.save(key, value, sessionTtl);
    else {
      for (const [id, item] of recent) if (item.until <= Date.now()) recent.delete(id);
      if (recent.size < 1024 || recent.has(key)) recent.set(key, value);
    }
  }
  async function removeSession(peer) {
    const key = sessionKey(peer);
    if (!key) return;
    if (sessions) await sessions.remove(key);
    else recent.delete(key);
  }
  async function restore(peer) {
    const key = sessionKey(peer);
    if (!key || peer.room) return;
    const value = sessions ? await sessions.load(key) : recent.get(key);
    if (!value || value.until <= Date.now()) return;
    peer.room = value.room;
    if (value.discussion) {
      peer.discussion = { ...value.discussion, updated: Date.now() };
      managed.set(peer.discussion.id, {
        pending: new Map(value.pending.map((id) => [id, find(id)]).filter(([, person]) => person)),
        banned: new Set(value.blocked),
        invited: new Set(),
        approved: new Map([[peer.id, Date.now()]]),
      });
    }
    if (peer.ws?.readyState !== 1) return;
    await changed();
    snapshot(peer);
  }
  const roomSummary = (exposed, admin) => ({
    id: exposed.id, title: exposed.title, listed: exposed.listed, direct: exposed.direct === true, admin: publicPeer(admin),
  });
  const members = (room) => [...peers()].filter((peer) => memberOf(peer, room));

  function snapshot(peer, requestedId) {
    if (peer.room?.startsWith("discussion:") && Date.now() - (peer.discussionSavedAt || 0) > 180000)
      persist(peer).catch(() => {});
    const roomId = peer.room?.startsWith("discussion:") ? peer.room.slice(11) : null;
    const owner = roomId && byId(roomId);
    if (roomId && !owner) {
      if (!peer.discussionMissingSince) peer.discussionMissingSince = Date.now();
      if (Date.now() - peer.discussionMissingSince > 6000) {
        peer.room = null;
        removeSession(peer).catch(() => {});
        peer.discussionMissingSince = 0;
        changed();
      }
    } else {
      peer.discussionMissingSince = 0;
    }
    const own = peer.discussion && managed.get(peer.discussion.id);
    const rooms = [...peers()].filter((host) => host.origin === peer.origin && host.discussion?.listed)
      .slice(0, 60).map((host) => roomSummary(host.discussion, host));
    const requested = requestedId && byId(requestedId);
    send(peer.id, {
      type: "discussion-state",
      rooms,
      requested: requested?.origin === peer.origin && (!requested.discussion.direct || requested.discussion.directGuest === peer.guest || requested.id === peer.id) ? roomSummary(requested.discussion, requested) : null,
      room: owner ? roomSummary(owner.discussion, owner) : null,
      awaitingRoom: !owner && peer.room === roomKey(roomId) ? roomId : null,
      members: owner ? members(owner.discussion).map(publicPeer) : [],
      pending: own ? [...own.pending.values()].map(publicPeer) : [],
      nearby: nearbyProfiles(peer, peers()),
    });
  }

  function end(peer) {
    const owner = peer.discussion;
    if (owner) {
      const own = managed.get(owner.id);
      if (owner.direct)
        for (const id of own?.invited || []) send(id, { type: "discussion-call-cancelled", room: owner.id });
      managed.delete(owner.id);
      for (const member of members(owner))
        if (member.id !== peer.id) dispatch(member.id, { kind: "removed", from: peer.id, room: owner.id, reason: owner.direct ? "Call ended." : "Room closed." });
      peer.discussion = null;
    }
    if (peer.room?.startsWith("discussion:")) peer.room = null;
  }

  async function incoming(peer, action) {
    const from = await findFresh(action.from);
    if (!from || from.origin !== peer.origin) return;
    const own = managed.get(action.room);
    if (action.kind === "call-ended" && own && peer.discussion?.direct &&
        peer.discussion.directGuest === from.guest) {
      end(peer);
      await removeSession(peer);
      await changed();
      send(peer.id, { type: "discussion-feedback", message: action.declined ? "Call declined." : "Call ended." });
      snapshot(peer);
      return;
    }
    if (action.kind === "request") {
      if (!own || peer.discussion?.id !== action.room ||
          (peer.discussion.direct && (peer.discussion.directGuest !== from.guest || !own.invited.has(from.id)))) return;
      if (own.banned.has(from.guest)) {
        send(from.id, { type: "discussion-feedback", message: "The room admin blocked this device." });
      } else if (own.invited.has(from.id) && !from.room && members(peer.discussion).length < (peer.discussion.direct ? 2 : roomLimit) &&
          own.approved.size < (peer.discussion.direct ? 2 : roomLimit)) {
        own.invited.delete(from.id);
        own.approved.set(from.id, Date.now());
        await dispatch(from.id, { kind: "approved", from: peer.id, room: action.room });
        await persist(peer);
        snapshot(peer);
      } else if (own.pending.size < maxPending && !memberOf(from, peer.discussion)) {
        own.pending.set(from.id, from);
        await persist(peer);
        snapshot(peer);
      }
    } else if (action.kind === "approved" && from.discussion?.id === action.room && !peer.room) {
      peer.room = roomKey(action.room);
      await persist(peer);
      await changed();
      snapshot(peer);
    } else if (action.kind === "removed" && from.discussion?.id === action.room && peer.room === roomKey(action.room)) {
      peer.room = null;
      await removeSession(peer);
      await changed();
      send(peer.id, { type: "discussion-feedback", message: action.reason });
      snapshot(peer);
    }
  }

  async function handle(peer, message) {
    if (message.type === "discussion-sync") {
      snapshot(peer, typeof message.room === "string" ? message.room : null);
      return;
    }
    if (message.type === "discussion-profile") {
      peer.emoji = validEmoji(message.emoji);
      if ("avatar" in message) peer.avatar = validBadge(message.avatar);
      await changed();
      snapshot(peer);
      return;
    }
    if (message.type === "discussion-location") {
      peer.geo = message.enabled === true ? shareLocation(message) : null;
      await changed();
      snapshot(peer);
      return;
    }
    if (message.type === "discussion-create" || message.type === "discussion-call") {
      const call = message.type === "discussion-call";
      const target = call ? await findFresh(message.target) : null;
      if (call && (!target || target.id === peer.id || !nearbyPeople(peer, target) ||
          peer.blocked.has(target.id) || target.blocked.has(peer.id))) {
        send(peer.id, { type: "discussion-feedback", message: "This person is no longer available nearby." });
        return;
      }
      if (call && target.room) {
        send(peer.id, { type: "discussion-feedback", message: "This person is already in a room. Try again when they leave." });
        return;
      }
      let room = peer.discussion;
      let own = room && managed.get(room.id);
      if (call && room?.direct) return;
      if (!call || !own) {
        if (peer.room || peer.discussion) {
          send(peer.id, { type: "discussion-feedback", message: "Leave your current room before starting another voice chat." });
          return;
        }
        const title = call ? "Private voice chat" : clean(message.title, 70);
        if (!title) return;
        room = { id: randomUUID(), title, listed: !call && message.listed !== false,
          direct: call, directGuest: call ? target.guest : null, updated: Date.now() };
        peer.discussion = room;
        peer.room = roomKey(room.id);
        own = { pending: new Map(), banned: new Set(), invited: new Set(), approved: new Map([[peer.id, Date.now()]]) };
        managed.set(room.id, own);
        await persist(peer);
        await changed();
      }
      if (call && !own.banned.has(target.guest) && own.invited.size < maxPending) {
        own.invited.add(target.id);
        send(target.id, { type: "discussion-invited", room: roomSummary(room, peer) });
        send(peer.id, { type: "discussion-feedback", message: `Voice invite sent to ${target.name}. Waiting for them to accept.` });
      }
      snapshot(peer);
      return;
    }
    if (message.type === "discussion-join") {
      const owner = await roomFresh(message.room);
      if (!owner || peer.room || owner.origin !== peer.origin ||
          (owner.discussion.direct && owner.discussion.directGuest !== peer.guest)) {
        send(peer.id, { type: "discussion-feedback", message: "This invitation is no longer available." });
        return;
      }
      if (!owner.discussion.direct)
        send(peer.id, { type: "discussion-feedback", message: "Join request sent. Waiting for the admin." });
      if (!await dispatch(owner.id, { kind: "request", from: peer.id, room: message.room }))
        send(peer.id, { type: "discussion-feedback", message: "This room is no longer available." });
      return;
    }
    if (message.type === "discussion-call-decline") {
      const owner = await roomFresh(message.room);
      if (owner?.discussion.direct && owner.discussion.directGuest === peer.guest)
        await dispatch(owner.id, { kind: "call-ended", from: peer.id, room: message.room, declined: true });
      return;
    }
    if (message.type === "discussion-leave") {
      const roomId = peer.room?.startsWith("discussion:") ? peer.room.slice(11) : null;
      const owner = roomId && byId(roomId);
      if (owner?.discussion.direct && owner.id !== peer.id)
        await dispatch(owner.id, { kind: "call-ended", from: peer.id, room: roomId });
      end(peer);
      await removeSession(peer);
      await changed();
      snapshot(peer);
      return;
    }
    if (message.type === "discussion-moderate") {
      const room = peer.discussion;
      const own = managed.get(room?.id);
      const target = find(message.target);
      if (!own || room.direct || !target || target.id === peer.id || target.origin !== peer.origin) return;
      if (message.action === "approve" && own.pending.has(target.id) && !target.room) {
        for (const [id, approvedAt] of own.approved) {
          const current = find(id);
          if (!current || (current.room !== roomKey(room.id) && Date.now() - approvedAt > 8000))
            own.approved.delete(id);
        }
        if (Math.max(own.approved.size, members(room).length) >= roomLimit) {
          send(peer.id, { type: "discussion-feedback", message: "This voice room is full." });
          return;
        }
        own.approved.set(target.id, Date.now());
        own.pending.delete(target.id);
        await dispatch(target.id, { kind: "approved", from: peer.id, room: room.id });
      } else if (["deny", "remove", "block"].includes(message.action)) {
        if (!own.pending.has(target.id) && !memberOf(target, room)) return;
        if (message.action === "block") {
          if (own.banned.size >= 128) {
            send(peer.id, { type: "discussion-feedback", message: "The block list is full." });
            return;
          }
          own.banned.add(target.guest);
        }
        own.pending.delete(target.id);
        own.invited.delete(target.id);
        own.approved.delete(target.id);
        if (memberOf(target, room))
          await dispatch(target.id, { kind: "removed", from: peer.id, room: room.id, reason: "The admin removed you from the room." });
        else send(target.id, { type: "discussion-feedback", message: "The admin declined your request." });
      }
      await persist(peer);
      snapshot(peer);
      return;
    }
    const target = message.target ? await findFresh(message.target) : null;
    const roomId = peer.room?.startsWith("discussion:") ? peer.room.slice(11) : null;
    const owner = roomId && byId(roomId);
    if (owner && !message.target &&
        ["discussion-text", "discussion-reaction"].includes(message.type)) {
      const text = message.type === "discussion-text" ? clean(message.text, 2000) : "";
      const reaction = message.type === "discussion-reaction" && reactions.has(message.emoji) ? message.emoji : "";
      if (!text && !reaction) return;
      const event = { type: "discussion-message", id: randomUUID(), room: roomId,
        sender: publicPeer(peer), to: null, text, reaction, at: Date.now() };
      send(peer.id, event);
      for (const member of members(owner.discussion))
        if (member.id !== peer.id && eligible(peer, member)) send(member.id, event);
      return;
    }
    if (message.type === "discussion-invite" && target && target.id !== peer.id &&
        peer.discussion && !peer.discussion.direct && !target.room && nearbyPeople(peer, target) && !peer.blocked.has(target.id) &&
        !target.blocked.has(peer.id)) {
      send(target.id, { type: "discussion-invited", room: roomSummary(peer.discussion, peer) });
      send(peer.id, { type: "discussion-feedback", message: "Room invite sent." });
      return;
    }
    const inDiscussion = peer.room?.startsWith("discussion:") && peer.room === target?.room;
    if (!target || target.id === peer.id || !eligible(peer, target) || !(inDiscussion || nearbyPeople(peer, target))) return;
    if (message.type === "discussion-voice" && inDiscussion && validSignal(message.data)) {
      send(target.id, { type: "discussion-voice", room: roomId, from: peer.id, data: message.data });
    } else if (message.type === "discussion-voice-retry" && inDiscussion) {
      send(target.id, { type: "discussion-voice-retry", from: peer.id });
    } else if (message.type === "discussion-text") {
      const body = clean(message.text, 2000);
      if (!body) return;
      const event = { type: "discussion-message", id: randomUUID(), room: inDiscussion ? roomId : null, sender: publicPeer(peer), to: publicPeer(target), text: body, at: Date.now() };
      send(peer.id, event);
      send(target.id, event);
    } else if (message.type === "discussion-reaction" && reactions.has(message.emoji)) {
      const event = { type: "discussion-message", id: randomUUID(), room: inDiscussion ? roomId : null, sender: publicPeer(peer), to: publicPeer(target), reaction: message.emoji, at: Date.now() };
      send(peer.id, event);
      send(target.id, event);
    }
  }

  function disconnect(peer) {
    if (peer.discussion) managed.delete(peer.discussion.id);
  }
  return { handle, incoming, restore, disconnect };
}

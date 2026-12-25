// Illustrated badge drawings shared by the badge-strip footer and the device
// tiles. The artwork is self-hosted under /badges so the strict CSP, offline
// shell and LAN use never depend on a third-party image host.
export const BADGE_KINDS = [
  "a0",
  "a1",
  "a2",
  "a3",
  "a4",
  "a5",
  "a6",
  "a7",
  "a8",
  "b0",
  "b1",
  "b2",
  "b3",
  "b4",
  "b5",
  "b6",
  "b7",
  "b8",
];

export const badgeSrc = (kind) => `/badges/${kind}.webp`;

export const BADGE_SOURCES = BADGE_KINDS.map(badgeSrc);

/** Stable FNV-1a hash → one of the 18 drawings for a device identity. */
export function badgeFor(seed) {
  const value = String(seed ?? "");
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return badgeSrc(BADGE_KINDS[(hash >>> 0) % BADGE_KINDS.length]);
}

export const validBadge = (value) => BADGE_KINDS.includes(value) ? value : null;

export function profileBadge(person) {
  const badge = validBadge(person.avatar);
  return badge ? badgeSrc(badge) : badgeFor(person.name || person.id);
}

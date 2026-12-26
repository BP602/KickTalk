// Shared list-shape helpers for the Chatters dialog's append-only sync protocol.
// A delta carries the previous length, the first and last known anchors and a
// rolling hash of the prefix, so main (which never keeps the full lists) and the
// dialog can reject any base that is not an exact prefix of the list they have.

export const MAX_TWITCH_CHATTERS = 4_000;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const anchorFields = {
  kick: ["id", "username"],
  stv: ["kickId", "username", "displayName", "paintId", "badgeId"],
  twitch: ["id", "username", "displayName"],
};

const scalar = (value) =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? value : null;

const anchorFor = (kind, entry) => {
  if (!entry || typeof entry !== "object") return null;
  if (kind === "kick") return { id: scalar(entry.id), username: entry.username ?? null };
  if (kind === "stv") {
    return {
      kickId: scalar(entry.kickId),
      username: entry.username ?? null,
      displayName: entry.displayName ?? null,
      paintId: scalar(entry.paint?.id),
      badgeId: scalar(entry.badge?.id),
    };
  }
  if (kind === "twitch") {
    return { id: scalar(entry.id), username: entry.username ?? null, displayName: entry.displayName ?? null };
  }
  return null;
};

const isPrimitive = (value) =>
  value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

// Anchors cross IPC, so main checks their exact shape before comparing them with its stored summary.
export const validAnchor = (kind, value) => {
  const fields = anchorFields[kind];
  if (!fields || !value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).length !== fields.length) return false;
  for (const field of fields) {
    if (!Object.hasOwn(value, field) || !isPrimitive(value[field])) return false;
  }
  if (typeof value.username !== "string") return false;
  return kind === "kick" || typeof value.displayName === "string";
};

export const sameAnchor = (kind, a, b) => {
  const fields = anchorFields[kind];
  if (!fields || !a || !b) return a === b;
  return fields.every((field) => a[field] === b[field]);
};

const mixValue = (hash, value) => {
  let h = hash >>> 0;
  let code = 0x7a;
  let text = "";
  if (typeof value === "number") {
    code = 0x64;
    text = String(value);
  } else if (typeof value === "string") {
    code = 0x73;
    text = value;
  }
  h = Math.imul(h ^ code, FNV_PRIME) >>> 0;
  for (let index = 0; index < text.length; index++) {
    h = Math.imul(h ^ text.charCodeAt(index), FNV_PRIME) >>> 0;
  }
  return Math.imul(h ^ 0x1f, FNV_PRIME) >>> 0;
};

const mixEntry = (hash, kind, entry) => {
  let h = hash >>> 0;
  if (!entry || typeof entry !== "object") {
    const fields = anchorFields[kind] ?? [];
    for (let index = 0; index < fields.length; index++) h = mixValue(h, null);
    return h;
  }
  if (kind === "kick") {
    h = mixValue(h, scalar(entry.id));
    return mixValue(h, entry.username ?? null);
  }
  if (kind === "stv") {
    h = mixValue(h, scalar(entry.kickId));
    h = mixValue(h, entry.username ?? null);
    h = mixValue(h, entry.displayName ?? null);
    h = mixValue(h, scalar(entry.paint?.id));
    return mixValue(h, scalar(entry.badge?.id));
  }
  if (kind === "twitch") {
    h = mixValue(h, scalar(entry.id));
    h = mixValue(h, entry.username ?? null);
    return mixValue(h, entry.displayName ?? null);
  }
  return h;
};

export const hashList = (list, kind) => {
  let h = FNV_OFFSET;
  if (!Array.isArray(list)) return h >>> 0;
  for (const entry of list) h = mixEntry(h, kind, entry);
  return h >>> 0;
};

export const extendHash = (hash, entries, kind) => {
  let h = hash >>> 0;
  if (!Array.isArray(entries)) return h;
  for (const entry of entries) h = mixEntry(h, kind, entry);
  return h >>> 0;
};

export const summarizeList = (list, kind) => ({
  length: list.length,
  first: anchorFor(kind, list[0]),
  last: anchorFor(kind, list[list.length - 1]),
  hash: hashList(list, kind),
});

// Builds a delta only when the new list has the old list's entries at the same
// positions plus new entries at the end. Any other change is a full snapshot.
export const buildAppendDelta = (prev, next, kind, baseHash = hashList(prev, kind)) => {
  if (!Array.isArray(prev) || !Array.isArray(next) || next === prev || next.length <= prev.length) return null;
  if (!prev.every((entry, index) =>
    entry === next[index] || sameAnchor(kind, anchorFor(kind, entry), anchorFor(kind, next[index])))) return null;
  const append = next.slice(prev.length);
  return {
    base: prev.length,
    first: anchorFor(kind, prev[0]),
    last: anchorFor(kind, prev[prev.length - 1]),
    hash: baseHash >>> 0,
    append,
  };
};

export const advanceSummary = (summary, update, kind) => {
  if (Array.isArray(update)) return summarizeList(update, kind);
  return {
    length: summary.length + update.append.length,
    first: summary.length ? summary.first : anchorFor(kind, update.append[0]),
    last: anchorFor(kind, update.append[update.append.length - 1]),
    hash: extendHash(summary.hash, update.append, kind),
  };
};

// Applies a full array or a validated delta to a list plus its rolling hash.
// Returns null when the delta's base does not match the current list.
export const applyListUpdate = (current, update, kind, maxTotal = null) => {
  if (!current || !Array.isArray(current.list) || !Number.isSafeInteger(current.hash)) return null;
  if (Array.isArray(update)) {
    if (maxTotal !== null && update.length > maxTotal) return null;
    return { list: update, hash: hashList(update, kind) };
  }
  if (!update || typeof update !== "object" || Array.isArray(update)) return null;
  const { base, first, last, hash, append } = update;
  if (!Number.isSafeInteger(base) || base !== current.list.length) return null;
  if (!Number.isSafeInteger(hash) || (hash >>> 0) !== current.hash || hash < 0) return null;
  if (!Array.isArray(append) || append.length === 0) return null;
  if (maxTotal !== null && base + append.length > maxTotal) return null;
  if (current.list.length === 0) {
    if (first !== null || last !== null) return null;
  } else {
    if (!validAnchor(kind, first) || !sameAnchor(kind, first, anchorFor(kind, current.list[0]))) return null;
    if (!validAnchor(kind, last) ||
        !sameAnchor(kind, last, anchorFor(kind, current.list[current.list.length - 1]))) return null;
  }
  if (!append.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry))) return null;
  return { list: current.list.concat(append), hash: extendHash(current.hash, append, kind) };
};

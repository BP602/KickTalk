// Saved chatrooms live under "chatrooms" as a JSON array of small room metadata. Emote payloads
// are too large to rewrite for every unrelated room update, so each room's emote fields live in
// their own key and individual emote sets are content-addressed once and shared between rooms.
// Nothing here is async; callers and other windows read localStorage synchronously.
const STORAGE_KEY = "chatrooms";
const VERSION_KEY = "chatrooms_version";
const EMOTES_KEY_PREFIX = "chatroom_emotes:";
const EMOTE_SET_KEY_PREFIX = "chatroom_emote_set:";

// v4 moves heavy emote payloads out of "chatrooms" and stores identical sets once.
export const STORAGE_VERSION = 4;
const EMOTE_RECORD_VERSION = 1;
const EMOTE_ARRAY_FIELDS = ["channel7TVEmotes", "emotes"];
const EMOTE_SCALAR_FIELDS = ["last7TVSetUpdated", "lastKickEmoteRefresh"];
const EMOTE_FIELDS = [...EMOTE_ARRAY_FIELDS, ...EMOTE_SCALAR_FIELDS];

// Persisted room list: runtime-only fields stay out, Twitch live status is refetched on launch.
export const persistableRoom = (room) => {
  const { pinDetails, pollDetails, predictionDetails, chatters, ...rest } = room;
  if (room.platform !== "twitch") return rest;
  const { live, viewers, ...twitchRest } = rest;
  return twitchRest;
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
export const hasInlineEmoteFields = (room) =>
  Boolean(room && typeof room === "object") && EMOTE_FIELDS.some((field) => hasOwn(room, field));

const hasPersistedEmoteFields = (room) =>
  Boolean(room && typeof room === "object") &&
  EMOTE_FIELDS.some((field) => hasOwn(room, field) && room[field] !== undefined);

const roomIdentity = (room) =>
  room == null ? "" : room.key != null
    ? String(room.key)
    : `${room.platform ?? ""}:${room.id ?? ""}`;

// Split the top-level array of a valid JSON document into its exact element slices.
// Preserves untouched elements byte-for-byte instead of reserializing them.
const splitJsonArray = (raw) => {
  const length = raw.length;
  let index = 0;
  const skipWhitespace = () => {
    while (index < length) {
      const code = raw.charCodeAt(index);
      if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
      index++;
    }
  };
  skipWhitespace();
  if (raw.charCodeAt(index) !== 91) return null; // '['
  index++;
  skipWhitespace();
  const slices = [];
  if (raw.charCodeAt(index) === 93) { // ']'
    index++;
    skipWhitespace();
    return index === length ? slices : null;
  }
  while (index < length) {
    const start = index;
    let depth = 0;
    let inString = false;
    let escaped = false;
    while (index < length) {
      const code = raw.charCodeAt(index);
      if (inString) {
        if (escaped) escaped = false;
        else if (code === 92) escaped = true; // '\'
        else if (code === 34) inString = false; // '"'
      } else if (code === 34) {
        inString = true;
      } else if (code === 123 || code === 91) { // '{' or '['
        depth++;
      } else if (code === 125 || code === 93) { // '}' or ']'
        if (depth === 0) break;
        depth--;
      } else if (code === 44 && depth === 0) { // ','
        break;
      }
      index++;
    }
    const slice = raw.slice(start, index).trim();
    if (!slice) return null;
    slices.push(slice);
    if (index >= length) return null;
    const code = raw.charCodeAt(index);
    if (code === 44) {
      index++;
      skipWhitespace();
      continue;
    }
    if (code === 93) {
      index++;
      skipWhitespace();
      return index === length ? slices : null;
    }
    return null;
  }
  return null;
};

const joinSlices = (entries) => `[${entries.map((entry) => entry.raw).join(",")}]`;

// cyrb53-style 64-bit string hash, returned as base36. Content-addressed keys need only avoid
// collisions across a user's emote sets; the serialized length is appended to the key as well.
const hashString = (value) => {
  let h1 = 0xdeadbeef ^ value.length;
  let h2 = 0x41c6ce57 ^ value.length;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36).padStart(7, "0")}${(h1 >>> 0).toString(36).padStart(7, "0")}`;
};

const writeIfChanged = (key, value) => {
  if (localStorage.getItem(key) === value) return false;
  localStorage.setItem(key, value);
  return true;
};

// Rooms share global sets by identity. Reuse a suffix only within this save:
// the next save must see in-place edits and any changes to localStorage.
const writeSharedSet = (item, activeSets, encodedSets) => {
  const seen = encodedSets?.get(item);
  if (seen !== undefined) return seen;
  const json = JSON.stringify(item);
  const base = `${hashString(json)}-${json.length.toString(36)}`;
  let suffix = base;
  for (let attempt = 1; ; attempt++) {
    const key = EMOTE_SET_KEY_PREFIX + suffix;
    const existing = localStorage.getItem(key);
    if (existing === null || existing === json) {
      if (existing === null) localStorage.setItem(key, json);
      activeSets.add(suffix);
      encodedSets?.set(item, suffix);
      return suffix;
    }
    // A hash collision or a damaged value under this key: keep the healthy set under a new suffix.
    suffix = `${base}~${attempt}`;
  }
};

const isSetRef = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  typeof value.$set === "string" && Object.keys(value).length === 1;

const encodeEmoteField = (field, value, activeSets, encodedSets) => {
  if (!EMOTE_ARRAY_FIELDS.includes(field) || !Array.isArray(value)) return value;
  return value.map((item) => {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return { $set: writeSharedSet(item, activeSets, encodedSets) };
    }
    return item;
  });
};

const serializeRecord = (descriptors) => {
  const record = { v: EMOTE_RECORD_VERSION };
  for (const field of EMOTE_FIELDS) {
    if (hasOwn(descriptors, field) && descriptors[field] !== undefined) record[field] = descriptors[field];
  }
  if (Object.keys(record).length === 1) return null;
  return JSON.stringify(record);
};

const collectRecordRefs = (descriptors, target = new Set()) => {
  if (!descriptors) return target;
  for (const field of EMOTE_ARRAY_FIELDS) {
    const value = descriptors[field];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (isSetRef(item)) target.add(item.$set);
    }
  }
  return target;
};

const readRecordDescriptors = (emoteKey) => {
  let raw;
  try {
    raw = localStorage.getItem(emoteKey);
  } catch {
    return null;
  }
  if (typeof raw !== "string") return null;
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record !== "object" || Array.isArray(record) || record.v !== EMOTE_RECORD_VERSION) return null;
    const descriptors = {};
    for (const field of EMOTE_FIELDS) {
      if (hasOwn(record, field)) descriptors[field] = record[field];
    }
    return descriptors;
  } catch {
    return null;
  }
};

// Restored rooms that reference the same content-addressed set share one immutable parsed copy.
const freezeShared = (value) => {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) freezeShared(item);
  } else {
    for (const key of Object.keys(value)) freezeShared(value[key]);
  }
  return Object.freeze(value);
};

const resolveRecord = (descriptors, setCache) => {
  const fields = {};
  for (const field of EMOTE_FIELDS) {
    if (!hasOwn(descriptors, field)) continue;
    const value = descriptors[field];
    if (!EMOTE_ARRAY_FIELDS.includes(field) || !Array.isArray(value)) {
      fields[field] = value;
      continue;
    }
    const resolved = [];
    let fieldOk = true;
    for (const item of value) {
      if (!isSetRef(item)) {
        resolved.push(item);
        continue;
      }
      const cached = setCache?.get(item.$set);
      if (cached !== undefined) {
        resolved.push(cached);
        continue;
      }
      let raw;
      try {
        raw = localStorage.getItem(EMOTE_SET_KEY_PREFIX + item.$set);
      } catch {
        fieldOk = false;
        break;
      }
      if (typeof raw !== "string") {
        fieldOk = false;
        break;
      }
      try {
        const parsed = freezeShared(JSON.parse(raw));
        setCache?.set(item.$set, parsed);
        resolved.push(parsed);
      } catch {
        fieldOk = false;
        break;
      }
    }
    // One missing or corrupt set drops only its own field, not the room's healthy fields.
    if (fieldOk) fields[field] = resolved;
  }
  return fields;
};

const decodeRoomEmotes = (emoteKey, setCache) => {
  const descriptors = readRecordDescriptors(emoteKey);
  return descriptors ? resolveRecord(descriptors, setCache) : null;
};

// Full emote record write from a room's emote fields (migration, full replacement, new rooms).
const writeRoomEmotes = (room, emoteKey, activeSets, encodedSets) => {
  const descriptors = {};
  for (const field of EMOTE_FIELDS) {
    if (!hasOwn(room, field) || room[field] === undefined) continue;
    descriptors[field] = encodeEmoteField(field, room[field], activeSets, encodedSets);
  }
  const raw = serializeRecord(descriptors);
  if (raw === null) {
    localStorage.removeItem(emoteKey);
    return { raw: null, sets: activeSets };
  }
  writeIfChanged(emoteKey, raw);
  return { raw, sets: activeSets };
};

// Expand a persisted room (old inline format or v4 slim format) for the store or another window.
// Pass one `setCache` across a startup batch so rooms referencing the same stored set share it.
export const expandStoredRoom = (stored, setCache) => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return stored;
  const { emotesKey, ...rest } = stored;
  if (hasInlineEmoteFields(rest)) return rest;
  if (typeof emotesKey !== "string") return rest;
  const emoteFields = decodeRoomEmotes(emotesKey, setCache);
  return emoteFields ? { ...rest, ...emoteFields } : rest;
};

// Synchronous cross-window read used by the user dialog window.
export const readSavedChatroom = (chatroomId) => {
  let parsed;
  try {
    parsed = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const stored = parsed.find((room) => room != null && String(room.id) === String(chatroomId));
  return stored ? expandStoredRoom(stored) : undefined;
};

const toSlimStoredRoom = (room, emoteKey) => {
  const persisted = persistableRoom(room);
  const slim = { ...persisted };
  for (const field of EMOTE_FIELDS) delete slim[field];
  delete slim.emotesKey;
  if (emoteKey) slim.emotesKey = emoteKey;
  return slim;
};

const nextEmoteKey = (room, used, existingKeys) => {
  const base = EMOTES_KEY_PREFIX + encodeURIComponent(roomIdentity(room) || String(room?.id ?? "room"));
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate) || existingKeys.has(candidate)) {
    candidate = `${base}~${suffix++}`;
  }
  return candidate;
};

const storageKeys = () => {
  const keys = [];
  try {
    if (typeof localStorage.key === "function" && typeof localStorage.length === "number") {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (typeof key === "string") keys.push(key);
      }
    }
  } catch {
    // Minimal storage stubs may not enumerate keys; callers still clean known references.
  }
  return keys;
};

const removeStorageKey = (key) => {
  try {
    if (typeof localStorage.removeItem === "function") localStorage.removeItem(key);
  } catch {
    // A failed cleanup must never prevent the saved state from loading.
  }
};

// Remove emote records and shared sets no longer referenced by any saved room.
const cleanupStaleEmoteKeys = (activeEmoteKeys, activeSetSuffixes, oldEmoteKeys, oldSetSuffixes) => {
  for (const key of oldEmoteKeys) {
    if (!activeEmoteKeys.has(key)) removeStorageKey(key);
  }
  for (const suffix of oldSetSuffixes) {
    if (!activeSetSuffixes.has(suffix)) removeStorageKey(EMOTE_SET_KEY_PREFIX + suffix);
  }
  for (const key of storageKeys()) {
    if (key.startsWith(EMOTES_KEY_PREFIX) && !activeEmoteKeys.has(key)) {
      removeStorageKey(key);
    } else if (key.startsWith(EMOTE_SET_KEY_PREFIX)) {
      const suffix = key.slice(EMOTE_SET_KEY_PREFIX.length);
      if (!activeSetSuffixes.has(suffix)) removeStorageKey(key);
    }
  }
};

let cache = null;

const buildCache = (raw) => {
  const parsed = JSON.parse(raw);
  if (parsed == null) return { raw, entries: [], normalized: raw === "[]" };
  if (!Array.isArray(parsed)) {
    // Keep the previous `.map is not a function` failure for malformed stored data.
    parsed.map(() => {});
  }
  let slices = typeof raw === "string" ? splitJsonArray(raw) : null;
  if (!slices || slices.length !== parsed.length) slices = parsed.map((value) => JSON.stringify(value));
  const entries = slices.map((slice, index) => ({
    raw: slice,
    id: parsed[index] != null && typeof parsed[index] === "object" ? parsed[index].id : undefined,
  }));
  return { raw, entries, normalized: joinSlices(entries) === raw };
};

const currentCache = () => {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (cache && cache.raw === raw) return cache;
  cache = buildCache(raw);
  return cache;
};

// Reuse the parsed startup snapshot instead of parsing it again on the first update.
export const primeSavedChatrooms = (raw, rooms) => {
  if (typeof raw !== "string" || !Array.isArray(rooms)) {
    cache = null;
    return;
  }
  const slices = splitJsonArray(raw);
  if (!slices || slices.length !== rooms.length) {
    cache = null;
    return;
  }
  const entries = slices.map((slice, index) => ({
    raw: slice,
    id: rooms[index] != null && typeof rooms[index] === "object" ? rooms[index].id : undefined,
  }));
  cache = { raw, entries, normalized: joinSlices(entries) === raw };
};

const updateCacheEntries = (current, entries, normalized) => {
  const raw = joinSlices(entries);
  if (raw === current.raw) {
    if (!normalized) cache = { ...current, normalized: true };
    return false;
  }
  localStorage.setItem(STORAGE_KEY, raw);
  cache = { raw, entries, normalized: true };
  return true;
};

const storedRoomAfterUpdate = (stored, next) => {
  if (!next || typeof next !== "object") return next;
  if (hasInlineEmoteFields(stored)) return next;
  const emoteKey = typeof stored.emotesKey === "string"
    ? stored.emotesKey
    : typeof next.emotesKey === "string" ? next.emotesKey : undefined;
  return toSlimStoredRoom(next, emoteKey);
};

// Full replacement from in-memory rooms (membership, order, metadata, full emote updates).
export const replaceSavedChatrooms = (rooms) => {
  const storedRaw = localStorage.getItem(STORAGE_KEY);
  let storedRooms = null;
  if (typeof storedRaw === "string") {
    try {
      const parsed = JSON.parse(storedRaw);
      if (Array.isArray(parsed)) storedRooms = parsed;
    } catch {
      storedRooms = null;
    }
  }
  const legacy = Array.isArray(storedRooms) && storedRooms.some(hasInlineEmoteFields);
  if (legacy) {
    // A failed v4 migration left the old inline format active; keep it usable until the next start.
    const entries = rooms.map((room) => {
      const raw = JSON.stringify(persistableRoom(room));
      return { raw, id: room?.id };
    });
    const raw = joinSlices(entries);
    localStorage.setItem(STORAGE_KEY, raw);
    localStorage.setItem(VERSION_KEY, "3");
    cache = { raw, entries, normalized: true };
    return;
  }

  const existingKeys = new Set();
  const previousRefs = new Set();
  const queues = new Map();
  for (const stored of Array.isArray(storedRooms) ? storedRooms : []) {
    if (!stored || typeof stored !== "object") continue;
    const emoteKey = typeof stored.emotesKey === "string" ? stored.emotesKey : undefined;
    if (emoteKey) {
      existingKeys.add(emoteKey);
      collectRecordRefs(readRecordDescriptors(emoteKey), previousRefs);
    }
    const identity = roomIdentity(stored);
    if (!queues.has(identity)) queues.set(identity, []);
    queues.get(identity).push(emoteKey);
  }

  const usedKeys = new Set();
  const activeEmoteKeys = new Set();
  const activeSets = new Set();
  const encodedSets = new Map();
  const entries = [];
  for (const room of rooms) {
    const persisted = persistableRoom(room);
    const identity = roomIdentity(persisted);
    const queue = queues.get(identity);
    let emoteKey = queue?.length ? queue.shift() : undefined;
    if (emoteKey && usedKeys.has(emoteKey)) emoteKey = undefined;
    const withEmotes = hasPersistedEmoteFields(persisted);
    if (withEmotes) {
      if (!emoteKey) emoteKey = nextEmoteKey(persisted, usedKeys, existingKeys);
      usedKeys.add(emoteKey);
      activeEmoteKeys.add(emoteKey);
      writeRoomEmotes(persisted, emoteKey, activeSets, encodedSets);
    } else {
      emoteKey = undefined;
    }
    const storedRoom = toSlimStoredRoom(persisted, emoteKey);
    entries.push({ raw: JSON.stringify(storedRoom), id: persisted.id });
  }
  const raw = joinSlices(entries);
  localStorage.setItem(STORAGE_KEY, raw);
  localStorage.setItem(VERSION_KEY, String(STORAGE_VERSION));
  cache = { raw, entries, normalized: true };

  cleanupStaleEmoteKeys(activeEmoteKeys, activeSets, existingKeys, previousRefs);
};

// Migration from inline v3 rooms to slim chatrooms plus emote keys. Writes emote keys first,
// slim chatrooms last and the version last, so an interruption at any write either leaves the
// old inline data intact or resumes from already-written emote keys on the next start.
// Without room for both copies it keeps the rooms and drops their emotes, from `rooms` too, and
// returns false: they are fetched again at launch.
export const migrateSavedChatrooms = (storedRooms, rooms) => {
  const storedList = Array.isArray(storedRooms) ? storedRooms : [];
  const existingKeys = new Set();
  const oldRefs = new Set();
  for (const stored of storedList) {
    const emoteKey = stored && typeof stored === "object" ? stored.emotesKey : undefined;
    if (typeof emoteKey === "string") {
      existingKeys.add(emoteKey);
      collectRecordRefs(readRecordDescriptors(emoteKey), oldRefs);
    }
  }

  const assignments = [];
  for (let index = 0; index < rooms.length; index++) {
    const room = persistableRoom(rooms[index]);
    const storedKey = storedList[index] && typeof storedList[index] === "object"
      ? storedList[index].emotesKey : undefined;
    assignments.push({ room, storedKey });
  }

  try {
    const usedKeys = new Set();
    const activeEmoteKeys = new Set();
    const activeSets = new Set();
    const encodedSets = new Map();
    for (const assignment of assignments) {
      const { room } = assignment;
      let emoteKey = typeof assignment.storedKey === "string" && !usedKeys.has(assignment.storedKey)
        ? assignment.storedKey : undefined;
      if (hasPersistedEmoteFields(room)) {
        if (!emoteKey) emoteKey = nextEmoteKey(room, usedKeys, existingKeys);
        usedKeys.add(emoteKey);
        activeEmoteKeys.add(emoteKey);
        writeRoomEmotes(room, emoteKey, activeSets, encodedSets);
        assignment.emoteKey = emoteKey;
      } else {
        assignment.emoteKey = undefined;
      }
    }

    const entries = assignments.map(({ room, emoteKey }) => ({
      raw: JSON.stringify(toSlimStoredRoom(room, emoteKey)),
      id: room.id,
    }));
    const raw = joinSlices(entries);
    writeIfChanged(STORAGE_KEY, raw);
    if (localStorage.getItem(VERSION_KEY) !== String(STORAGE_VERSION)) {
      localStorage.setItem(VERSION_KEY, String(STORAGE_VERSION));
    }
    cache = { raw, entries, normalized: true };
    cleanupStaleEmoteKeys(activeEmoteKeys, activeSets, existingKeys, oldRefs);
    return true;
  } catch (error) {
    if (error?.name !== "QuotaExceededError") throw error;
    // Saving the rooms without emotes only shrinks storage, so it fits and the rooms always survive.
    cleanupStaleEmoteKeys(new Set(), new Set(), existingKeys, oldRefs);
    const entries = assignments.map(({ room }) => ({
      raw: JSON.stringify(toSlimStoredRoom(room, undefined)),
      id: room.id,
    }));
    const raw = joinSlices(entries);
    writeIfChanged(STORAGE_KEY, raw);
    if (localStorage.getItem(VERSION_KEY) !== String(STORAGE_VERSION)) {
      localStorage.setItem(VERSION_KEY, String(STORAGE_VERSION));
    }
    cache = { raw, entries, normalized: true };
    // Otherwise the next full save would write them back and run out of space again.
    for (const room of rooms) for (const field of EMOTE_FIELDS) delete room[field];
    return false;
  }
};

// Partial metadata update of saved rooms matching `match(id)`. `update(room)` receives only the
// matched room parsed from its cached slice and returns the room to store (or the same object to
// skip). Emote fields stay out of slim rooms and emote records are left untouched.
export const updateSavedChatrooms = (match, update) => {
  const current = currentCache();
  let entries = current.entries;
  let changed = false;
  for (let index = 0; index < current.entries.length; index++) {
    const entry = current.entries[index];
    if (!match(entry.id)) continue;
    const stored = JSON.parse(entry.raw);
    const next = update(stored);
    if (next === stored) continue;
    const nextStored = storedRoomAfterUpdate(stored, next);
    const nextRaw = JSON.stringify(nextStored);
    if (nextRaw === entry.raw) continue;
    if (!changed) {
      entries = current.entries.slice();
      changed = true;
    }
    entries[index] = { raw: nextRaw, id: next != null && typeof next === "object" ? next.id : entry.id };
  }
  if (!changed && current.normalized) return;
  updateCacheEntries(current, entries, changed);
};

const activeRoomEmoteKeys = (entries) => {
  const keys = new Set();
  for (const entry of entries) {
    let stored;
    try {
      stored = JSON.parse(entry.raw);
    } catch {
      continue;
    }
    if (stored && typeof stored === "object" && typeof stored.emotesKey === "string") {
      keys.add(stored.emotesKey);
    }
  }
  return keys;
};

const pruneUnreferencedSets = (candidates, entries) => {
  if (!candidates.size) return;
  const referenced = new Set();
  for (const key of activeRoomEmoteKeys(entries)) {
    collectRecordRefs(readRecordDescriptors(key), referenced);
  }
  for (const suffix of candidates) {
    if (!referenced.has(suffix)) removeStorageKey(EMOTE_SET_KEY_PREFIX + suffix);
  }
};

// Partial update of a room's emote fields (channel7TVEmotes, emotes and their timestamps) without
// touching any other room or writing the whole chatrooms array. Works on legacy inline data too.
// A storage failure keeps room metadata and state, dropping only that room's emote record.
export const updateSavedRoomEmotes = (match, patch) => {
  const current = currentCache();
  let entries = current.entries;
  let changedEntries = false;
  const oldRefs = new Set();
  const usedKeys = activeRoomEmoteKeys(current.entries);

  for (let index = 0; index < current.entries.length; index++) {
    const entry = current.entries[index];
    if (!match(entry.id)) continue;
    const stored = JSON.parse(entry.raw);
    const resolvedPatch = typeof patch === "function" ? patch(stored) : patch;
    if (!resolvedPatch || typeof resolvedPatch !== "object") continue;

    if (hasInlineEmoteFields(stored)) {
      let next = stored;
      for (const field of EMOTE_FIELDS) {
        if (!hasOwn(resolvedPatch, field)) continue;
        const value = resolvedPatch[field];
        if (value === undefined) {
          if (!hasOwn(next, field)) continue;
          if (next === stored) next = { ...stored };
          delete next[field];
        } else {
          if (next[field] === value) continue;
          if (next === stored) next = { ...stored };
          next[field] = value;
        }
      }
      if (next === stored) continue;
      const nextRaw = JSON.stringify(next);
      if (nextRaw === entry.raw) continue;
      if (!changedEntries) { entries = current.entries.slice(); changedEntries = true; }
      entries[index] = { raw: nextRaw, id: next.id };
      continue;
    }

    let emoteKey = typeof stored.emotesKey === "string" ? stored.emotesKey : undefined;
    let assignKey = false;
    if (!emoteKey) {
      emoteKey = nextEmoteKey(stored, usedKeys, usedKeys);
      usedKeys.add(emoteKey);
      assignKey = true;
    }
    const existingRecord = readRecordDescriptors(emoteKey);
    collectRecordRefs(existingRecord, oldRefs);
    const descriptors = existingRecord ? { ...existingRecord } : {};
    const entrySets = new Set();
    try {
      let touched = false;
      for (const field of EMOTE_FIELDS) {
        if (!hasOwn(resolvedPatch, field)) continue;
        const value = resolvedPatch[field];
        if (value === undefined) {
          if (!hasOwn(descriptors, field)) continue;
          delete descriptors[field];
          touched = true;
          continue;
        }
        descriptors[field] = encodeEmoteField(field, value, entrySets);
        touched = true;
      }
      if (!touched && !assignKey) continue;
      const recordRaw = serializeRecord(descriptors);
      if (recordRaw === null) {
        if (assignKey) {
          usedKeys.delete(emoteKey);
          continue;
        }
        removeStorageKey(emoteKey);
      } else {
        writeIfChanged(emoteKey, recordRaw);
      }
      if (assignKey) {
        const nextRaw = JSON.stringify(toSlimStoredRoom(stored, emoteKey));
        if (nextRaw === entry.raw) {
          usedKeys.delete(emoteKey);
          continue;
        }
        if (!changedEntries) { entries = current.entries.slice(); changedEntries = true; }
        entries[index] = { raw: nextRaw, id: stored.id };
      }
    } catch {
      removeStorageKey(emoteKey);
      if (assignKey) usedKeys.delete(emoteKey);
      for (const suffix of entrySets) oldRefs.add(suffix);
    }
  }

  if (changedEntries) {
    try {
      updateCacheEntries(current, entries, true);
    } catch {
      entries = current.entries;
    }
  }
  pruneUnreferencedSets(oldRefs, entries);
};

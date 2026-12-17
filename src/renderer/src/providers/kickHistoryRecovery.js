const MAX_REQUESTS = 4;

export const kickMessageKey = (id) =>
  (typeof id === 'string' && id.length > 0) || Number.isSafeInteger(id) ? String(id) : undefined;

const rowTime = (row) => {
  const value = row.created_at ?? row.timestamp;
  return typeof value === 'string' ? Date.parse(value) : NaN;
};
const isChatRow = (row) => row.type === 'message' || row.type === 'reply';

export function captureKickHistory(rows, lastPublication, arrival, time, cleared) {
  let boundary = rows?.findLast((row) => !row.isOptimistic && isChatRow(row) && kickMessageKey(row.id) !== undefined);
  // A local notice or a very small history limit can push the last publication out of the window.
  if (lastPublication && (!boundary || rowTime(lastPublication) > rowTime(boundary))) boundary = lastPublication;
  const serverTime = boundary?.created_at && rowTime(boundary);
  return {
    arrival,
    time,
    boundaryId: kickMessageKey(boundary?.id),
    // With no post-clear server anchor, local time cannot prove the history did not predate the clear.
    lowerTime: Number.isFinite(serverTime) ? serverTime : cleared ? NaN : time,
  };
}

// A reconnect can involve every open Kick room. Keep requests bounded across disconnects,
// including IPC requests that cannot be cancelled but whose results are now stale.
export function createKickHistoryRecovery({ load, apply }) {
  const episodes = new Map();
  const queued = new Map();
  const active = new Set();
  const lastPublications = new Map();

  const invalidate = (key) => {
    episodes.delete(key);
    queued.delete(key);
    lastPublications.delete(key);
  };

  const pump = () => {
    for (const [key, request] of queued) {
      if (active.size >= MAX_REQUESTS) return;
      if (active.has(key)) continue;
      queued.delete(key);
      active.add(key);
      void run(key, request);
    }
  };

  async function run(key, request) {
    let result;
    try {
      result = await load(request.channelId);
    } catch {
      // A rejected request and an unsuccessful response both leave the interval uncertain.
    }
    try {
      const episode = episodes.get(key);
      if (episode?.request !== request) return;
      episodes.delete(key);
      apply(key, episode.cut, episode.liveIds, result);
    } finally {
      active.delete(key);
      pump();
    }
  }

  return {
    dropped(key, capture) {
      const pending = episodes.get(key);
      if (pending) {
        // If another drop interrupted the fetch, the original boundary still covers both outages.
        pending.request = null;
        queued.delete(key);
      } else {
        episodes.set(key, { cut: capture(lastPublications.get(key)), liveIds: new Set(), request: null });
      }
    },
    reconnected(key, channelId) {
      const episode = episodes.get(key);
      if (!episode || episode.request) return;
      const request = { channelId };
      episode.request = request;
      queued.set(key, request);
      pump();
    },
    received(key, row, isNew) {
      const messageKey = kickMessageKey(row.id);
      if (messageKey === undefined) return;
      if (isNew && isChatRow(row)) lastPublications.set(key, row);
      episodes.get(key)?.liveIds.add(messageKey);
    },
    invalidate,
    reset() {
      episodes.clear();
      queued.clear();
      lastPublications.clear();
    },
  };
}

function decodeRow(row, chatroomId) {
  const time = rowTime(row);
  if (
    !isChatRow(row) ||
    typeof row.content !== 'string' ||
    !Number.isFinite(time) ||
    kickMessageKey(row.sender?.id) === undefined ||
    typeof row.sender?.username !== 'string'
  )
    return;
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      return;
    }
  }
  if (metadata != null && (typeof metadata !== 'object' || Array.isArray(metadata))) return;
  const timestamp = row.created_at ?? row.timestamp;
  return {
    time,
    row: {
      id: row.id,
      type: row.type,
      content: row.content,
      sender: row.sender,
      metadata: metadata ?? {},
      created_at: timestamp,
      timestamp,
      chatroom_id: chatroomId,
      is_old: true,
      isRead: true,
      deleted: false,
      kickRecovered: true,
    },
  };
}

const belongsToRoom = (row, key) => row?.chatroom_id == null || String(row.chatroom_id) === key;

// Keep existing live rows (including their read and deletion state). The history's order
// wins for recovered rows and shared live IDs anchor them when server timestamps tie.
export function mergeKickHistory(rows, chatroomId, cut, liveIds, deletedIds, result, markerId) {
  const key = String(chatroomId);
  const history = result?.ok === true ? result.value?.data?.data?.messages : null;
  const boundary =
    cut.boundaryId === undefined || !Array.isArray(history)
      ? -1
      : history.findIndex((row) => kickMessageKey(row?.id) === cut.boundaryId && belongsToRoom(row, key));
  let partial = boundary < 0;
  const existing = new Map();
  let start = rows.length;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const id = kickMessageKey(row.id);
    if (id !== undefined) existing.set(id, index);
    if (start === rows.length && !row.is_old && row.arrival > cut.arrival) start = index;
  }
  const retainedBoundary = existing.get(cut.boundaryId);
  if (retainedBoundary !== undefined) start = Math.max(start, retainedBoundary + 1);

  const seen = new Set();
  const entries = [];
  let nextAnchor = rows.length;
  let hasAdditions = false;
  if (Array.isArray(history)) {
    const end = boundary < 0 ? history.length : boundary;
    for (let index = 0; index < end; index += 1) {
      const candidate = history[index];
      const id = kickMessageKey(candidate?.id);
      if (id === undefined || !belongsToRoom(candidate, key)) {
        partial = true;
        continue;
      }
      if (seen.has(id)) continue;
      const overlap = existing.get(id);
      if (overlap !== undefined) {
        if (overlap >= start) {
          nextAnchor = overlap;
          entries.push({ anchor: overlap });
        }
        seen.add(id);
        continue;
      }
      if (candidate.deleted || deletedIds?.has(id) || liveIds.has(id)) continue;
      // Without the exact boundary, admit only rows provably newer by server time.
      if (boundary < 0 && !(rowTime(candidate) > cut.lowerTime)) continue;
      const decoded = decodeRow(candidate, chatroomId);
      if (!decoded) {
        partial = true;
        continue;
      }
      seen.add(id);
      entries.push({ ...decoded, nextAnchor });
      hasAdditions = true;
    }
  }
  if (!partial && !hasAdditions) return rows;

  const merged = rows.slice(0, start);
  let index = start;
  let groupStart = start;
  let groupLeft = cut.arrival;
  const finishGroup = () => {
    const count = merged.length - groupStart;
    for (let i = 0; i < count; i += 1) merged[groupStart + i].arrival = groupLeft + (i + 1) / (count + 1);
  };
  if (partial) {
    merged.push({
      id: markerId(),
      type: 'system',
      content: 'Some messages may be missing after chat reconnected.',
      timestamp: new Date(Number.isFinite(cut.lowerTime) ? cut.lowerTime : cut.time).toISOString(),
      chatroom_id: chatroomId,
      isRead: true,
      deleted: false,
    });
  }
  const movePast = (end) => {
    if (index >= end) return;
    finishGroup();
    for (; index < end; index += 1) {
      const row = rows[index];
      merged.push(row);
      groupLeft = Math.max(groupLeft, row.arrival ?? groupLeft);
    }
    groupStart = merged.length;
  };
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.anchor !== undefined) {
      movePast(entry.anchor + 1);
    } else {
      let end = index;
      while (end < entry.nextAnchor && rowTime(rows[end]) < entry.time) end += 1;
      movePast(end);
      merged.push(entry.row);
    }
  }
  finishGroup();
  for (; index < rows.length; index += 1) merged.push(rows[index]);
  return merged;
}

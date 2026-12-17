const STORAGE_KEY = "silencedUsers";
const CHANGE_EVENT = "kicktalk:kick-mutes-changed";
const LOCK = "kicktalk:kick-mutes";
const pending = new Map();
const empty = { data: [] };

export function readKickMutedUsers() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (Array.isArray(stored?.data)) return stored;
  } catch {
    // Missing or malformed data is equivalent to an empty list.
  }
  return empty;
}

export function readKickMutedIds() {
  const ids = new Set();
  for (const user of readKickMutedUsers().data) {
    if (user?.id != null) ids.add(String(user.id));
  }
  return ids;
}

const hasMute = (users, id) => users.some((user) => user?.id != null && String(user.id) === id);

export const isKickUserMuted = (id) => id != null && hasMute(readKickMutedUsers().data, String(id));

export function subscribeKickMutes(listener) {
  const onStorage = ({ key }) => {
    if (key === STORAGE_KEY || key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, listener);
  };
}

const withLock = (name, work) => navigator.locks ? navigator.locks.request(name, work) : work();

// A target's lock avoids redundant requests across chat, Settings and user-card windows. The short
// storage lock merges successful changes to different targets without holding up their provider calls.
export function setKickUserMuted({ id, username }, muted) {
  if (id == null) return Promise.resolve(false);
  const target = String(id);
  const previous = pending.get(target);
  if (previous?.muted === muted) return previous.request;

  const run = async () => withLock(`${LOCK}:${target}`, async () => {
    if (isKickUserMuted(target) === muted) return true;
    const kick = window.app.kick;
    const { status } = (await (muted ? kick.getSilenceUser(id) : kick.getUnsilenceUser(id))) ?? {};
    if (!Number.isInteger(status) || status < 200 || status >= 300) return false;

    return withLock(LOCK, () => {
      const stored = readKickMutedUsers();
      if (hasMute(stored.data, target) === muted) return true;
      const data = muted
        ? [...stored.data, { id, username }]
        : stored.data.filter((user) => user?.id == null || String(user.id) !== target);
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...stored, data }));
      // Native storage events reach the other windows, never the one that wrote the change.
      window.dispatchEvent(new Event(CHANGE_EVENT));
      return true;
    });
  });
  const request = (previous ? previous.request.then(run) : run()).catch(() => false).finally(() => {
    if (pending.get(target)?.request === request) pending.delete(target);
  });
  pending.set(target, { muted, request });
  return request;
}

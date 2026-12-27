import {
  appendTwitchMessage,
  createTwitchModeration,
  isTwitchId,
  mergeTwitchHistory,
  normalizeTwitchNotification,
  stageTwitchMessage,
  twitchId,
  twitchMentionType,
  twitchNotice,
  twitchSenderName,
} from "./twitchMessages.js";
import { createTwitchRoomEvents, twitchOverlay } from "./twitchEvents.js";
import { announceWentLive, isPartnerLive, playNotificationAudio } from "../utils/liveNotifications";
import { noteNetworkRecovered } from "../utils/networkRecovery";
import { createNotificationSettingsMirror } from "../utils/notificationSettings.js";

// Rooms restored together after a reconnect: gentle on the services, without making many background rooms wait long.
const RECOVERY_MAX = 10;

const initialStatus = { configured: false, account: null, pending: false, sessionOnly: false, elevated: false };
const OVERLAYS = ["pollDetails", "predictionDetails"];
const changedAccount = () => ({ ok: false, reason: "account_changed" });
const LOGIN = /^[a-z0-9_]{1,25}$/;
const MUTED_USER_ID = /^\d{1,20}$/;
const muteStorageKey = (accountId) => `twitchMutedUsers:${accountId}`;

function readTwitchMutes(accountId) {
  try {
    const users = JSON.parse(window.localStorage.getItem(muteStorageKey(accountId)));
    if (Array.isArray(users)) {
      return users.filter((user) =>
        typeof user?.id === "string" && MUTED_USER_ID.test(user.id) && user.id !== accountId &&
        typeof user.username === "string" && user.username.length > 0 && user.username.length <= 64,
      );
    }
  } catch {
    // Unavailable storage or an invalid saved list must not block chat.
  }
  return [];
}

function saveTwitchMutes(accountId, users) {
  try {
    const key = muteStorageKey(accountId);
    if (users.length) window.localStorage.setItem(key, JSON.stringify(users));
    else window.localStorage.removeItem(key);
  } catch {
    // Keep filtering for this session even if the device can't save the list.
  }
}

const HISTORY_LIMIT = 100;
// A hydrate load that failed (room lookup, badges, 7TV, first history) is retried on this backoff, then waits
// for the network to come back (`online`), as Kick's stage retries do.
const HYDRATE_RETRY_MS = [5_000, 15_000, 45_000, 120_000, 300_000];
const HYDRATE_PARTS = new Set(["resolve", "history", "badges", "stv"]);
// Failure codes are the only error detail telemetry sees: a bounded identifier from a result `reason` or a
// rejection `code`, never a message. Main maps codes it does not know to "other".
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,40}$/;
const errorType = (code) => (typeof code === "string" && ERROR_CODE.test(code) ? code : "other");
// Electron drops custom error fields across `invoke`; main's sanitized code is the last word of the rejection message.
const rejectionCode = (error) => error?.code ?? /Error: ([a-z0-9_]+)$/.exec(error?.message ?? "")?.[1];
const HISTORY_UNAVAILABLE = "Twitch chat history is unavailable.";
// Expected outcomes that are not failures: the user has not opted in, or the room or account went away.
const QUIET_HISTORY = new Set(["disabled", "unauthenticated", "room_closed", "account_changed"]);
const GAP_RECONNECTING = "Reconnecting to Twitch";
const GAP_CHECKING_HISTORY = "Restoring missed Twitch chat";
const GAP_MAY_BE_INCOMPLETE = "Twitch reconnected. Some messages may have been missed.";
const GAP_HISTORY_UNAVAILABLE = "Twitch reconnected. Couldn’t restore missed chat.";
const GAP_RECONNECT_FAILED = "Couldn’t reconnect to Twitch. Some messages may have been missed.";
// Kick's freshness window for alert entries and sounds (ChatProvider.handleNotification).
const ALERT_MAX_AGE_MS = 5000;

// Keeps `transport.notifications` equal to the main-owned `notifications` setting without per-row IPC.
// Without a store bridge alerts stay off.
function mirrorNotifications(transport, store) {
  if (typeof store?.get !== "function") return () => {};
  const mirror = createNotificationSettingsMirror(store, (value) => {
    transport.notifications = value;
  });
  return mirror.stop;
}

// A Shared Chat message arrives once per joined room, each with the shared source IDs. Only the first plays a sound.
const hasSharedCopy = (state, row) =>
  !!row.sourceMessageId &&
  Object.entries(state.messages).some(
    ([id, rows]) =>
      id !== row.chatroom_id &&
      isTwitchId(id) &&
      rows.some(
        (other) => other.sourceMessageId === row.sourceMessageId && other.sourceBroadcasterId === row.sourceBroadcasterId,
      ),
  );

function omitTwitchRoomData(state, ids, { keepConnection = false, keepDrafts = false } = {}) {
  const patch = {};
  const matches = ids ? (id) => ids.has(id) : isTwitchId;
  const fields = keepConnection
    ? ["messages", "mentions"]
    : ["messages", "mentions", "twitchStates", "twitchBadges", "twitchStvEmotes", "twitchEmotes", "twitchChatSettings"];
  for (const field of fields) {
    const entries = state[field];
    let next = entries;
    for (const id of Object.keys(entries)) {
      if (!matches(id)) continue;
      if (next === entries) next = { ...entries };
      delete next[id];
    }
    if (next !== entries) patch[field] = next;
  }
  if (!keepDrafts) {
    let drafts = state.draftMessages;
    for (const id of drafts.keys()) {
      if (!matches(id)) continue;
      if (drafts === state.draftMessages) drafts = new Map(drafts);
      drafts.delete(id);
    }
    if (drafts !== state.draftMessages) patch.draftMessages = drafts;
  }
  return patch;
}

function patchRoomMetadata(state, roomId, resolved) {
  const index = state.chatrooms.findIndex((room) => room.id === roomId);
  if (index === -1) return state;
  const room = state.chatrooms[index];
  const { login, displayName, avatar, title, viewers, live } = resolved;
  // `customDisplayName` marks a deliberate rename; rooms saved before the marker are
  // inferred once: a name that is not the old login (any case) was chosen by the user.
  const custom =
    room.customDisplayName ?? (!!room.displayName && room.displayName.toLowerCase() !== room.username?.toLowerCase());
  const next = {
    username: login,
    slug: login,
    avatar,
    customDisplayName: custom,
    displayName: custom ? room.displayName : displayName || login,
  };
  // `live` is missing when the Streams lookup failed; keep the known status rather than erase it.
  if (live !== undefined) Object.assign(next, { title, viewers, live });
  if (Object.entries(next).every(([key, value]) => room[key] === value)) return state;
  const chatrooms = state.chatrooms.slice();
  chatrooms[index] = { ...room, ...next };
  return { chatrooms };
}

function patchOverlay(state, id, key, details) {
  const index = state.chatrooms.findIndex((room) => room.id === id);
  if (index === -1 || (state.chatrooms[index][key] ?? null) === details) return state;
  const chatrooms = state.chatrooms.slice();
  chatrooms[index] = { ...chatrooms[index], [key]: details };
  return { chatrooms };
}

function clearOverlays(state, roomId) {
  let chatrooms = state.chatrooms;
  state.chatrooms.forEach((room, index) => {
    if (!isTwitchId(room.id) || (roomId && room.id !== roomId) || !OVERLAYS.some((key) => room[key])) return;
    if (chatrooms === state.chatrooms) chatrooms = chatrooms.slice();
    chatrooms[index] = { ...room, pollDetails: null, predictionDetails: null };
  });
  return chatrooms === state.chatrooms ? {} : { chatrooms };
}

// Live status belongs to the account that polled it; once it changes, Twitch rooms are unknown again.
function forgetStreams(chatrooms) {
  let next = chatrooms;
  chatrooms.forEach((room, index) => {
    if (!isTwitchId(room.id) || (room.live === undefined && room.viewers === undefined)) return;
    if (next === chatrooms) next = chatrooms.slice();
    next[index] = { ...room, live: undefined, viewers: undefined };
  });
  return next;
}

function resetOverlayTimers(lease) {
  for (const overlay of Object.values(lease.overlays)) clearTimeout(overlay.timer);
  lease.overlays = {};
}

function replaceRows(state, roomId, rows) {
  return { messages: { ...state.messages, [roomId]: rows } };
}

function removeNotice(state, roomId, noticeId) {
  const rows = state.messages[roomId];
  const index = rows?.findIndex((row) => row.id === noticeId) ?? -1;
  return index === -1 ? null : replaceRows(state, roomId, rows.toSpliced(index, 1));
}

function editGapNotice(state, roomId, noticeId, content, gapPending = false) {
  const rows = state.messages[roomId];
  const index = rows?.findIndex((row) => row.id === noticeId) ?? -1;
  if (index === -1 || (rows[index].content === content && rows[index].gapPending === gapPending)) return null;
  const next = rows.slice();
  next[index] = { ...rows[index], content, gapPending };
  return replaceRows(state, roomId, next);
}

const restoredNotice = (count, incomplete) => {
  const restored = `Restored ${count} missed ${count === 1 ? "message" : "messages"}`;
  if (incomplete) return count
    ? `Twitch reconnected. ${restored}; some may still be missing.`
    : "Twitch reconnected. Chat history may be incomplete.";
  return `Twitch reconnected. ${restored}.`;
};

export function createTwitchSlice(set, get) {
  let active;
  // Twitch room id -> last broadcast announced as "went live", so repeated reports stay silent.
  const announcedStreams = new Map();

  const isCurrent = (transport, lease, account) =>
    active === transport && transport.account === account && transport.rooms.get(lease.room.id) === lease;

  function cancelHydrateRetry(lease) {
    clearTimeout(lease.retry.timer);
    lease.retry = { failed: new Set(), timer: undefined, attempt: 0 };
  }

  // Remembers a transient failure of one hydrate part and schedules the next backoff attempt. Once the delays are
  // spent the part just stays recorded for `online`. Callers have checked the lease is still current. Every
  // failed attempt is reported once; `code` is the failure's bounded code, never its message.
  function hydrateFailed(transport, lease, revision, part, code) {
    if (lease.hydration !== revision) return;
    const retry = lease.retry;
    retry.failed.add(part);
    // Parts failing in the same round share the attempt number: the round that schedules the next retry counts
    // as one more attempt, and parts failing while that retry is pending belong to the same round.
    const scheduling = !retry.timer && retry.attempt < HYDRATE_RETRY_MS.length;
    try {
      void globalThis.window?.app?.telemetry
        ?.recordTwitchHydrateFailure?.({
          broadcasterId: lease.room.broadcasterId,
          part,
          attempt: retry.attempt + (retry.timer ? 0 : 1),
          exhausted: !retry.timer && !scheduling,
          errorType: errorType(code),
        })
        ?.catch?.(() => {});
    } catch {
      // Telemetry never affects hydration.
    }
    if (!scheduling) return;
    const account = transport.account;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      if (isCurrent(transport, lease, account) && lease.hydration === revision) retryHydrate(transport, lease);
    }, HYDRATE_RETRY_MS[retry.attempt++]);
  }

  // Reloads only the parts that failed; a part that fails again goes back through `hydrateFailed`.
  function retryHydrate(transport, lease) {
    const { failed } = lease.retry;
    if (!failed.size) return;
    lease.retry.failed = new Set();
    loadParts(transport, lease, lease.hydration, failed, true);
  }

  // The network is back: every room retries what is still failed now and the backoff starts over.
  function retryAllHydrations(transport) {
    if (active !== transport || !transport.account) return;
    for (const lease of transport.rooms.values()) {
      const retry = lease.retry;
      if (!retry.failed.size) continue;
      clearTimeout(retry.timer);
      retry.timer = undefined;
      retry.attempt = 0;
      retryHydrate(transport, lease);
    }
  }

  // Loads recent history (main only answers when the user opted in) and merges it in time order. `gap` is a
  // reconnect window: only the missed span is fetched and its notice reports whether history covered it.
  // `retry` marks a backoff retry of the first load, which fails silently: its notice is already up.
  function loadHistory(transport, lease, gap = null, retry = false) {
    const account = transport.account;
    const epoch = lease.sendEpoch;
    const revision = lease.hydration;
    const { id, broadcasterId } = lease.room;
    const login = String(lease.room.username || lease.room.slug || "").toLowerCase();
    if (!LOGIN.test(login)) {
      if (gap) set((state) => editGapNotice(state, id, gap.noticeId, GAP_HISTORY_UNAVAILABLE) ?? state);
      return Promise.resolve();
    }
    const current = () => isCurrent(transport, lease, account) && lease.sendEpoch === epoch && !gap?.superseded;
    const now = Math.max(Date.now(), (gap?.from ?? 0) + 1);
    const limit = gap ? Math.min(HISTORY_LIMIT, (Math.ceil((now - gap.from) / 1000) + 1) * 10) : HISTORY_LIMIT;
    const query = { broadcasterId, login, limit, ...(gap && { after: gap.from, before: now }) };
    // One notice per room: shown on the first failure, replaced by the history once a load succeeds.
    const noteUnavailable = (state) => {
      if (retry || (lease.historyNotice && state.messages[id]?.some((row) => row.id === lease.historyNotice)))
        return state;
      const notice = twitchNotice(id, HISTORY_UNAVAILABLE);
      lease.historyNotice = notice.id;
      return appendTwitchMessage(state, lease.room, notice);
    };
    let settled = false;
    if (gap) {
      // The main process still owns consent for the request. The setting only controls the pending label.
      void globalThis.window?.app?.store?.get?.("twitch")?.then((settings) => {
        if (settings?.recentMessages === true && !settled && current()) {
          set((state) => editGapNotice(state, id, gap.noticeId, GAP_CHECKING_HISTORY, true) ?? state);
        }
      }, () => {});
    }
    return transport.bridge.history(query).then(
      (result) => {
        settled = true;
        if (!current()) return;
        if (!gap) {
          if (!result?.ok && !QUIET_HISTORY.has(result?.reason))
            hydrateFailed(transport, lease, revision, "history", result?.reason ?? "failed");
          else if (lease.hydration === revision) lease.retry.failed.delete("history");
        }
        set((state) => {
          if (state.twitchStates[id]?.state === "disconnected") return state;
          if (!result?.ok) {
            if (gap) {
              const content = result?.reason === "disabled" ? GAP_MAY_BE_INCOMPLETE : GAP_HISTORY_UNAVAILABLE;
              return editGapNotice(state, id, gap.noticeId, content) ?? state;
            }
            if (QUIET_HISTORY.has(result?.reason)) return state;
            return noteUnavailable(state);
          }
          const rows = [];
          for (const event of result.events) {
            const normalized = normalizeTwitchNotification(event, id, state);
            const row = normalized && transport.moderation.accept(state, normalized);
            if (row) rows.push({ ...row, isRead: true, is_old: true });
          }
          let next = state;
          const apply = (change) => {
            if (change && change !== next) next = { ...next, ...change };
          };
          if (!gap && lease.historyNotice) {
            apply(removeNotice(next, id, lease.historyNotice));
            lease.historyNotice = undefined;
          }
          const { patch, added } = mergeTwitchHistory(next, lease.room, rows);
          apply(patch);
          if (gap) {
            const incomplete = result.incomplete || result.truncated;
            if (!incomplete && lease.gap === gap) lease.gap = null;
            apply(added || incomplete
              ? editGapNotice(next, id, gap.noticeId, restoredNotice(added, incomplete))
              : removeNotice(next, id, gap.noticeId));
          } else if (result.incomplete) {
            apply(appendTwitchMessage(next, lease.room, twitchNotice(id, "Twitch chat history may be incomplete.")));
          }
          return next.messages === state.messages ? state : { messages: next.messages };
        });
      },
      (error) => {
        settled = true;
        if (!current()) return;
        if (!gap) hydrateFailed(transport, lease, revision, "history", rejectionCode(error));
        set((state) => {
          if (state.twitchStates[id]?.state === "disconnected") return state;
          if (gap) return editGapNotice(state, id, gap.noticeId, GAP_HISTORY_UNAVAILABLE) ?? state;
          return noteUnavailable(state);
        });
      },
    ).catch(() => {});
  }

  function loadChatSettings(transport, lease) {
    const account = transport.account;
    const revision = ++lease.settingsRevision;
    const { id, broadcasterId } = lease.room;
    return transport.bridge.chatSettings(broadcasterId).then(
      (settings) => {
        if (settings && isCurrent(transport, lease, account) && lease.settingsRevision === revision) {
          set((state) => ({ twitchChatSettings: { ...state.twitchChatSettings, [id]: settings } }));
        }
      },
      () => {},
    );
  }

  function applyOverlay(transport, lease, message) {
    const id = lease.room.id;
    const key = message.type.startsWith("channel.poll.") ? "pollDetails" : "predictionDetails";
    const previous = lease.overlays[key];
    const update = twitchOverlay(message, previous);
    if (!update) return;
    clearTimeout(previous?.timer);
    const overlay = update.marker;
    lease.overlays[key] = overlay;
    set((state) => patchOverlay(state, id, key, update.details));
    if (update.expiresIn != null) {
      const account = transport.account;
      overlay.timer = setTimeout(() => {
        if (isCurrent(transport, lease, account) && lease.overlays[key] === overlay) {
          overlay.expired = true;
          set((state) => patchOverlay(state, id, key, null));
        }
      }, update.expiresIn);
    }
  }

  // A new room hydration invalidates any outstanding 7TV refresh, but not the native emote list.
  function shared(transport, lease, source, run) {
    const account = transport.account;
    const hydration = source === "7tv" ? lease.hydration : undefined;
    const joined = lease.loads[source];
    if (joined && joined.account === account && joined.hydration === hydration) return joined.promise;
    const load = { account, hydration };
    lease.loads[source] = load;
    load.promise = run(account).finally(() => {
      if (lease.loads[source] === load) delete lease.loads[source];
    });
    return load.promise;
  }

  // The room's own Twitch emotes: cached for the session, shared by the drawer and suggestions. A failure keeps
  // the last successful list. An explicit refresh re-reads the global set (`fresh`).
  function fetchNative(transport, lease, fresh = false) {
    const id = lease.room.id;
    return shared(transport, lease, "native", async (account) => {
      set((state) => {
        const entry = state.twitchEmotes[id];
        return { twitchEmotes: { ...state.twitchEmotes, [id]: { list: entry?.list ?? null, loading: true, failed: false } } };
      });
      let list;
      try {
        const result = await transport.bridge.emotes(lease.room.broadcasterId, fresh);
        list = Array.isArray(result) ? result : [];
      } catch {
        list = null;
      }
      if (!isCurrent(transport, lease, account)) return { ok: false, reason: "stale" };
      set((state) => {
        const entry = state.twitchEmotes[id];
        const next = list
          ? { list, loading: false, failed: false }
          : { list: entry?.list ?? null, loading: false, failed: true };
        return { twitchEmotes: { ...state.twitchEmotes, [id]: next } };
      });
      return list ? { ok: true } : { ok: false, reason: "failed" };
    });
  }

  // Replaces only this room's 7TV sets. Anything that changed them while the request was out (live 7TV events, a
  // re-hydration) wins: the response is dropped rather than overwriting newer data. A passive hydrate load that
  // resolves while this request is out defers to it, so a passive result cannot supersede an explicit refresh;
  // the passive result is retained and applied instead if this refresh fails.
  function fetchStv(transport, lease) {
    const id = lease.room.id;
    return shared(transport, lease, "7tv", async (account) => {
      const before = get().twitchStvEmotes[id];
      const version = lease.stvVersion;
      let produced;
      try {
        produced = await transport.stv.getChannelEmotesResult(lease.room.broadcasterId, "twitch");
      } catch {
        produced = { emotes: [], failed: true };
      }
      if (!isCurrent(transport, lease, account)) return { ok: false, reason: "stale" };
      if (lease.stvVersion !== version || get().twitchStvEmotes[id] !== before)
        return { ok: false, reason: "superseded" };
      const sets = Array.isArray(produced?.emotes) ? produced.emotes : [];
      const failed = produced?.failed === true || !Array.isArray(produced?.emotes);
      // A partial result only seeds a room that has nothing; it never replaces sets that worked.
      const apply = !failed || (!before?.length && sets.length > 0);
      if (apply) {
        lease.stvVersion++;
        // A passive read waiting on this refresh may replace its partial result with a complete one.
        if (failed) lease.loads["7tv"].seed = sets;
        set((state) => ({ twitchStvEmotes: { ...state.twitchStvEmotes, [id]: sets } }));
      }
      return failed ? { ok: false, reason: "failed" } : { ok: true };
    });
  }

  function hydrate(transport, lease) {
    cancelHydrateRetry(lease);
    const revision = ++lease.hydration;
    lease.stvVersion++;
    loadParts(transport, lease, revision, HYDRATE_PARTS);
  }

  // Loads the given hydrate parts for one hydration `revision`; a failed part is recorded for retry.
  function loadParts(transport, lease, revision, parts, retry = false) {
    const account = transport.account;
    const { broadcasterId, id } = lease.room;
    const current = () => isCurrent(transport, lease, account) && lease.hydration === revision;
    const fail = (part, code) => {
      if (current()) hydrateFailed(transport, lease, revision, part, code);
    };
    // History waits for the lookup so a renamed channel is requested by its current login.
    const lookup = parts.has("resolve")
      ? transport.bridge.resolve({ id: broadcasterId }).then(
          (resolved) => {
            if (current() && resolved?.id === broadcasterId) set((state) => patchRoomMetadata(state, id, resolved));
          },
          (error) => fail("resolve", rejectionCode(error)),
        )
      : Promise.resolve();
    if (parts.has("history")) {
      void lookup.then(() => {
        if (current()) loadHistory(transport, lease, null, retry);
      });
    }
    if (parts.has("badges")) {
      void transport.bridge.badges(broadcasterId).then(
        (badges) => {
          if (current()) set((state) => ({ twitchBadges: { ...state.twitchBadges, [id]: badges } }));
        },
        (error) => fail("badges", rejectionCode(error)),
      );
    }
    // 7TV global and channel sets for the Twitch account, as Kick rooms keep theirs in `channel7TVEmotes`.
    // Hydrate loads share one global read per signed-in session through the scope, like Kick's initial
    // load; an explicit refresh fetches fresh sets and never joins the scope. A passive load defers to an
    // explicit refresh in flight instead of fetching a second copy that could land first and supersede it;
    // the refresh's failure still feeds the retry backoff.
    if (parts.has("stv") && typeof transport.stv?.getChannelEmotesResult === "function") {
      const before = get().twitchStvEmotes[id];
      // `seed` is the partial result a failed refresh put in an empty room. Any other change to the sets wins.
      const settle = (produced, code, seed) => {
        const held = get().twitchStvEmotes[id];
        if (!current() || (held !== before && (!seed || held !== seed))) return;
        const sets = Array.isArray(produced?.emotes) ? produced.emotes : [];
        const failed = produced?.failed === true || !Array.isArray(produced?.emotes);
        // A partial result only seeds a room that has nothing; it never replaces sets that worked.
        if (!failed || (!held?.length && sets.length > 0))
          set((state) => ({ twitchStvEmotes: { ...state.twitchStvEmotes, [id]: sets } }));
        if (failed) fail("stv", code);
      };
      const refreshInFlight = () => {
        const refresh = lease.loads["7tv"];
        return refresh?.account === account && refresh.hydration === revision ? refresh : null;
      };
      // An overlapping explicit refresh wins if it succeeds. If it fails, this result still counts.
      const finish = (produced, code) => {
        const refresh = refreshInFlight();
        if (!refresh) return settle(produced, code);
        void refresh.promise.then(({ reason }) => {
          if (reason === "failed") settle(produced, code, refresh.seed);
        });
      };
      if (refreshInFlight()) finish(null, "failed");
      else
        void transport.stv.getChannelEmotesResult(broadcasterId, "twitch", transport.stvScope).then(
          (produced) => finish(produced, "failed"),
          (error) => finish(null, rejectionCode(error)),
        );
    }
  }

  // Reconnect recovery for many rooms at once: at most RECOVERY_MAX history/settings
  // requests in flight, visible rooms first, a room that was removed or disconnected
  // again is dropped before it starts, and a requeue never duplicates a room already
  // waiting or running.
  function visibleRoomIds() {
    const state = get();
    const visible = new Set([state.currentChatroomId, ...(state.splitPaneChatrooms ?? [])].filter((id) => id != null));
    for (const pair of state.pairs ?? []) if (visible.has(pair.kickId)) visible.add(pair.twitchId);
    return visible;
  }

  function pumpRecovery(transport) {
    const recovery = transport.recovery;
    while (recovery.active.size < RECOVERY_MAX && recovery.queue.length) {
      // Visible rooms first, then the rest in arrival order.
      const visible = visibleRoomIds();
      const index = recovery.queue.findIndex((entry) => visible.has(entry.lease.room.id));
      const [entry] = recovery.queue.splice(index === -1 ? 0 : index, 1);
      recovery.active.add(entry.lease);
      void restoreRoom(transport, entry.lease, entry.gap, entry.epoch).finally(() => {
        recovery.active.delete(entry.lease);
        pumpRecovery(transport);
      });
    }
  }

  function scheduleRestore(transport, lease, gap) {
    if (!isCurrent(transport, lease, transport.account)) return;
    const recovery = transport.recovery;
    // A newer gap supersedes an older queued restore for the same room; a restore
    // already running keeps its slot and the newer one starts as soon as a slot frees.
    const queued = recovery.queue.find((entry) => entry.lease === lease);
    if (queued) {
      // Connecting again without a new gap must not lose the one still waiting to be filled.
      queued.gap = gap ?? (queued.gap === lease.gap ? queued.gap : null);
      queued.epoch = lease.sendEpoch;
    } else recovery.queue.push({ lease, gap, epoch: lease.sendEpoch });
    pumpRecovery(transport);
  }

  // Restores one room after it connects: chat settings, plus the missed history when there was a gap, holding the
  // slot until both settle. A room that went away or disconnected again is dropped.
  async function restoreRoom(transport, lease, gap, epoch) {
    const account = transport.account;
    if (!isCurrent(transport, lease, account) || lease.sendEpoch !== epoch) return;
    if (gap && lease.gap !== gap) return;
    const settings = loadChatSettings(transport, lease);
    await Promise.allSettled([settings, gap && loadHistory(transport, lease, gap)]);
  }

  function onEvent(transport, message) {
    if (active !== transport || !transport.account) return;
    if (message.kind === "history") {
      for (const lease of transport.rooms.values()) loadHistory(transport, lease);
      return;
    }
    const roomId = twitchId(message.broadcasterId);
    const lease = transport.rooms.get(roomId);
    if (!lease) return;

    if (message.kind === "state") {
      let notice;
      let gapStatus;
      if (message.state === "disconnected") {
        lease.sendEpoch++;
        lease.settingsRevision++;
        lease.gap = null;
        lease.liveAt = undefined;
        lease.events = createTwitchRoomEvents();
        resetOverlayTimers(lease);
      } else if (message.gap) {
        const previous = lease.gap;
        if (!previous || previous.backfillStarted) {
          // A reconnect without live chat or complete backfill doesn't end the gap. Reuse its warning and
          // restart history from the same boundary so the earlier request can't mark the larger gap covered.
          if (previous) previous.superseded = true;
          if (!previous || !get().messages[roomId]?.some((row) => row.id === previous.noticeId)) {
            notice = twitchNotice(roomId, GAP_RECONNECTING);
            notice.gapPending = true;
          }
          lease.gap = {
            from: previous?.from ?? lease.liveAt ?? Date.now(),
            noticeId: notice?.id ?? previous.noticeId,
          };
        }
        gapStatus = GAP_RECONNECTING;
      } else if (message.state === "failed" && lease.gap) {
        const { from, noticeId, backfillStarted } = lease.gap;
        if (backfillStarted) {
          lease.gap.superseded = true;
          lease.gap = { from, noticeId };
        }
        gapStatus = GAP_RECONNECT_FAILED;
      } else if ((message.state === "connecting" || message.state === "reconnecting") &&
        lease.gap && !lease.gap.backfillStarted) {
        gapStatus = GAP_RECONNECTING;
      } else if (message.state === "connected") {
        lease.liveAt = Date.now();
        const gap = lease.gap;
        const needsBackfill = gap && !gap.backfillStarted;
        if (get().twitchStates[roomId]?.state !== "connected") noteNetworkRecovered();
        if (needsBackfill || get().twitchStates[roomId]?.state !== "connected") {
          if (needsBackfill) gap.backfillStarted = true;
          scheduleRestore(transport, lease, needsBackfill ? gap : null);
        }
      }
      set((state) => {
        const patch = {
          twitchStates: { ...state.twitchStates, [roomId]: message },
          ...(message.state === "disconnected" && {
            ...omitTwitchRoomData(state, new Set([roomId]), { keepConnection: true, keepDrafts: true }),
            ...clearOverlays(state, roomId),
          }),
        };
        if (notice) Object.assign(patch, appendTwitchMessage(state, lease.room, notice));
        else if (gapStatus)
          Object.assign(patch, editGapNotice(state, roomId, lease.gap.noticeId, gapStatus, gapStatus === GAP_RECONNECTING));
        return patch;
      });
      return;
    }

    if (message.kind === "stream") {
      if (typeof message.live !== "boolean") return;
      const before = get();
      const previousRoom = before.chatrooms.find((entry) => entry.id === roomId);
      set((state) => {
        const room = state.chatrooms.find((entry) => entry.id === roomId);
        if (!room) return state;
        const live = message.live;
        // Offline rooms keep their last title and show no viewer count, as on resolve.
        const next = live ? { live, title: message.title ?? room.title, viewers: message.viewers } : { live };
        if (Object.entries(next).every(([key, value]) => room[key] === value) && (live || room.viewers === undefined)) {
          return state;
        }
        const chatrooms = state.chatrooms.map((entry) => {
          if (entry !== room) return entry;
          const patched = { ...entry, ...next };
          if (!live) delete patched.viewers;
          return patched;
        });
        // Only a change from a known status is an event; the first report just fills in the room.
        if (typeof room.live !== "boolean" || room.live === live) return { chatrooms };
        const row = twitchNotice(roomId, live ? "Stream started" : "Stream ended");
        row.notice = { type: live ? "stream_live" : "stream_end", shared: false, system: "", text: "" };
        if (live && next.title) row.notice.title = next.title;
        return { chatrooms, ...appendTwitchMessage({ ...state, chatrooms }, lease.room, row) };
      });
      if (message.live && previousRoom) {
        announceWentLive({
          previousRoom,
          livestream: { id: message.streamId, created_at: message.startedAt, session_title: message.title },
          announced: announcedStreams,
          partnerLive: isPartnerLive(before, roomId),
        }).catch((error) => console.error("[LiveNotification]: Failed to announce Twitch stream:", error));
      }
      return;
    }

    if (message.kind !== "notification" || get().twitchStates[roomId]?.state === "disconnected") return;
    lease.liveAt = Date.now();
    if (message.type === "channel.chat_settings.update") {
      lease.settingsRevision++;
      set((state) => ({ twitchChatSettings: { ...state.twitchChatSettings, [roomId]: message.event } }));
      return;
    }
    if (message.type.startsWith("channel.poll.") || message.type.startsWith("channel.prediction.")) {
      applyOverlay(transport, lease, message);
      return;
    }
    // Set inside the update below, once the row is known to be new, visible to moderation and alert-worthy.
    let sound = false;
    set((state) => {
      if (message.type !== "channel.chat.message" && message.type !== "channel.chat.notification") {
        const moderated = transport.moderation.event(state, roomId, message);
        if (moderated === state) return lease.events.event(state, lease.room, message);
        const context = { ...state, ...moderated };
        const updated = lease.events.event(context, lease.room, message);
        return updated === context ? moderated : { ...moderated, ...updated };
      }
      const rows = state.messages[roomId];
      const index = rows?.findIndex((row) => row.id === message.event?.message_id) ?? -1;
      const existing = index === -1 ? null : rows[index];
      if (existing && !existing.awaitingEcho) return state;
      const normalized = normalizeTwitchNotification(message, roomId, state);
      if (!normalized) return state;
      const row = transport.moderation.accept(state, normalized);
      if (!row) return state;
      if (row.type !== "system" && lease.gap?.backfillStarted) lease.gap = null;
      lease.events.applyRewardTitle(row);
      if (existing) {
        const next = rows.slice();
        next[index] = { ...row, arrival: existing.arrival, isRead: existing.isRead, state: "sent" };
        return replaceRows(state, roomId, next);
      }
      // Twitch sends one sub_gift per recipient after a community gift; list them on that gift's row instead.
      const giftId = row.notice?.communityGiftId;
      const giftIndex = giftId ? (rows?.findLastIndex((entry) => entry.notice?.giftId === giftId) ?? -1) : -1;
      if (giftIndex !== -1) {
        const gift = rows[giftIndex];
        const next = rows.slice();
        next[giftIndex] = {
          ...gift,
          notice: { ...gift.notice, recipients: [...gift.notice.recipients, row.notice.recipient].filter(Boolean) },
        };
        return replaceRows(state, roomId, next);
      }
      // Alert entries and sounds follow Kick: the master switch, and only for fresh live rows (never history or
      // replays). The background highlight has its own setting, so the account mention flag does not depend on this.
      const settings = transport.notifications;
      const fresh = Date.now() - Date.parse(row.created_at) <= ALERT_MAX_AGE_MS;
      const alertable = settings?.enabled === true && fresh;
      const match = twitchMentionType(row, state.twitchStatus.account, alertable ? settings.phrases : null);
      if (match === "reply" || match === "mention") row.isMention = true;
      const mentionType = alertable ? match : null;
      sound = !!mentionType && settings.sound === true && !hasSharedCopy(state, row);
      // The visible copy can arrive before the approval notification.
      const held = message.type === "channel.chat.message" && message.event.chatter_user_id === transport.account.id
        ? (rows?.findIndex((entry) => entry.id === `twitch-hold:${row.id}`) ?? -1)
        : -1;
      const context = held === -1 ? state : { ...state, ...replaceRows(state, roomId, rows.filter((_, i) => i !== held)) };
      return appendTwitchMessage(context, lease.room, row, mentionType);
    });
    if (sound) {
      playNotificationAudio(transport.notifications).catch((error) =>
        console.error("[Notifications]: Error playing notification sound:", error),
      );
    }
  }

  // The chat window filters and stores the mutes. Main relays the active account's snapshot to Settings.
  function publishMuted(transport, users) {
    void Promise.resolve(transport.bridge.publishMuted?.({ accountId: transport.account.id, users })).catch(() => {});
  }

  function updateMuted(transport, changed) {
    const users = changed ? transport.moderation.mutedUsers() : get().twitchMutedUsers;
    if (changed) {
      saveTwitchMutes(transport.account.id, users);
      set({ twitchMutedUsers: users });
    }
    publishMuted(transport, users);
  }

  return {
    twitchStatus: initialStatus,
    twitchMutedUsers: [],
    twitchStates: {},
    twitchChatSettings: {},
    twitchBadges: {},
    twitchStvEmotes: {},
    // Room id -> { list, loading, failed } for the room's own Twitch emotes, for this session only.
    twitchEmotes: {},

    // Lazy native load (focus, opening the drawer): a cached list is reused, a failure or nothing yet is fetched.
    async loadTwitchEmotes(roomId) {
      const transport = active;
      const lease = transport?.rooms.get(roomId);
      if (!lease || !transport.account) return { ok: false, reason: "unauthenticated" };
      if (get().twitchEmotes[roomId]?.list) return { ok: true };
      return fetchNative(transport, lease);
    },

    // Explicit refresh of one room's emotes from `source` ("native" or "7tv"); always refetches.
    async refreshTwitchEmotes(roomId, source = "native") {
      const transport = active;
      const lease = transport?.rooms.get(roomId);
      if (!lease || !transport.account) return { ok: false, reason: "unauthenticated" };
      if (source === "native") return fetchNative(transport, lease, true);
      if (source !== "7tv" || typeof transport.stv?.getChannelEmotesResult !== "function")
        return { ok: false, reason: "unavailable" };
      return fetchStv(transport, lease);
    },

    // `stv` is the optional 7TV bridge (`window.app.stv`); without it Twitch rooms load no 7TV emotes.
    _startTwitch(subscribe, bridge, stv = null) {
      if (active) return active.stop;
      const transport = {
        bridge,
        stv,
        rooms: new Map(),
        account: null,
        moderation: createTwitchModeration(),
        notifications: undefined,
        recovery: { queue: [], active: new Set() },
        stvScope: undefined,
        stvScopeOpened: false,
      };
      // One 7TV global loader per signed-in session: hydrate loads for every room share it,
      // and a switch opens a fresh one so a new account never reads another's global sets.
      const openStvScope = () => {
        const begin = stv?.begin7tvGlobalEmoteScope;
        if (typeof begin !== "function") return;
        transport.stvScope = begin.call(stv);
        transport.stvScopeOpened = true;
      };
      const closeStvScope = () => {
        const end = stv?.end7tvGlobalEmoteScope;
        if (transport.stvScopeOpened && typeof end === "function") end.call(stv, transport.stvScope);
        transport.stvScope = undefined;
        transport.stvScopeOpened = false;
      };
      active = transport;
      const stopNotifications = mirrorNotifications(transport, globalThis.window?.app?.store);

      let version = 0;
      const onStatus = (status) => {
        if (active !== transport) return;
        version++;
        const accountId = status.account?.id ?? null;
        if ((transport.account?.id ?? null) === accountId) {
          if (get().twitchStatus.elevated && !status.elevated) {
            for (const lease of transport.rooms.values()) resetOverlayTimers(lease);
            set((state) => ({ ...clearOverlays(state), twitchStatus: status }));
          } else {
            set({ twitchStatus: status });
          }
          return;
        }
        closeStvScope();
        transport.account = accountId === null ? null : { id: accountId };
        transport.moderation = createTwitchModeration(accountId === null ? [] : readTwitchMutes(accountId));
        transport.recovery.queue.length = 0;
        for (const lease of transport.rooms.values()) {
          cancelHydrateRetry(lease);
          lease.gap = null;
          lease.liveAt = undefined;
          lease.events = createTwitchRoomEvents();
          resetOverlayTimers(lease);
        }
        const users = transport.moderation.mutedUsers();
        set((state) => ({
          ...omitTwitchRoomData(state),
          chatrooms: forgetStreams(clearOverlays(state).chatrooms ?? state.chatrooms),
          twitchStatus: status,
          twitchMutedUsers: users,
        }));
        if (!transport.account) return;
        openStvScope();
        publishMuted(transport, users);
        for (const lease of transport.rooms.values()) hydrate(transport, lease);
        // Connection states that arrived before the account was known were dropped; resending the rooms makes
        // main re-announce each room's current state.
        if (transport.rooms.size)
          void bridge.setRooms([...transport.rooms.values()].map((lease) => lease.room.broadcasterId)).catch(() => {});
      };

      const offStatus = bridge.onStatus(onStatus);
      const offEvent = bridge.onEvent((event) => onEvent(transport, event));
      // Settings asked to unmute someone; main already checked the request against the signed-in account.
      const offUnmute = bridge.onUnmuteRequest?.(({ accountId, userId }) => {
        if (active === transport && transport.account?.id === accountId) get().unmuteTwitchUser(twitchId(userId));
      });
      const statusVersion = version;
      void bridge.status().then(
        (status) => {
          if (version === statusVersion) onStatus(status);
        },
        () => {},
      );

      let lastRooms;
      const syncRooms = ({ chatrooms }) => {
        if (chatrooms === lastRooms) return;
        const initial = lastRooms === undefined;
        lastRooms = chatrooms;
        const desired = new Map();
        for (const room of chatrooms) if (room.platform === "twitch") desired.set(room.id, room);
        const removed = new Set();
        for (const [id, lease] of transport.rooms) {
          if (desired.has(id)) continue;
          resetOverlayTimers(lease);
          cancelHydrateRetry(lease);
          transport.recovery.queue = transport.recovery.queue.filter((entry) => entry.lease !== lease);
          transport.rooms.delete(id);
          removed.add(id);
        }
        const added = [];
        for (const [id, room] of desired) {
          const lease = transport.rooms.get(id);
          if (lease) {
            lease.room = room;
          } else {
            const next = {
              room, hydration: 0, stvVersion: 0, loads: {}, sendEpoch: 0, settingsRevision: 0,
              events: createTwitchRoomEvents(), overlays: {},
              retry: { failed: new Set(), timer: undefined, attempt: 0 },
            };
            transport.rooms.set(id, next);
            added.push(next);
          }
        }
        if (removed.size)
          set((state) => {
            const patch = omitTwitchRoomData(state, removed);
            return Object.keys(patch).length ? patch : state;
          });
        if (initial || removed.size || added.length) {
          void bridge.setRooms([...desired.values()].map((room) => room.broadcasterId)).catch(() => {});
        }
        if (transport.account) for (const lease of added) hydrate(transport, lease);
      };
      const offStore = subscribe(syncRooms);
      syncRooms(get());
      const onOnline = () => retryAllHydrations(transport);
      globalThis.window?.addEventListener?.("online", onOnline);
      transport.stop = () => {
        if (active !== transport) return;
        active = undefined;
        globalThis.window?.removeEventListener?.("online", onOnline);
        offStatus();
        offEvent();
        offUnmute?.();
        offStore();
        stopNotifications();
        closeStvScope();
        transport.recovery.queue.length = 0;
        for (const lease of transport.rooms.values()) {
          resetOverlayTimers(lease);
          cancelHydrateRetry(lease);
        }
        set((state) => ({ ...omitTwitchRoomData(state), ...clearOverlays(state), twitchStatus: initialStatus, twitchMutedUsers: [] }));
      };
      return transport.stop;
    },

    retryTwitchConnection(roomId) {
      const transport = active;
      const lease = transport?.rooms.get(roomId);
      if (!lease || !transport.account) return;
      hydrate(transport, lease);
      return transport.bridge.retry(lease.room.broadcasterId).catch(() => {});
    },

    muteTwitchUser(userId, username) {
      const transport = active;
      if (!transport?.account || !isTwitchId(userId) || userId === twitchId(transport.account.id)) return false;
      if (transport.moderation.isMuted(userId)) return true;
      // A card can outlive the sender's rows, for example when it unmutes and mutes them again.
      const name = username || twitchSenderName(get(), userId);
      set((state) => transport.moderation.mute(state, userId, name));
      updateMuted(transport, true);
      return true;
    },

    // Rows hidden by the mute stay hidden; only what arrives afterwards is shown. Always publishes, so a request for
    // someone already unmuted is answered by the same list.
    unmuteTwitchUser(userId) {
      const transport = active;
      if (!transport?.account || !isTwitchId(userId)) return false;
      updateMuted(transport, transport.moderation.unmute(userId));
      return true;
    },

    // Sends a failed row again with its text and reply target, and the new pending row takes its place. A row that
    // is not `failed` is left alone: an `uncertain` one may already have been delivered. Never called automatically.
    async retryTwitchMessage(roomId, messageId) {
      const failed = get().messages[roomId]?.find(
        (row) => row.id === messageId && row.platform === "twitch" && row.state === "failed",
      );
      if (!failed) return { ok: false, reason: "not_failed" };
      const parentId = failed.reply?.parent_message_id;
      const reply = parentId ? { platform: "twitch", chatroom_id: roomId, id: parentId } : null;
      const result = await get().sendTwitch(roomId, failed.content, reply, failed.id);
      // A send refused before it was staged leaves the row failed; show why, as the composer does.
      if (!result.ok) {
        set((state) => {
          const rows = state.messages[roomId];
          const index = rows?.findIndex((row) => row.id === messageId && row.state === "failed") ?? -1;
          if (index === -1 || rows[index].failureReason === result.reason) return state;
          const next = rows.slice();
          next[index] = { ...rows[index], failureReason: result.reason };
          return replaceRows(state, roomId, next);
        });
      }
      return result;
    },

    // `replacing` is the ID of a failed row of this room that the new pending row takes the place of.
    async sendTwitch(roomId, text, replyMessage = null, replacing = null) {
      const transport = active;
      const lease = transport?.rooms.get(roomId);
      const account = transport?.account;
      if (!lease || !account) return { ok: false, reason: "unauthenticated" };
      if (typeof text !== "string" || !text.trim()) return { ok: false, reason: "empty" };
      if (text.length > 500) {
        let count = 0;
        for (let offset = 0; offset < text.length; offset++) {
          if (++count > 500) return { ok: false, reason: "too_long" };
          if (text.codePointAt(offset) > 0xffff) offset++;
        }
      }
      const state = get();
      const parent =
        replyMessage?.platform === "twitch" && replyMessage.chatroom_id === roomId
          ? state.messages[roomId]?.find(
              (row) => row.id === replyMessage.id && !row.deleted && row.type !== "system" && (!row.state || row.state === "sent"),
            )
          : null;
      if (replyMessage && !parent) return { ok: false, reason: "reply_unavailable" };

      const pending = stageTwitchMessage(roomId, state.twitchStatus.account, text, parent);
      const epoch = lease.sendEpoch;
      set((state) => {
        const rows = state.messages[roomId];
        const base = replacing && rows?.some((row) => row.id === replacing && row.state === "failed")
          ? { ...state, ...replaceRows(state, roomId, rows.filter((row) => row.id !== replacing)) }
          : state;
        return appendTwitchMessage(base, lease.room, pending);
      });
      let result;
      try {
        result = await transport.bridge.send({
          broadcasterId: lease.room.broadcasterId,
          accountId: account.id,
          text,
          ...(parent && { replyId: parent.id }),
        });
      } catch {
        result = { ok: false, reason: "network", uncertain: true };
      }
      if (!isCurrent(transport, lease, account)) return changedAccount();
      if (lease.sendEpoch !== epoch) return result;
      set((state) => {
        const rows = state.messages[roomId];
        const index = rows?.findIndex((row) => row.id === pending.id) ?? -1;
        if (index === -1) return state;
        const next = rows.slice();
        if (result.ok) {
          const otherIndex = rows.findIndex((row) => row.id === result.messageId);
          const row =
            otherIndex === -1 ? { ...rows[index], id: result.messageId, awaitingEcho: true } : rows[otherIndex];
          const confirmed = transport.moderation.accept(state, row);
          if (confirmed) next[index] = { ...confirmed, arrival: pending.arrival, isRead: true, state: "sent" };
          else next.splice(index, 1);
          if (otherIndex !== -1) next.splice(otherIndex - (!confirmed && index < otherIndex ? 1 : 0), 1);
        } else {
          next[index] = {
            ...rows[index],
            state: result.uncertain ? "uncertain" : "failed",
            failureReason: result.reason,
          };
        }
        return replaceRows(state, roomId, next);
      });
      return result;
    },
  };
}

export function startTwitch(useChatStore) {
  const bridge = globalThis.window?.app?.twitch;
  if (!bridge) return () => {};
  return useChatStore.getState()._startTwitch(useChatStore.subscribe, bridge, globalThis.window.app.stv ?? null);
}

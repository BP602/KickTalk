import { createTwitchAuth } from "./auth.js";
import { createHelix, validModerationAction } from "./helix.js";
import { createEventSub } from "./eventSub.js";
import { createRecentMessages, MAX_HISTORY_LIMIT } from "./recentMessages.js";
import { ROOM_LIMITS } from "../../../../utils/constants.js";

// Main-process IPC surface for Twitch. Credentials never leave main: handlers return only the public
// DTOs below. Which windows may call each method is decided by `authorize`, supplied by the host.

export const TWITCH_CHANNELS = Object.freeze({
  status: "twitch:status",
  login: "twitch:login",
  cancel: "twitch:cancel",
  logout: "twitch:logout",
  resolve: "twitch:resolve",
  badges: "twitch:badges",
  emotes: "twitch:emotes",
  send: "twitch:send",
  setRooms: "twitch:setRooms",
  retry: "twitch:retry",
  chatSettings: "twitch:chatSettings",
  elevated: "twitch:elevated",
  // "Moderation actions": the opt-in, the channels the account moderates (read and pushed), the actions themselves,
  // and the room's pinned message, which Twitch shows only to moderators.
  moderation: "twitch:moderation",
  moderated: "twitch:moderated",
  moderatedChanged: "twitch:moderatedChanged",
  moderate: "twitch:moderate",
  pinned: "twitch:pinned",
  history: "twitch:history",
  // Muted users of the signed-in account. The chat window hides their messages, so it publishes the list and carries
  // out unmute requests; Settings reads the list and asks. See `setMuted`.
  muted: "twitch:muted",
  mutedPublish: "twitch:mutedPublish",
  unmute: "twitch:unmute",
  mutedChanged: "twitch:mutedChanged",
  unmuteRequest: "twitch:unmuteRequest",
  statusChanged: "twitch:statusChanged",
  event: "twitch:event",
});

const ID = /^\d{1,20}$/;
const LOGIN = /^[a-zA-Z0-9_]{1,25}$/;
const MESSAGE_ID = /^[a-zA-Z0-9-]{1,64}$/;
const ERROR_CODE = /^[a-z_]{1,32}$/;
// The user's Twitch room limit is enforced when adding rooms; main enforces only the hard ceiling, so
// lowering the setting never rejects rooms that are already open.
const MAX_ROOMS = ROOM_LIMITS.twitch.max;
// Upper bounds on the relayed mute list; chat filtering itself is not limited by them.
const MAX_MUTED_USERS = 1000;
const MAX_MUTED_NAME = 64;
// The chat window answers an unmute request at once; this only bounds a wait on a window that is gone or stuck.
const UNMUTE_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_LENGTH = 500;
const MAX_MESSAGE_UNITS = MAX_MESSAGE_LENGTH * 2;
// Twitch chat carries no stream start/end events, and EventSub's stream.online/offline count against a 10-point
// cost budget for channels other than the user's own, so open rooms' live status comes from one Helix Streams
// request per interval.
const STREAM_POLL_MS = 60_000;
// Channels the account moderates change rarely; one Helix request per interval keeps moderator events current.
const MODERATED_REFRESH_MS = 15 * 60_000;

const invalid = () => new Error("invalid_twitch_request");
const isPlainObject = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const hasOnly = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

const errorCode = (error) =>
  typeof error?.code === "string" && ERROR_CODE.test(error.code) ? error.code : "twitch_failed";
// Renderers only ever see a stable code, never an upstream message, cause or token-bearing detail.
const sanitized = (error) => new Error(errorCode(error));

const withinMessageLimit = (text) => {
  if (text.length > MAX_MESSAGE_UNITS) return false;
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    if (++length > MAX_MESSAGE_LENGTH) return false;
    if (text.codePointAt(i) > 0xffff) i++;
  }
  return true;
};

const requireId = (value) => {
  if (typeof value !== "string" || !ID.test(value)) throw invalid();
  return value;
};
const isTime = (value) => value === undefined || (Number.isSafeInteger(value) && value > 0);

const requireMutedUsers = (value) => {
  if (!Array.isArray(value) || value.length > MAX_MUTED_USERS) throw invalid();
  const seen = new Set();
  const users = [];
  for (const user of value) {
    if (!isPlainObject(user) || !hasOnly(user, ["id", "username"])) throw invalid();
    requireId(user.id);
    if (typeof user.username !== "string" || !user.username || user.username.length > MAX_MUTED_NAME) throw invalid();
    if (seen.has(user.id)) continue;
    seen.add(user.id);
    users.push({ id: user.id, username: user.username });
  }
  return users;
};

// Wraps Helix for one EventSub generation. Once the signed-in account changes, the generation is stale:
// its pending subscriptions must not be created or removed with the replacement account's token, and
// Twitch drops a closed socket's subscriptions itself, so late removals are skipped. Concurrent removals
// of one subscription share a single request.
function scopeHelix({ helix, auth, accountId, isCurrent }) {
  const stale = () => !isCurrent() || auth.status().account?.id !== accountId;
  const removing = new Map();
  return {
    async subscribe(args) {
      if (stale()) throw Object.assign(new Error("account_changed"), { code: "account_changed", status: 409 });
      const id = await helix.subscribe(args);
      if (stale()) throw Object.assign(new Error("account_changed"), { code: "account_changed", status: 409 });
      return id;
    },
    unsubscribe(subscriptionId) {
      if (stale()) return Promise.resolve();
      const pending = removing.get(subscriptionId);
      if (pending) return pending;
      const request = Promise.resolve(helix.unsubscribe(subscriptionId)).finally(() => removing.delete(subscriptionId));
      removing.set(subscriptionId, request);
      return request;
    },
  };
}

export function registerTwitchIpc({
  ipcMain,
  authorize,
  getMainContents,
  getSettingsContents,
  authOptions,
  // Consent for the third-party history service lives in the persisted settings, never in a renderer request.
  historyEnabled = () => false,
  // Failure diagnostics (see services/twitchTelemetry.cjs). Handlers receive codes and counts only, and a
  // failing handler never changes what main does.
  telemetry = {},
  // Called when the signed-in account changes (sign-in, sign-out, or a swap),
  // never when login merely opens the browser. The host uses it to drop
  // per-account windows such as a user card.
  onAccountChanged = () => {},
  services = {},
}) {
  const makeAuth = services.createAuth ?? createTwitchAuth;
  const makeHelix = services.createHelix ?? createHelix;
  const makeEventSub = services.createEventSub ?? createEventSub;
  const recentMessages = (services.createRecentMessages ?? createRecentMessages)();

  let rooms = [];
  let generation = 0;
  let activeAccount = null;
  let eventSub = null;
  let disposed = false;
  let streamTimer = null;
  let streamPolling = false;
  // Failed Helix Streams polls in a row; only the first and the recovery are reported.
  let streamFailures = 0;
  // Per-room EventSub state and the last notification time, for the problem report.
  const roomStates = new Map();
  let lastNotificationAt = null;
  // Streamer and moderator events: the user's opt-in, and the channels the account moderates while it is on.
  let elevated = false;
  let moderated = new Set();
  // The user's opt-in to moderation actions. Like the elevated opt-in it needs the moderated channels, to know where
  // the account can moderate.
  let moderation = false;
  // The channels last read from Twitch for the account, shown to the chat window; a failed refresh keeps the last list.
  let moderatedSnapshot = { accountId: null, ids: [] };
  let moderatedTimer = null;
  // Bumped whenever pending moderated-channel results stop being valid: account swap, opt-out, dispose.
  let moderatedRun = 0;
  // Last live status sent per room; only changes are sent.
  const streamStates = new Map();

  const diagnose = (name, event) => {
    try {
      telemetry?.[name]?.(event);
    } catch {
      // Diagnostics must never change Twitch behavior.
    }
  };

  const live = (contents) => (contents && !contents.isDestroyed?.() ? contents : null);
  // Whether the window was trusted and sent to.
  const deliver = (contents, scope, channel, payload) => {
    const target = live(contents);
    if (!target) return false;
    try {
      authorize({ sender: target, senderFrame: target.mainFrame }, scope);
      target.send(channel, payload);
      return true;
    } catch {
      // A window that is closing or no longer showing a trusted page must not receive updates.
      return false;
    }
  };

  const sendEvent = (event) => deliver(getMainContents(), "main", TWITCH_CHANNELS.event, event);
  const sendStatus = (snapshot) => {
    const main = getMainContents();
    const settings = getSettingsContents();
    deliver(main, "main", TWITCH_CHANNELS.statusChanged, snapshot);
    if (settings && settings !== main) deliver(settings, "main+settings", TWITCH_CHANNELS.statusChanged, snapshot);
  };

  let auth = null;
  let helix = null;

  // The chat window stores mutes and filters chat; main only relays them. `muted` is
  // the list that window last published for the account it belonged to, shown to Settings only while that account is
  // still signed in. `mutedRevision` never goes back, so Settings can drop a reply that a newer list has overtaken.
  let muted = { accountId: null, users: [] };
  let mutedRevision = 0;
  // userId -> { accountId, promise, finish }: unmute requests sent to the chat window and not yet answered.
  const pendingUnmutes = new Map();

  const currentAccount = () => auth?.status().account?.id ?? null;
  const mutedSnapshot = () => {
    const accountId = currentAccount();
    return { revision: mutedRevision, accountId, users: muted.accountId === accountId ? muted.users : [] };
  };

  // An unmute is done once a published list no longer holds the user. `reason` is what a request still waiting on
  // another account's list reports.
  const setMuted = (accountId, users, reason = "account_changed") => {
    muted = { accountId, users };
    mutedRevision += 1;
    for (const [userId, request] of pendingUnmutes) {
      if (request.accountId !== accountId) request.finish({ ok: false, reason });
      else if (!users.some((user) => user.id === userId)) request.finish({ ok: true });
    }
    deliver(getSettingsContents(), "main+settings", TWITCH_CHANNELS.mutedChanged, mutedSnapshot());
  };

  const requestUnmute = (accountId, userId) => {
    const waiting = pendingUnmutes.get(userId);
    if (waiting) return waiting.promise;
    const request = { accountId };
    request.promise = new Promise((resolve) => {
      const timer = setTimeout(() => request.finish({ ok: false, reason: "timeout" }), UNMUTE_TIMEOUT_MS);
      timer.unref?.();
      request.finish = (result) => {
        clearTimeout(timer);
        pendingUnmutes.delete(userId);
        resolve(result);
      };
    });
    pendingUnmutes.set(userId, request);
    if (!deliver(getMainContents(), "main", TWITCH_CHANNELS.unmuteRequest, { accountId, userId })) {
      request.finish({ ok: false, reason: "unavailable" });
    }
    return request.promise;
  };

  const closeEventSub = () => {
    const old = eventSub;
    eventSub = null;
    try {
      old?.close();
    } catch {
      // The generation is already retired; nothing more to release.
    }
    return old;
  };

  const applyAccess = () => eventSub?.setAccess({ accountId: activeAccount, elevated, moderated });

  const wantsModerated = () => elevated || moderation;

  const setModeratedSnapshot = (accountId, ids) => {
    const { accountId: before, ids: known } = moderatedSnapshot;
    if (before === accountId && known.length === ids.length && known.every((id, index) => id === ids[index])) return;
    moderatedSnapshot = { accountId, ids };
    deliver(getMainContents(), "main", TWITCH_CHANNELS.moderatedChanged, moderatedSnapshot);
  };

  const resetModerated = () => {
    moderatedRun += 1;
    moderated = new Set();
    setModeratedSnapshot(null, []);
    clearInterval(moderatedTimer);
    moderatedTimer = null;
  };

  const refreshModerated = async () => {
    if (disposed || !wantsModerated() || !activeAccount) return;
    const run = ++moderatedRun;
    let ids;
    try {
      ids = new Set(await helix.moderatedChannels());
    } catch {
      // A failed read keeps the last list; sign-out, an account change and opting out reset it. The next interval asks again.
      return;
    }
    if (run !== moderatedRun) return;
    moderated = ids;
    setModeratedSnapshot(activeAccount, [...ids].sort());
    applyAccess();
  };

  const syncModerated = (refreshNow) => {
    if (disposed || !wantsModerated() || !activeAccount) return;
    if (!moderatedTimer) {
      moderatedTimer = setInterval(refreshModerated, MODERATED_REFRESH_MS);
      moderatedTimer.unref?.();
    }
    if (refreshNow) void refreshModerated();
  };

  // A fresh transport per signed-in account: a swap or logout retires the old socket entirely and
  // anything it still emits is dropped by the generation check.
  const ensureEventSub = () => {
    if (disposed || eventSub || !activeAccount || !rooms.length) return;
    const mine = generation;
    const transport = makeEventSub({
      helix: scopeHelix({ helix, auth, accountId: activeAccount, isCurrent: () => mine === generation && !disposed }),
      diagnose: (event) => {
        if (mine === generation && !disposed) diagnose("recordEventSubState", event);
      },
      emit: (event) => {
        if (mine !== generation || disposed) return;
        if (event.kind === "state") {
          if (event.state === "disconnected") roomStates.delete(event.broadcasterId);
          else roomStates.set(event.broadcasterId, event.state);
        } else if (event.kind === "notification") lastNotificationAt = Date.now();
        sendEvent(event);
      },
    });
    eventSub = transport;
    applyAccess();
    transport.setRooms(rooms);
  };

  const pollStreams = async () => {
    if (streamPolling || disposed || !activeAccount || !rooms.length) return;
    streamPolling = true;
    const mine = generation;
    try {
      const requested = rooms.slice();
      const streams = await helix.streams(requested);
      if (mine !== generation || disposed) return;
      if (streamFailures) {
        diagnose("recordStreamsPoll", { state: "recovered", consecutiveFailures: streamFailures, rooms: requested.length });
        streamFailures = 0;
      }
      // A room opened while the request was out was not asked about, so it is not offline; a closed one is gone.
      for (const broadcasterId of requested) {
        if (!rooms.includes(broadcasterId)) continue;
        const stream = streams.get(broadcasterId);
        const next = stream
          ? { live: true, title: stream.title, viewers: stream.viewers, streamId: stream.id, startedAt: stream.startedAt }
          : { live: false };
        const prev = streamStates.get(broadcasterId);
        if (
          prev &&
          prev.live === next.live &&
          prev.streamId === next.streamId &&
          prev.title === next.title &&
          prev.viewers === next.viewers
        ) {
          continue;
        }
        streamStates.set(broadcasterId, next);
        sendEvent({ kind: "stream", broadcasterId, ...next });
      }
    } catch (error) {
      // Rooms keep their last known status; the next interval asks again.
      if (mine === generation && !disposed && ++streamFailures === 1) {
        diagnose("recordStreamsPoll", { state: "failed", errorType: errorCode(error), consecutiveFailures: 1, rooms: rooms.length });
      }
    } finally {
      streamPolling = false;
    }
  };

  const syncStreamPoll = () => {
    for (const broadcasterId of streamStates.keys()) {
      if (!rooms.includes(broadcasterId)) streamStates.delete(broadcasterId);
    }
    const wanted = !disposed && !!activeAccount && rooms.length > 0;
    if (wanted && !streamTimer) {
      streamTimer = setInterval(pollStreams, STREAM_POLL_MS);
      streamTimer.unref?.();
    } else if (!wanted && streamTimer) {
      clearInterval(streamTimer);
      streamTimer = null;
    }
  };

  const swapAccount = (accountId) => {
    generation += 1;
    activeAccount = accountId;
    setMuted(null, []);
    resetModerated();
    streamStates.clear();
    streamFailures = 0;
    roomStates.clear();
    lastNotificationAt = null;
    syncStreamPoll();
    const hadTransport = closeEventSub() !== null && rooms.length > 0;
    if (hadTransport) {
      const reason = accountId ? "account_changed" : "signed_out";
      for (const broadcasterId of rooms) sendEvent({ kind: "state", broadcasterId, state: "disconnected", reason });
    }
    ensureEventSub();
  };

  const onStatus = (snapshot) => {
    if (disposed) return;
    sendStatus(snapshot);
    const accountId = snapshot?.account?.id ?? null;
    const wasWanted = wantsModerated();
    elevated = accountId !== null && snapshot?.elevated === true;
    moderation = accountId !== null && snapshot?.moderation === true;
    const changed = accountId !== activeAccount;
    if (!wantsModerated()) resetModerated();
    if (changed) {
      swapAccount(accountId);
      // Only an actual account change (login completing, logout, or a swap)
      // reaches here; opening the sign-in browser does not.
      onAccountChanged();
    } else applyAccess();
    syncModerated(changed || !wasWanted);
  };

  auth = makeAuth({
    ...authOptions,
    onChange: onStatus,
    onDiagnostic: (event) => diagnose("recordAuthState", event),
  });
  helix = makeHelix({ auth });
  const initial = auth.status();
  activeAccount = initial.account?.id ?? null;
  elevated = activeAccount !== null && initial.elevated === true;
  moderation = activeAccount !== null && initial.moderation === true;
  syncModerated(true);

  const guard =
    (scope, handler) =>
    async (event, ...args) => {
      authorize(event, scope);
      return handler(...args);
    };
  const handle = (channel, scope, handler) => ipcMain.handle(channel, guard(scope, handler));

  const authAction = (name) => async () => {
    try {
      const snapshot = await auth[name]();
      return isPlainObject(snapshot) ? snapshot : auth.status();
    } catch {
      return auth.status();
    }
  };

  handle(TWITCH_CHANNELS.status, "main+settings", () => auth.status());
  handle(TWITCH_CHANNELS.login, "main+settings", authAction("login"));
  handle(TWITCH_CHANNELS.cancel, "main+settings", authAction("cancel"));
  handle(TWITCH_CHANNELS.logout, "main+settings", authAction("logout"));
  const optIn = (method) => async (enabled) => {
    if (typeof enabled !== "boolean") throw invalid();
    try {
      const snapshot = await auth[method](enabled);
      return isPlainObject(snapshot) ? snapshot : auth.status();
    } catch {
      return auth.status();
    }
  };
  handle(TWITCH_CHANNELS.elevated, "main+settings", optIn("setElevated"));
  handle(TWITCH_CHANNELS.moderation, "main+settings", optIn("setModeration"));

  handle(TWITCH_CHANNELS.moderated, "main", () => moderatedSnapshot);

  // Why the signed-in account may not moderate `broadcasterId` as `accountId` from here, or null when it may try.
  // Twitch decides whether the account moderates the room; main only checks the opt-in, the account and that the
  // room is open.
  const moderationRefusal = (accountId, broadcasterId) => {
    const status = auth.status();
    if (!status.account) return "unauthenticated";
    if (status.account.id !== accountId) return "account_changed";
    if (status.moderation !== true) return "moderation_off";
    if (!rooms.includes(broadcasterId)) return "room_closed";
    return null;
  };

  // Delete, pin or unpin a message, or time out, ban or unban a user, in an open room as the signed-in account. The
  // chat window and the Twitch user card (through the chat window) both end up here.
  handle(TWITCH_CHANNELS.moderate, "main", async (payload) => {
    if (
      !isPlainObject(payload) ||
      !hasOnly(payload, ["accountId", "broadcasterId", "action", "userId", "messageId", "duration", "reason"])
    )
      throw invalid();
    const { accountId, broadcasterId, action, userId, messageId, duration, reason } = payload;
    requireId(accountId);
    requireId(broadcasterId);
    if (userId !== undefined) requireId(userId);
    if (!validModerationAction({ action, accountId, userId, messageId, duration, reason })) throw invalid();

    const refusal = moderationRefusal(accountId, broadcasterId);
    if (refusal) return { ok: false, reason: refusal };
    try {
      const result = await helix.moderate({ action, broadcasterId, accountId, userId, messageId, duration, reason });
      return result?.ok === true ? { ok: true } : { ok: false, reason: errorCode({ code: result?.reason }) };
    } catch {
      return { ok: false, reason: "uncertain" };
    }
  });

  // The message pinned in an open room, read as the signed-in moderator: `{ ok: true, pin }`, where `pin` is null
  // when none is pinned, or `{ ok: false, reason }`.
  handle(TWITCH_CHANNELS.pinned, "main", async (payload) => {
    if (!isPlainObject(payload) || !hasOnly(payload, ["accountId", "broadcasterId"])) throw invalid();
    const { accountId, broadcasterId } = payload;
    requireId(accountId);
    requireId(broadcasterId);

    const refusal = moderationRefusal(accountId, broadcasterId);
    if (refusal) return { ok: false, reason: refusal };
    try {
      return { ok: true, pin: await helix.pinned({ broadcasterId, accountId }) };
    } catch (error) {
      return { ok: false, reason: error?.code === "forbidden" ? "not_moderator" : errorCode(error) };
    }
  });

  handle(TWITCH_CHANNELS.chatSettings, "main", async (broadcasterId) => {
    requireId(broadcasterId);
    if (!rooms.includes(broadcasterId)) return null;
    try {
      return await helix.chatSettings(broadcasterId);
    } catch {
      return null;
    }
  });

  handle(TWITCH_CHANNELS.resolve, "main", async (query) => {
    if (!isPlainObject(query) || !hasOnly(query, ["id", "login", "identityOnly"])) throw invalid();
    if ("identityOnly" in query && typeof query.identityOnly !== "boolean") throw invalid();
    const hasId = query.id !== undefined;
    const hasLogin = query.login !== undefined;
    if (hasId === hasLogin) throw invalid();
    if (hasLogin && (typeof query.login !== "string" || !LOGIN.test(query.login))) throw invalid();
    const lookup = hasId ? { id: requireId(query.id) } : { login: query.login.toLowerCase() };
    if (query.identityOnly === true) lookup.identityOnly = true;
    try {
      return (await helix.resolve(lookup)) ?? null;
    } catch (error) {
      throw sanitized(error);
    }
  });

  // `{ broadcasterId, fresh: true }` re-reads the global sets; without `fresh`
  // they are served from the session cache.
  const chatAssetsPayload = (payload) => {
    if (!isPlainObject(payload) || !hasOnly(payload, ["broadcasterId", "fresh"])) throw invalid();
    if (typeof payload.fresh !== "boolean" && payload.fresh !== undefined) throw invalid();
    requireId(payload.broadcasterId);
    return { broadcasterId: payload.broadcasterId, fresh: payload.fresh === true };
  };

  handle(TWITCH_CHANNELS.badges, "main", async (payload) => {
    const { broadcasterId, fresh } = chatAssetsPayload(payload);
    try {
      return await helix.badges(broadcasterId, { fresh });
    } catch (error) {
      throw sanitized(error);
    }
  });

  handle(TWITCH_CHANNELS.emotes, "main", async (payload) => {
    const { broadcasterId, fresh } = chatAssetsPayload(payload);
    try {
      return await helix.emotes(broadcasterId, { fresh });
    } catch (error) {
      throw sanitized(error);
    }
  });

  handle(TWITCH_CHANNELS.send, "main", async (payload) => {
    if (!isPlainObject(payload) || !hasOnly(payload, ["broadcasterId", "accountId", "text", "replyId"]))
      throw invalid();
    const { broadcasterId, accountId, text, replyId } = payload;
    requireId(broadcasterId);
    requireId(accountId);
    if (typeof text !== "string" || !withinMessageLimit(text) || !text.trim()) throw invalid();
    if (replyId !== undefined && replyId !== null && (typeof replyId !== "string" || !MESSAGE_ID.test(replyId)))
      throw invalid();

    const kind = replyId ? "reply" : "regular";
    const started = performance.now();
    diagnose("recordSendOutcome", { outcome: "attempted", messageType: kind, duration: 0 });
    // A refusal is a rejection; a transport failure or malformed success is uncertain and has no terminal outcome.
    const settle = (result) => {
      const duration = (performance.now() - started) / 1000;
      if (result?.ok === true) {
        diagnose("recordSendOutcome", { outcome: "api_accepted", messageType: kind, duration });
        return result;
      }
      const uncertain = result?.uncertain === true;
      diagnose("recordSendFailed", {
        // A room main does not have open is not attributed.
        broadcasterId: rooms.includes(broadcasterId) ? broadcasterId : undefined,
        kind,
        errorType: uncertain ? "uncertain" : result?.reason,
        ...(uncertain && { uncertainReason: result.reason }),
      });
      if (!uncertain) {
        diagnose("recordSendOutcome", { outcome: "rejected", messageType: kind, duration, cause: result?.reason });
      }
      return result;
    };

    const current = auth.status().account?.id;
    if (!current) return settle({ ok: false, reason: "unauthenticated" });
    if (current !== accountId) return settle({ ok: false, reason: "account_changed" });
    if (!rooms.includes(broadcasterId)) return settle({ ok: false, reason: "room_closed" });
    try {
      return settle(await helix.send({ broadcasterId, accountId, text, ...(replyId ? { replyId } : {}) }));
    } catch (error) {
      return settle({ ok: false, reason: errorCode(error) });
    }
  });

  handle(TWITCH_CHANNELS.setRooms, "main", (ids) => {
    if (!Array.isArray(ids) || ids.length > MAX_ROOMS) throw invalid();
    const next = [];
    const seen = new Set();
    for (const id of ids) {
      requireId(id);
      if (seen.has(id)) continue;
      seen.add(id);
      next.push(id);
    }
    const added = next.filter((id) => !rooms.includes(id));
    rooms = next;
    diagnose("recordRoomsRestored", { rooms: next.length });
    if (eventSub) eventSub.setRooms(rooms);
    else ensureEventSub();
    syncStreamPoll();
    // A new room may be one the account was made a moderator of since the last read.
    if (moderation && added.some((id) => id !== activeAccount && !moderated.has(id))) void refreshModerated();
    return true;
  });

  handle(TWITCH_CHANNELS.retry, "main", (broadcasterId) => {
    requireId(broadcasterId);
    eventSub?.retry(broadcasterId);
    return true;
  });

  handle(TWITCH_CHANNELS.muted, "main+settings", () => mutedSnapshot());

  handle(TWITCH_CHANNELS.mutedPublish, "main", (payload) => {
    if (!isPlainObject(payload) || !hasOnly(payload, ["accountId", "users"])) throw invalid();
    requireId(payload.accountId);
    const users = requireMutedUsers(payload.users);
    // A list from before an account swap or sign-out must not be shown for whoever is signed in now.
    if (payload.accountId !== currentAccount()) return false;
    setMuted(payload.accountId, users);
    return true;
  });

  handle(TWITCH_CHANNELS.unmute, "main+settings", (payload) => {
    if (!isPlainObject(payload) || !hasOnly(payload, ["accountId", "userId"])) throw invalid();
    const { accountId, userId } = payload;
    requireId(accountId);
    requireId(userId);
    if (accountId !== currentAccount()) return { ok: false, reason: "account_changed" };
    // Not on the relayed list: already unmuted, or the chat window has not published its list yet.
    if (muted.accountId !== accountId || !muted.users.some((user) => user.id === userId)) return { ok: true };
    return requestUnmute(accountId, userId);
  });

  handle(TWITCH_CHANNELS.history, "main", async (query) => {
    if (!isPlainObject(query) || !hasOnly(query, ["broadcasterId", "login", "limit", "after", "before"]))
      throw invalid();
    const { broadcasterId, login, limit, after, before } = query;
    requireId(broadcasterId);
    if (typeof login !== "string" || !LOGIN.test(login)) throw invalid();
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) throw invalid();
    if (!isTime(after) || !isTime(before) || (after !== undefined && before !== undefined && after >= before))
      throw invalid();

    if (!historyEnabled()) return { ok: false, reason: "disabled" };
    if (!auth.status().account) return { ok: false, reason: "unauthenticated" };
    if (!rooms.includes(broadcasterId)) return { ok: false, reason: "room_closed" };
    // A request bounded by `after` backfills a reconnect gap; the opening load of a room is not reported.
    const gapFill = after !== undefined;
    const gapMs = gapFill && before !== undefined ? before - after : undefined;
    try {
      const { events, incomplete, truncated } = await recentMessages.load({
        login: login.toLowerCase(),
        broadcasterId,
        limit,
        after,
        before,
      });
      if (gapFill) {
        diagnose("recordHistoryGapFill", {
          broadcasterId,
          outcome: incomplete ? "incomplete" : truncated ? "truncated" : "restored",
          restoredCount: events.length,
          gapMs,
        });
      }
      return { ok: true, events, incomplete, truncated };
    } catch (error) {
      if (gapFill) diagnose("recordHistoryGapFill", { broadcasterId, outcome: errorCode(error), gapMs });
      return { ok: false, reason: errorCode(error) };
    }
  });

  return {
    status: () => auth.status(),
    hasRoom: (broadcasterId) => rooms.includes(broadcasterId),
    // Counts and state for the problem report; no account, channel or message detail.
    getHealthSummary: () => {
      const status = auth.status();
      let ready = 0;
      let reconnecting = 0;
      let failed = 0;
      for (const state of roomStates.values()) {
        if (state === "connected") ready += 1;
        else if (state === "reconnecting") reconnecting += 1;
        else if (state === "failed") failed += 1;
      }
      return {
        signedIn: Boolean(status.account),
        authError: typeof status.error === "string" && ERROR_CODE.test(status.error) ? status.error : null,
        rooms: rooms.length,
        ready,
        reconnecting,
        failed,
        shards: eventSub?.shardCount?.() ?? 0,
        msSinceLastNotification: lastNotificationAt === null ? null : Math.max(0, Date.now() - lastNotificationAt),
      };
    },
    // Lets open rooms load their history as soon as the user opts in, without waiting for a reconnect.
    historySettingChanged: () => {
      if (!disposed && historyEnabled()) sendEvent({ kind: "history" });
    },
    start: async () => {
      try {
        await auth.start();
      } catch {
        // A failed restore leaves the user signed out; status carries the reason.
      }
      return auth.status();
    },
    // The main renderer is gone or reloading: it re-sends its rooms on boot, so nothing stays subscribed meanwhile.
    releaseRooms: (reason) => {
      // Drop the relayed snapshot. A new renderer publishes the restored list.
      setMuted(null, [], "unavailable");
      if (!rooms.length) return;
      const released = rooms.length;
      rooms = [];
      eventSub?.setRooms(rooms);
      syncStreamPoll();
      diagnose("recordRoomsReleased", { reason, rooms: released });
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      generation += 1;
      for (const request of [...pendingUnmutes.values()]) request.finish({ ok: false, reason: "unavailable" });
      resetModerated();
      syncStreamPoll();
      closeEventSub();
      try {
        auth.dispose();
      } catch {
        // Shutdown must proceed.
      }
      for (const channel of Object.values(TWITCH_CHANNELS)) ipcMain.removeHandler?.(channel);
    },
  };
}

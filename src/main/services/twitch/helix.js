import { typeSpec } from "./subscriptionTypes.js";

const HELIX_URL = "https://api.twitch.tv/helix";
const MAX_MESSAGE_LENGTH = 500;
// A paginated listing is bounded so a misbehaving upstream cannot keep a request loop alive.
const MAX_PAGES = 50;
// One Helix Streams page. Main holds at most ROOM_LIMITS.twitch.max rooms, which is fewer.
const MAX_STREAM_IDS = 100;
const USER_ID = /^\d{1,20}$/;
const LOGIN = /^[a-z0-9_]{1,25}$/;
const MESSAGE_ID = /^[a-zA-Z0-9-]{1,64}$/;
const EVENTSUB_ID = /^[a-zA-Z0-9_.=+-]{1,200}$/;
// Ban User: a timeout lasts 1 second to 2 weeks, a reason at most 500 characters.
const MAX_TIMEOUT_SECONDS = 1_209_600;
const MAX_REASON_LENGTH = 500;

function helixError(code, status = 0, retryAfterMs) {
  const error = Object.assign(new Error(`Twitch request failed (${code})`), { code, status });
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  return error;
}

function statusCode(status) {
  switch (status) {
    case 400:
      return "invalid_request";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 408:
      return "timeout";
    case 409:
      return "conflict";
    case 429:
      return "rate_limited";
    default:
      return status >= 500 ? "unavailable" : "rejected";
  }
}

function retryAfter(headers) {
  const seconds = Number(headers.get("retry-after") ?? NaN);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const reset = Number(headers.get("ratelimit-reset") ?? NaN);
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - Date.now());
}

const valid = (pattern, value) => typeof value === "string" && pattern.test(value);
const safeImage = (url) => (typeof url === "string" && url.startsWith("https://") ? url : null);

function exceedsMessageLimit(text) {
  // Count Unicode code points without allocating an array or scanning beyond the limit.
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    if (++length > MAX_MESSAGE_LENGTH) return true;
    if (text.codePointAt(i) > 0xffff) i++;
  }
  return false;
}

// Documented Send Chat Message drop codes passed on as reasons; Twitch's own drop text never leaves main.
// AutoMod checks (`msg_rejected`) and unknown codes stay `dropped`, which the renderer reconciles with holds.
export const DROP_REASONS = new Set([
  "msg_bad_characters",
  "msg_banned",
  "msg_channel_blocked",
  "msg_channel_suspended",
  "msg_duplicate",
  "msg_emoteonly",
  "msg_followersonly",
  "msg_followersonly_followed",
  "msg_followersonly_zero",
  "msg_r9k",
  "msg_ratelimit",
  "msg_rejected_mandatory",
  "msg_requires_verified_phone_number",
  "msg_slowmode",
  "msg_subsonly",
  "msg_suspended",
  "msg_timedout",
  "msg_verified_email",
]);

// Reasons a moderation request reports. Twitch's own text never leaves main; a 400 is told apart by what its body
// says, and anything not listed here is `rejected`.
const MODERATION_ACTIONS = new Set(["delete", "timeout", "ban", "unban", "pin", "unpin"]);
// Actions on one message rather than a user.
const MESSAGE_ACTIONS = new Set(["delete", "pin", "unpin"]);
// Twitch pins for 30 seconds to 30 minutes, or until the stream ends when no duration is given.
const MIN_PIN_SECONDS = 30;
const MAX_PIN_SECONDS = 1800;
const MODERATION_400 = [
  [/already banned/i, "already_banned"],
  [/not banned/i, "not_banned"],
  [/may not be (?:banned|put in a timeout)|may not delete|another moderator|broadcaster's messages/i, "protected"],
];
const MODERATION_REASONS = new Set([
  "unauthenticated", "not_found", "conflict", "rate_limited", "account_changed",
  "already_banned", "not_banned", "protected", "already_pinned", "not_pinned",
]);

const inRange = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

// Shape of one moderation request: `delete`, `pin` and `unpin` take a message only (without an ID Twitch clears the
// whole room, so one is always required); the others take a user other than the moderator. A timeout takes its
// duration in seconds, and a pin may.
export function validModerationAction({ action, accountId, userId, messageId, duration, reason }) {
  if (!MODERATION_ACTIONS.has(action)) return false;
  if (MESSAGE_ACTIONS.has(action)) {
    if (!valid(MESSAGE_ID, messageId) || userId !== undefined) return false;
  } else if (!valid(USER_ID, userId) || userId === accountId || messageId !== undefined) return false;
  const validDuration =
    action === "timeout"
      ? inRange(duration, 1, MAX_TIMEOUT_SECONDS)
      : action === "pin"
        ? duration === undefined || inRange(duration, MIN_PIN_SECONDS, MAX_PIN_SECONDS)
        : duration === undefined;
  if (!validDuration) return false;
  return reason === undefined ||
    ((action === "ban" || action === "timeout") && typeof reason === "string" && reason.length <= MAX_REASON_LENGTH);
}

const MAX_PIN_FRAGMENTS = 200;
const EMOTE_ID = /^[\w-]{1,64}$/;
const pinTime = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);
const pinPerson = (row, prefix) => {
  const id = row[`${prefix}_id`];
  const login = row[`${prefix}_login`];
  if (!valid(USER_ID, id) || !valid(LOGIN, login)) return null;
  const name = row[`${prefix}_name`];
  return { id, login, displayName: typeof name === "string" && name ? name : login };
};
// Fragments keep only what the chat renders: text, emote IDs, and cheermotes and mentions as text.
const pinFragment = (fragment) => {
  const text = typeof fragment?.text === "string" ? fragment.text : "";
  if (fragment?.type === "emote" && valid(EMOTE_ID, fragment.emote?.id)) return { type: "emote", text, emote: { id: fragment.emote.id } };
  if (fragment?.type === "cheermote" || fragment?.type === "mention") return { type: fragment.type, text };
  return { type: "text", text };
};

/** A row of Get Pinned Chat Message as the chat window shows it, or null when it lacks the message or its sender. */
export function readPin(row) {
  if (!row || typeof row !== "object" || !valid(MESSAGE_ID, row.message_id)) return null;
  const sender = pinPerson(row, "sender_user");
  if (!sender) return null;
  const message = row.message && typeof row.message === "object" ? row.message : null;
  const fragments = Array.isArray(message?.fragments) ? message.fragments.slice(0, MAX_PIN_FRAGMENTS).map(pinFragment) : [];
  return {
    messageId: row.message_id,
    sender,
    pinnedBy: pinPerson(row, "pinned_by_user"),
    text: typeof message?.text === "string" ? message.text : fragments.map((fragment) => fragment.text).join(""),
    fragments,
    startsAt: pinTime(row.starts_at),
    endsAt: pinTime(row.ends_at),
  };
}

const rejected = (reason) => ({ ok: false, reason });
const dropReason = (drop) => (DROP_REASONS.has(drop?.code) ? drop.code : "dropped");
const uncertain = (reason) => ({ ok: false, reason, uncertain: true });

// The base URL and timeout may be overridden by isolated loopback fixtures, never via IPC.
export function createHelix({ auth, baseUrl = HELIX_URL, timeoutMs = 10_000 }) {
  const base = baseUrl.replace(/\/$/, "");

  function assertAccount(userId) {
    if (typeof auth.status !== "function") return userId;
    const account = auth.status().account;
    if (!account) throw helixError("unauthenticated", 401);
    if (userId && account.id !== userId) throw helixError("account_changed", 409);
    return account.id;
  }

  async function credentialsFor(userId) {
    const expectedId = assertAccount(userId);
    let credentials;
    try {
      credentials = await auth.credentials();
    } catch {
      throw helixError("unauthenticated", 401);
    }
    if (!credentials?.clientId || !credentials.accessToken || !credentials.userId) {
      throw helixError("unauthenticated", 401);
    }
    if (expectedId && credentials.userId !== expectedId) throw helixError("account_changed", 409);
    assertAccount(credentials.userId);
    return credentials;
  }

  async function request(path, { method = "GET", query, body, accountId, credentials, paged = false, badRequest, signal } = {}) {
    const url = new URL(`${base}${path}`);
    if (query) url.search = new URLSearchParams(query);
    const aborted = () => helixError("aborted", 0);
    const checkSignal = () => {
      if (signal?.aborted) throw aborted();
    };

    const attempt = async (credentials) => {
      // Node fetch does not use the app's instrumented HTTP client. Do not follow redirects
      // or attach raw request/response data or error causes to failures.
      assertAccount(credentials.userId);
      checkSignal();
      const timeout = AbortSignal.timeout(timeoutMs);
      try {
        return await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${credentials.accessToken}`,
            "Client-Id": credentials.clientId,
            ...(body && { "Content-Type": "application/json" }),
          },
          body: body && JSON.stringify(body(credentials.userId)),
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        if (signal?.aborted) throw aborted();
        throw helixError(error?.name === "TimeoutError" ? "timeout" : "network");
      }
    };

    checkSignal();
    const initial = credentials ?? (await credentialsFor(accountId));
    checkSignal();
    let response = await attempt(initial);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      checkSignal();
      let current = await credentialsFor(initial.userId);
      checkSignal();
      if (current.accessToken === initial.accessToken) {
        assertAccount(initial.userId);
        try {
          await auth.refresh();
        } catch {
          throw helixError("unauthenticated", 401);
        }
        current = await credentialsFor(initial.userId);
      }
      // Only a definitive auth rejection can be retried, and only for the original account.
      response = await attempt(current);
    }
    if (!response.ok) {
      const { status, headers } = response;
      let code = statusCode(status);
      if (status === 400 && badRequest) {
        // Only the reason matched from `badRequest` is kept; the body itself is dropped.
        try {
          const { message } = await response.json();
          if (typeof message === "string") code = badRequest.find(([pattern]) => pattern.test(message))?.[1] ?? code;
        } catch {
          // An unreadable body stays a plain 400.
        }
      }
      await response.body?.cancel().catch(() => {});
      throw helixError(code, status, status === 429 ? retryAfter(headers) : undefined);
    }
    if (method === "DELETE" || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    let data;
    let pagination;
    try {
      ({ data, pagination } = await response.json());
    } catch {
      throw helixError("invalid_response", response.status);
    }
    if (!Array.isArray(data)) throw helixError("invalid_response", response.status);
    return paged ? { data, cursor: pagination?.cursor } : data;
  }

  // Global chat assets are cached for the signed-in session (keyed by user, client and token, so a fresh
  // account or rotated token never joins another session's read), and concurrent callers share one read.
  // A manual refresh bypasses the cache and fetches fresh data; a failed read is dropped so the next caller
  // retries instead of inheriting the failure.
  const credentialKey = (credentials) =>
    JSON.stringify([credentials.userId, credentials.clientId, credentials.accessToken]);
  const globalAssets = new Map();
  let globalAssetsOwner;

  function globalAssetKey(path, credentials) {
    const owner = credentialKey(credentials);
    // Tokens rotate every few hours; results read with an earlier one are no longer reachable.
    if (owner !== globalAssetsOwner) globalAssets.clear();
    globalAssetsOwner = owner;
    return `${owner}\u0000${path}`;
  }

  function globalAsset(path, credentials) {
    const key = globalAssetKey(path, credentials);
    const cached = globalAssets.get(key);
    if (cached) return cached;
    const pending = request(path, { credentials }).then(
      (data) => {
        if (globalAssets.get(key) === pending) globalAssets.set(key, data);
        return data;
      },
      (error) => {
        if (globalAssets.get(key) === pending) globalAssets.delete(key);
        throw error;
      },
    );
    globalAssets.set(key, pending);
    return pending;
  }

  // A manual refresh re-reads the globals and writes them through to the session cache.
  async function freshGlobalAsset(path, credentials) {
    const data = await request(path, { credentials });
    globalAssets.set(globalAssetKey(path, credentials), data);
    return data;
  }

  // Resolve lookups for room IDs that begin in the same turn share one Streams request, started alongside their
  // Users reads. A lone lookup keeps the original Users-then-Streams order, so no lookup waits on a timer.
  let resolveTurn = null;

  function prefetchStream(id, credentials) {
    if (!resolveTurn) {
      resolveTurn = new Map();
      setImmediate(flushResolveTurn);
    }
    const key = credentialKey(credentials);
    let group = resolveTurn.get(key);
    if (!group) {
      group = { credentials, entries: [] };
      resolveTurn.set(key, group);
    }
    const entry = { id };
    entry.decision = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    group.entries.push(entry);
    return entry;
  }

  function flushResolveTurn() {
    const turn = resolveTurn;
    resolveTurn = null;
    if (!turn) return;
    for (const group of turn.values()) {
      if (group.entries.length < 2) {
        for (const entry of group.entries) entry.resolve(null);
        continue;
      }
      const ids = [...new Set(group.entries.map((entry) => entry.id))];
      for (let offset = 0; offset < ids.length; offset += MAX_STREAM_IDS) {
        const chunk = ids.slice(offset, offset + MAX_STREAM_IDS);
        const requested = new Set(chunk);
        const pending = fetchStreams(chunk, group.credentials);
        for (const entry of group.entries) {
          if (!requested.has(entry.id)) continue;
          const stream = pending.then((live) => live.get(entry.id) ?? null);
          // A failed or empty Users read may never await this lookup; keep its rejection observed.
          stream.catch(() => {});
          entry.resolve({ promise: stream });
        }
      }
    }
  }

  function readStream(stream) {
    if (stream?.type !== "live") return null;
    return {
      // The broadcast's own id and start time; a going-live notification announces each broadcast once, while fresh.
      id: valid(USER_ID, stream.id) ? stream.id : null,
      startedAt: typeof stream.started_at === "string" ? stream.started_at : null,
      title: typeof stream.title === "string" ? stream.title : "",
      viewers: Number.isSafeInteger(stream.viewer_count) && stream.viewer_count >= 0 ? stream.viewer_count : 0,
    };
  }

  async function liveStreamFor(userId, credentials) {
    const [stream] = await request("/streams", { credentials, query: { user_id: userId } });
    return readStream(stream);
  }

  async function resolve({ id, login, identityOnly = false } = {}) {
    const normalized = typeof login === "string" ? login.trim().toLowerCase() : null;
    if (id != null ? !valid(USER_ID, id) : !valid(LOGIN, normalized)) return null;
    const credentials = await credentialsFor();
    const userRequest = request("/users", {
      credentials,
      query: id != null ? { id } : { login: normalized },
    });
    const prefetched = id != null && identityOnly !== true ? prefetchStream(id, credentials) : undefined;
    const [user] = await userRequest;
    if (!valid(USER_ID, user?.id) || !valid(LOGIN, user?.login)) return null;
    const broadcaster = {
      id: user.id,
      login: user.login,
      displayName: user.display_name || user.login,
      avatar: safeImage(user.profile_image_url),
    };
    // Identity-only lookups feed source validation and prefill; they must not wait on live metadata.
    if (identityOnly === true) return broadcaster;
    try {
      const shared = prefetched?.id === user.id ? await prefetched.decision : null;
      const stream = shared ? await shared.promise : await liveStreamFor(user.id, credentials);
      broadcaster.live = stream !== null;
      if (stream) {
        broadcaster.title = stream.title;
        broadcaster.viewers = stream.viewers;
      }
    } catch (error) {
      // Live metadata can be unknown; don't turn a Streams outage into a missing channel.
      if (error.status === 401 || error.code === "account_changed") throw error;
    }
    return broadcaster;
  }

  async function fetchStreams(ids, credentials) {
    const rows = await request("/streams", {
      credentials,
      query: [...ids.map((id) => ["user_id", id]), ["first", String(MAX_STREAM_IDS)]],
    });
    const live = new Map();
    for (const stream of rows) {
      if (!ids.includes(stream?.user_id)) continue;
      const entry = readStream(stream);
      if (entry) live.set(stream.user_id, entry);
    }
    return live;
  }

  /** Live metadata for up to MAX_STREAM_IDS broadcasters in one request: broadcaster ID to `{title, viewers}`, live ones only. */
  async function streams(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_STREAM_IDS || !ids.every((id) => valid(USER_ID, id))) {
      throw helixError("invalid_request", 400);
    }
    return fetchStreams(ids);
  }

  async function chatAssets(path, broadcasterId, { fresh = false } = {}) {
    if (!valid(USER_ID, broadcasterId)) throw helixError("invalid_request", 400);
    const credentials = await credentialsFor();
    return Promise.all([
      fresh ? freshGlobalAsset(`${path}/global`, credentials) : globalAsset(`${path}/global`, credentials),
      request(path, { credentials, query: { broadcaster_id: broadcasterId } }),
    ]);
  }

  async function badges(broadcasterId, { fresh = false } = {}) {
    const result = {};
    for (const sets of await chatAssets("/chat/badges", broadcasterId, { fresh })) {
      for (const { set_id: set, versions } of sets) {
        for (const version of versions) {
          const url = safeImage(version.image_url_2x) ?? safeImage(version.image_url_1x);
          if (url) result[`${set}/${version.id}`] = url;
        }
      }
    }
    return result;
  }

  async function emotes(broadcasterId, { fresh = false } = {}) {
    const result = new Map();
    for (const rows of await chatAssets("/chat/emotes", broadcasterId, { fresh })) {
      for (const { id, name, images } of rows) {
        const url = safeImage(images?.url_2x) ?? safeImage(images?.url_1x);
        if (url) result.set(id, { id, name, url });
      }
    }
    return [...result.values()];
  }

  async function send({ broadcasterId, accountId, text, replyId } = {}) {
    if (
      !valid(USER_ID, broadcasterId) ||
      !valid(USER_ID, accountId) ||
      typeof text !== "string" ||
      (replyId != null && !valid(MESSAGE_ID, replyId))
    )
      return rejected("invalid_request");
    if (exceedsMessageLimit(text)) return rejected("too_long");
    if (!text.trim()) return rejected("empty");
    try {
      const [entry] = await request("/chat/messages", {
        method: "POST",
        accountId,
        body: (senderId) => ({
          broadcaster_id: broadcasterId,
          sender_id: senderId,
          message: text,
          ...(replyId != null && { reply_parent_message_id: replyId }),
        }),
      });
      if (entry?.is_sent === false) return rejected(dropReason(entry.drop_reason));
      if (entry?.is_sent === true && valid(MESSAGE_ID, entry.message_id)) {
        return { ok: true, messageId: entry.message_id };
      }
      return uncertain("invalid_response");
    } catch (error) {
      // Transport failures, malformed success responses and 5xx are not proof of rejection.
      if (!error.status || error.status >= 500 || error.code === "timeout" || error.code === "invalid_response") {
        return uncertain(error.code);
      }
      return rejected(error.code);
    }
  }

  /**
   * Delete, pin or unpin a message, or time out, ban or unban a user in a room, as `accountId` (the signed-in
   * account, which must moderate the room or own it). A pin lasts `duration` seconds, or until the stream ends. The
   * `uncertain` reason means the outcome is unknown, not that Twitch refused.
   */
  async function moderate({ action, broadcasterId, accountId, userId, messageId, duration, reason } = {}) {
    if (!valid(USER_ID, broadcasterId) || !valid(USER_ID, accountId) ||
        !validModerationAction({ action, accountId, userId, messageId, duration, reason })) {
      return rejected("invalid_request");
    }

    const query = { broadcaster_id: broadcasterId, moderator_id: accountId };
    try {
      if (action === "delete") {
        await request("/moderation/chat", {
          method: "DELETE",
          accountId,
          query: { ...query, message_id: messageId },
          badRequest: MODERATION_400,
        });
      } else if (action === "unban") {
        await request("/moderation/bans", {
          method: "DELETE",
          accountId,
          query: { ...query, user_id: userId },
          badRequest: MODERATION_400,
        });
      } else if (action === "pin") {
        await request("/chat/pins", {
          method: "PUT",
          accountId,
          query: { ...query, message_id: messageId, ...(duration !== undefined && { duration_seconds: String(duration) }) },
        });
      } else if (action === "unpin") {
        await request("/chat/pins", { method: "DELETE", accountId, query: { ...query, message_id: messageId } });
      } else {
        const [entry] = await request("/moderation/bans", {
          method: "POST",
          accountId,
          query,
          badRequest: MODERATION_400,
          body: () => ({
            data: {
              user_id: userId,
              ...(action === "timeout" && { duration }),
              ...(reason && { reason }),
            },
          }),
        });
        if (entry?.user_id !== userId) return rejected("uncertain");
      }
      return { ok: true };
    } catch (error) {
      // Transport failures, malformed success responses and 5xx are not proof that Twitch refused.
      if (!error.status || error.status >= 500 || error.code === "timeout" || error.code === "invalid_response") {
        return rejected("uncertain");
      }
      if (error.code === "forbidden") return rejected("not_moderator");
      // Twitch answers a pin of the pinned message with 409 and an unpin of a message no longer pinned with 404.
      if (action === "pin" && error.code === "conflict") return rejected("already_pinned");
      if (action === "unpin" && error.code === "not_found") return rejected("not_pinned");
      return rejected(MODERATION_REASONS.has(error.code) ? error.code : "rejected");
    }
  }

  /**
   * The message pinned in a room, read as `accountId`, which must moderate the room or own it: see `readPin`, or null
   * when none is pinned.
   */
  async function pinned({ broadcasterId, accountId } = {}) {
    if (!valid(USER_ID, broadcasterId) || !valid(USER_ID, accountId)) throw helixError("invalid_request", 400);
    const rows = await request("/chat/pins", { accountId, query: { broadcaster_id: broadcasterId, moderator_id: accountId } });
    for (const row of rows) {
      const pin = readPin(row);
      if (pin) return pin;
    }
    return null;
  }

  // The condition each access level requires; the account is whoever the request is signed as.
  const condition = (access, broadcasterId, userId) => {
    switch (access) {
      case "viewer":
        return { broadcaster_user_id: broadcasterId, user_id: userId };
      case "broadcaster":
        return { broadcaster_user_id: broadcasterId };
      default:
        return { broadcaster_user_id: broadcasterId, moderator_user_id: userId };
    }
  };

  async function subscribe({ type, broadcasterId, sessionId, signal } = {}) {
    const spec = typeSpec(type);
    if (!spec || !valid(USER_ID, broadcasterId) || !valid(EVENTSUB_ID, sessionId)) {
      throw helixError("invalid_request", 400);
    }
    const [subscription] = await request("/eventsub/subscriptions", {
      method: "POST",
      body: (userId) => ({
        type,
        version: spec.version,
        condition: condition(spec.access, broadcasterId, userId),
        transport: { method: "websocket", session_id: sessionId },
      }),
      signal,
    });
    if (!valid(EVENTSUB_ID, subscription?.id)) throw helixError("invalid_response", 202);
    return subscription.id;
  }

  async function unsubscribe(subscriptionId) {
    if (!valid(EVENTSUB_ID, subscriptionId)) throw helixError("invalid_request", 400);
    try {
      await request("/eventsub/subscriptions", { method: "DELETE", query: { id: subscriptionId } });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }

  /** Broadcaster IDs of the channels the signed-in account moderates. Needs `user:read:moderated_channels`. */
  async function moderatedChannels() {
    const accountId = assertAccount();
    const ids = new Set();
    let after;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, cursor } = await request("/moderation/channels", {
        accountId,
        paged: true,
        query: { user_id: accountId, first: "100", ...(after && { after }) },
      });
      for (const row of data) {
        if (valid(USER_ID, row?.broadcaster_id)) ids.add(row.broadcaster_id);
      }
      if (typeof cursor !== "string" || !cursor) return [...ids];
      after = cursor;
    }
    throw helixError("invalid_response", 200);
  }

  /** Chat modes of a room, named as `channel.chat_settings.update` names them. */
  async function chatSettings(broadcasterId) {
    if (!valid(USER_ID, broadcasterId)) throw helixError("invalid_request", 400);
    const [row] = await request("/chat/settings", { query: { broadcaster_id: broadcasterId } });
    if (!row || typeof row !== "object") throw helixError("invalid_response", 200);
    return {
      emote_mode: row.emote_mode ?? null,
      follower_mode: row.follower_mode ?? null,
      follower_mode_duration_minutes: row.follower_mode_duration ?? null,
      slow_mode: row.slow_mode ?? null,
      slow_mode_wait_time_seconds: row.slow_mode_wait_time ?? null,
      subscriber_mode: row.subscriber_mode ?? null,
      unique_chat_mode: row.unique_chat_mode ?? null,
    };
  }

  return { resolve, streams, badges, emotes, send, moderate, pinned, subscribe, unsubscribe, moderatedChannels, chatSettings };
}

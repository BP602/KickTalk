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

const rejected = (reason) => ({ ok: false, reason });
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

  async function request(path, { method = "GET", query, body, accountId, paged = false } = {}) {
    const url = new URL(`${base}${path}`);
    if (query) url.search = new URLSearchParams(query);

    const attempt = async (credentials) => {
      // Node fetch does not use the app's instrumented HTTP client. Do not follow redirects
      // or attach raw request/response data or error causes to failures.
      assertAccount(credentials.userId);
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
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw helixError(error?.name === "TimeoutError" ? "timeout" : "network");
      }
    };

    const initial = await credentialsFor(accountId);
    let response = await attempt(initial);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      let current = await credentialsFor(initial.userId);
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
      await response.body?.cancel().catch(() => {});
      const { status, headers } = response;
      throw helixError(statusCode(status), status, status === 429 ? retryAfter(headers) : undefined);
    }
    if (method === "DELETE") {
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

  async function resolve({ id, login, identityOnly = false } = {}) {
    const normalized = typeof login === "string" ? login.trim().toLowerCase() : null;
    if (id != null ? !valid(USER_ID, id) : !valid(LOGIN, normalized)) return null;
    const [user] = await request("/users", { query: id != null ? { id } : { login: normalized } });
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
      const [stream] = await request("/streams", { query: { user_id: user.id } });
      broadcaster.live = stream?.type === "live";
      if (broadcaster.live) {
        broadcaster.title = stream.title;
        broadcaster.viewers = stream.viewer_count;
      }
    } catch (error) {
      // Live metadata can be unknown; don't turn a Streams outage into a missing channel.
      if (error.status === 401 || error.code === "account_changed") throw error;
    }
    return broadcaster;
  }

  /** Live metadata for up to MAX_STREAM_IDS broadcasters in one request: broadcaster ID to `{title, viewers}`, live ones only. */
  async function streams(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_STREAM_IDS || !ids.every((id) => valid(USER_ID, id))) {
      throw helixError("invalid_request", 400);
    }
    const rows = await request("/streams", {
      query: [...ids.map((id) => ["user_id", id]), ["first", String(MAX_STREAM_IDS)]],
    });
    const live = new Map();
    for (const stream of rows) {
      if (stream?.type !== "live" || !ids.includes(stream.user_id)) continue;
      live.set(stream.user_id, {
        // The broadcast's own id and start time; a going-live notification announces each broadcast once, while fresh.
        id: valid(USER_ID, stream.id) ? stream.id : null,
        startedAt: typeof stream.started_at === "string" ? stream.started_at : null,
        title: typeof stream.title === "string" ? stream.title : "",
        viewers: Number.isSafeInteger(stream.viewer_count) && stream.viewer_count >= 0 ? stream.viewer_count : 0,
      });
    }
    return live;
  }

  async function chatAssets(path, broadcasterId) {
    if (!valid(USER_ID, broadcasterId)) throw helixError("invalid_request", 400);
    return Promise.all([request(`${path}/global`), request(path, { query: { broadcaster_id: broadcasterId } })]);
  }

  async function badges(broadcasterId) {
    const result = {};
    for (const sets of await chatAssets("/chat/badges", broadcasterId)) {
      for (const { set_id: set, versions } of sets) {
        for (const version of versions) {
          const url = safeImage(version.image_url_2x) ?? safeImage(version.image_url_1x);
          if (url) result[`${set}/${version.id}`] = url;
        }
      }
    }
    return result;
  }

  async function emotes(broadcasterId) {
    const result = new Map();
    for (const rows of await chatAssets("/chat/emotes", broadcasterId)) {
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
      if (entry?.is_sent === false) return rejected("dropped");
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

  async function subscribe({ type, broadcasterId, sessionId } = {}) {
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

  return { resolve, streams, badges, emotes, send, subscribe, unsubscribe, moderatedChannels, chatSettings };
}

// Twitch chat history from the third-party Recent Messages service (https://recent-messages.robotty.de/).
// Only the channel login is sent; no Twitch credentials. Lines come back as raw IRC and are converted to the
// EventSub notification shape the renderer already normalizes, keeping only lines for the requested room.

import { twitchGifUrl } from "../../../../utils/twitchChatGif.js";

const RECENT_MESSAGES_URL = "https://recent-messages.robotty.de/api/v2/recent-messages";
const USER_AGENT = "KickTalk (+https://github.com/BP602/KickTalk)";
export const MAX_HISTORY_LIMIT = 100;
// The service keeps at most 800 lines per channel; anything beyond that is not a valid response.
const MAX_LINES = 800;
const MAX_LINE_LENGTH = 16 * 1024;
const ACTION_PREFIX = "\u0001ACTION ";
const USER_ID = /^\d{1,20}$/;
const LOGIN = /^[a-z0-9_]{1,25}$/;
const MESSAGE_ID = /^[a-zA-Z0-9-]{1,64}$/;
const EMOTE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const BADGE_PART = /^[a-zA-Z0-9_-]{1,64}$/;
const MENTION = /@([a-zA-Z0-9_]{1,25})(?![a-zA-Z0-9_])/g;

function historyError(code) {
  return Object.assign(new Error(`Recent messages request failed (${code})`), { code });
}

// IRCv3 tag value escapes; an unknown escape yields the character itself and a trailing backslash is dropped.
const TAG_ESCAPES = { ":": ";", s: " ", "\\": "\\", r: "\r", n: "\n" };
const unescapeTag = (value) =>
  value.includes("\\") ? value.replace(/\\(.?)/gs, (_, char) => TAG_ESCAPES[char] ?? char) : value;

/** Parses one raw IRC line into tags, source nick, command and parameters; null when malformed. */
export function parseIrcLine(line) {
  let rest = line;
  const tags = new Map();
  if (rest.startsWith("@")) {
    const end = rest.indexOf(" ");
    if (end === -1) return null;
    for (const part of rest.slice(1, end).split(";")) {
      if (!part) continue;
      const equals = part.indexOf("=");
      if (equals === -1) tags.set(part, "");
      else tags.set(part.slice(0, equals), unescapeTag(part.slice(equals + 1)));
    }
    rest = rest.slice(end + 1).trimStart();
  }
  let nick = "";
  if (rest.startsWith(":")) {
    const end = rest.indexOf(" ");
    if (end === -1) return null;
    const source = rest.slice(1, end);
    const bang = source.indexOf("!");
    nick = bang === -1 ? (source.includes(".") ? "" : source) : source.slice(0, bang);
    rest = rest.slice(end + 1).trimStart();
  }
  const params = [];
  let command = "";
  while (rest) {
    if (command && rest.startsWith(":")) {
      params.push(rest.slice(1));
      break;
    }
    const end = rest.indexOf(" ");
    const word = end === -1 ? rest : rest.slice(0, end);
    if (command) params.push(word);
    else command = word.toUpperCase();
    rest = end === -1 ? "" : rest.slice(end + 1).trimStart();
  }
  return command ? { tags, nick, command, params } : null;
}

// IRC USERNOTICE msg-ids whose EventSub `notice_type` is spelled differently; others are the same word.
const NOTICE_TYPES = {
  subgift: "sub_gift",
  submysterygift: "community_sub_gift",
  giftpaidupgrade: "gift_paid_upgrade",
  anongiftpaidupgrade: "gift_paid_upgrade",
  primepaidupgrade: "prime_paid_upgrade",
  communitypayforward: "pay_it_forward",
  standardpayforward: "pay_it_forward",
  bitsbadgetier: "bits_badge_tier",
  charitydonation: "charity_donation",
};
const ANNOUNCEMENT_COLOR = /^[A-Z]{1,16}$/;

const tag = (tags, name, pattern) => {
  const value = tags.get(name);
  return value !== undefined && pattern.test(value) ? value : null;
};

function parseBadges(tags) {
  const info = new Map();
  for (const entry of (tags.get("badge-info") || "").split(",")) {
    const slash = entry.indexOf("/");
    if (slash > 0) info.set(entry.slice(0, slash), entry.slice(slash + 1));
  }
  const badges = [];
  for (const entry of (tags.get("badges") || "").split(",")) {
    const slash = entry.indexOf("/");
    if (slash <= 0) continue;
    const setId = entry.slice(0, slash);
    const id = entry.slice(slash + 1);
    if (!BADGE_PART.test(setId) || !BADGE_PART.test(id)) continue;
    badges.push({ set_id: setId, id, info: info.get(setId) ?? "" });
  }
  return badges;
}

function textFragments(text) {
  const fragments = [];
  let last = 0;
  for (const match of text.matchAll(MENTION)) {
    // Only a standalone @word, as Twitch marks it; never the middle of an address.
    if (match.index > 0 && !/\s/.test(text[match.index - 1])) continue;
    if (match.index > last) fragments.push({ type: "text", text: text.slice(last, match.index) });
    const name = match[1];
    fragments.push({
      type: "mention",
      text: match[0],
      mention: { user_id: "", user_login: name.toLowerCase(), user_name: name },
    });
    last = match.index + match[0].length;
  }
  if (last < text.length) fragments.push({ type: "text", text: text.slice(last) });
  return fragments;
}

// Ranges are inclusive Unicode code point offsets into the message text.
function buildFragments(text, emotes, gifs) {
  let ranges = [];
  for (const entry of (emotes || "").split("/")) {
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const id = entry.slice(0, colon);
    if (!EMOTE_ID.test(id)) continue;
    for (const span of entry.slice(colon + 1).split(",")) {
      const match = /^(\d+)-(\d+)$/.exec(span);
      if (match) ranges.push({ id, start: Number(match[1]), end: Number(match[2]) });
    }
  }
  if (!ranges.length && !gifs) return textFragments(text);
  ranges.sort((a, b) => a.start - b.start);
  const points = Array.from(text);
  let cursor = 0;
  for (const { start, end } of ranges) {
    if (start < cursor || end < start || end >= points.length) {
      ranges = [];
      break;
    }
    cursor = end + 1;
  }
  if (gifs) addGifRanges(ranges, gifs, points.length);
  if (!ranges.length) return textFragments(text);
  const fragments = [];
  cursor = 0;
  for (const { id, url, start, end } of ranges) {
    if (start > cursor) fragments.push(...textFragments(points.slice(cursor, start).join("")));
    const name = points.slice(start, end + 1).join("");
    fragments.push(
      url
        ? { type: "gif", text: name, gif: { id, url } }
        : { type: "emote", text: name, emote: { id, emote_set_id: "", owner_id: "", format: ["static"] } },
    );
    cursor = end + 1;
  }
  if (cursor < points.length) fragments.push(...textFragments(points.slice(cursor).join("")));
  return fragments;
}

// Native `gifs` tag: comma-separated `start-end|id|url`. Each entry is judged alone, so a bad, untrusted or
// overlapping one stays caption text without disturbing valid neighbouring emotes or gifs.
function addGifRanges(ranges, gifs, length) {
  const before = ranges.length;
  for (const entry of gifs.split(",")) {
    const [span, id, rawUrl, extra] = entry.split("|");
    const match = /^(\d+)-(\d+)$/.exec(span);
    if (!match || extra !== undefined || !EMOTE_ID.test(id ?? "")) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (end < start || end >= length) continue;
    if (ranges.some((range) => start <= range.end && end >= range.start)) continue;
    const url = twitchGifUrl(rawUrl);
    if (url) ranges.push({ id, url, start, end });
  }
  if (ranges.length > before) ranges.sort((a, b) => a.start - b.start);
}

function replyFrom(tags) {
  const id = tag(tags, "reply-parent-msg-id", MESSAGE_ID);
  const userId = tag(tags, "reply-parent-user-id", USER_ID);
  if (!id || !userId) return null;
  const login = (tags.get("reply-parent-user-login") || "").toLowerCase();
  return {
    parent_message_id: id,
    parent_message_body: tags.get("reply-parent-msg-body") || "",
    parent_user_id: userId,
    parent_user_login: LOGIN.test(login) ? login : "",
    parent_user_name: tags.get("reply-parent-display-name") || login,
    thread_message_id: tag(tags, "reply-thread-parent-msg-id", MESSAGE_ID) || id,
    thread_user_id: tag(tags, "reply-thread-parent-user-id", USER_ID) || userId,
    thread_user_login: (tags.get("reply-thread-parent-user-login") || login).toLowerCase(),
    thread_user_name: tags.get("reply-thread-parent-display-name") || tags.get("reply-parent-display-name") || login,
  };
}

/** Converts a parsed PRIVMSG/USERNOTICE for `broadcasterId` into an EventSub-shaped notification, else null. */
export function toNotification(line, broadcasterId) {
  const { tags, nick, command, params } = line;
  if (command !== "PRIVMSG" && command !== "USERNOTICE") return null;
  if (tags.get("room-id") !== broadcasterId) return null;
  const messageId = tag(tags, "id", MESSAGE_ID);
  const sent = Number(tags.get("tmi-sent-ts")) || Number(tags.get("rm-received-ts"));
  if (!messageId || !Number.isSafeInteger(sent) || sent <= 0) return null;
  const login = (tags.get("login") || nick).toLowerCase();
  const userId = tag(tags, "user-id", USER_ID);
  let text = params[1] ?? "";
  if (text.startsWith(ACTION_PREFIX)) text = text.slice(ACTION_PREFIX.length, text.endsWith("\u0001") ? -1 : undefined);

  const event = {
    broadcaster_user_id: broadcasterId,
    message_id: messageId,
    chatter_user_id: userId ?? "",
    chatter_user_login: LOGIN.test(login) ? login : "",
    chatter_user_name: tags.get("display-name") || login,
    color: tag(tags, "color", COLOR) ?? "",
    badges: parseBadges(tags),
    message: { text, fragments: text ? buildFragments(text, tags.get("emotes"), tags.get("gifs")) : [] },
  };
  const sourceRoom = tag(tags, "source-room-id", USER_ID);
  const sourceId = tag(tags, "source-id", MESSAGE_ID);
  if (sourceRoom && sourceId && sourceRoom !== broadcasterId) {
    event.source_broadcaster_user_id = sourceRoom;
    event.source_message_id = sourceId;
  }

  if (command === "USERNOTICE") {
    const system = tags.get("system-msg") || "";
    if (!system && !text) return null;
    event.system_message = system;
    // A Shared Chat copy names its original notice in source-msg-id.
    const shared = tags.get("msg-id") === "sharedchatnotice";
    const msgId = (shared ? tags.get("source-msg-id") : tags.get("msg-id")) || "";
    const type = Object.hasOwn(NOTICE_TYPES, msgId) ? NOTICE_TYPES[msgId] : msgId;
    event.notice_type = shared && type ? `shared_chat_${type}` : type;
    if (type === "announcement") event[event.notice_type] = { color: tag(tags, "msg-param-color", ANNOUNCEMENT_COLOR) };
    return { type: "channel.chat.notification", event, timestamp: new Date(sent).toISOString() };
  }
  if (!userId) return null;
  const reply = replyFrom(tags);
  if (reply) event.reply = reply;
  const bits = Number(tags.get("bits"));
  if (Number.isSafeInteger(bits) && bits > 0) event.cheer = { bits };
  return { type: "channel.chat.message", event, timestamp: new Date(sent).toISOString() };
}

// The base URL and timeout may be overridden by isolated loopback fixtures, never via IPC.
export function createRecentMessages({ baseUrl = RECENT_MESSAGES_URL, timeoutMs = 10_000 } = {}) {
  const base = baseUrl.replace(/\/$/, "");

  return {
    /**
     * Oldest-first notifications for one room; `incomplete` when the service reported it may have gaps, and
     * `truncated` when a full page came back, so older messages in the requested window may be missing.
     */
    async load({ login, broadcasterId, limit, after, before }) {
      const query = new URLSearchParams({
        limit: String(limit),
        hide_moderation_messages: "true",
        hide_moderated_messages: "true",
      });
      if (after !== undefined) query.set("after", String(after));
      if (before !== undefined) query.set("before", String(before));
      let response;
      try {
        response = await fetch(`${base}/${encodeURIComponent(login)}?${query}`, {
          headers: { accept: "application/json", "user-agent": USER_AGENT },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw historyError(error?.name === "TimeoutError" ? "timeout" : "network");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw historyError(response.status === 403 ? "channel_ignored" : response.status >= 500 ? "unavailable" : "rejected");
      }
      let body;
      try {
        body = await response.json();
      } catch {
        throw historyError("invalid_response");
      }
      if (!Array.isArray(body?.messages) || body.messages.length > MAX_LINES) throw historyError("invalid_response");

      const events = [];
      for (const raw of body.messages) {
        if (typeof raw !== "string" || raw.length > MAX_LINE_LENGTH) continue;
        const line = parseIrcLine(raw);
        const notification = line && toNotification(line, broadcasterId);
        if (notification) events.push(notification);
      }
      // Per the service's guidelines its error fields are informational, except `channel_not_joined`: the service
      // is (re)joining the channel, so its history may have gaps or not cover the requested window.
      const incomplete = body.error_code === "channel_not_joined";
      return { events, incomplete, truncated: body.messages.length >= limit };
    },
  };
}

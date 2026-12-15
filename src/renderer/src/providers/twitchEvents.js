import { convertSecondsToHumanReadable, messageRemovalNotice } from "../utils/ChatUtils";
import { appendTwitchMessage, twitchId, twitchNotice } from "./twitchMessages.js";

const REWARD_WINDOW = 60_000;
const RESULT_MS = 30_000;
const SHARED_CHAT = "shared_chat_";
const MOD_ACTIONS = {
  ban: (name) => `banned ${name}`,
  timeout: (name, seconds) => `timed out ${name} for ${convertSecondsToHumanReadable(seconds)}`,
  unban: (name) => `unbanned ${name}`,
  untimeout: (name) => `removed the timeout on ${name}`,
  warn: (name) => `warned ${name}`,
};
const HOLD_LABELS = {
  held: "Your message is being held for review",
  denied: "Your message was denied by a moderator",
  invalid: "Your held message expired",
};
const GOAL_NAMES = {
  follow: "Follower goal",
  subscription: "Subscription points goal",
  subscription_count: "Subscription goal",
  new_subscription: "New subscription points goal",
  new_subscription_count: "New subscription goal",
  new_bit: "Bits goal",
  new_cheerer: "Cheerer goal",
};
const HYPE_TYPES = { treasure: "Treasure Hype Train", golden_kappa: "Golden Kappa Hype Train", mythic: "Mythic Hype Train" };
const amountLabel = ({ value, decimal_places, currency }) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency,
    minimumFractionDigits: decimal_places,
    maximumFractionDigits: decimal_places,
  }).format(value / 10 ** decimal_places);

function noticeRow(room, message, type, content, notice = {}) {
  const row = twitchNotice(room.id, content);
  row.created_at = message.timestamp || row.created_at;
  if (type) row.notice = { type, ...notice };
  return row;
}

const rowsPatch = (state, id, rows) => ({ messages: { ...state.messages, [id]: rows } });

function seenBefore(seen, id) {
  if (seen.has(id)) return true;
  seen.add(id);
  if (seen.size > 256) seen.delete(seen.values().next().value);
  return false;
}

function holdMessage(state, room, message, completedHolds) {
  const { event, type } = message;
  const id = `twitch-hold:${event.message_id}`;
  const rows = state.messages[room.id] ?? [];
  const index = rows.findIndex((row) => row.id === id);
  const status = type === "channel.chat.user_message_hold" ? "held" : event.status;
  if (status === "held" ? completedHolds.has(id) : seenBefore(completedHolds, id)) return state;
  if (status === "approved") {
    if (index === -1) return state;
    return rowsPatch(state, room.id, rows.filter((_, position) => position !== index));
  }
  if (!Object.hasOwn(HOLD_LABELS, status) || rows.some((row) => row.id === event.message_id)) return state;
  const { text, fragments } = event.message;
  const row = noticeRow(room, message, "automod", HOLD_LABELS[status], { system: HOLD_LABELS[status], text });
  row.id = id;
  row.fragments = fragments;
  const ownId = twitchId(event.user_id);
  const pendingIndex = index === -1 ? rows.findLastIndex((candidate) =>
    candidate.id.startsWith("twitch-pending:") && candidate.sender.id === ownId && candidate.content.trim() === text.trim() &&
    (candidate.state === "pending" || candidate.failureReason === "dropped") &&
    Math.abs(Date.parse(row.created_at) - Date.parse(candidate.created_at)) <= REWARD_WINDOW,
  ) : index;
  if (pendingIndex === -1) return appendTwitchMessage(state, room, row);
  const next = rows.slice();
  row.arrival = rows[pendingIndex].arrival;
  next[pendingIndex] = row;
  return rowsPatch(state, room.id, next);
}

export function createTwitchRoomEvents() {
  const pendingTitles = [];
  const completedHolds = new Set();
  const seenRedemptions = new Set();
  const seenDonations = new Set();
  const goals = new Map();
  let hype;

  function redemption(state, room, message) {
    const { event } = message;
    if (seenBefore(seenRedemptions, event.id)) return state;
    const { reward } = event;
    if (!event.user_input) {
      const name = event.user_name || event.user_login;
      const row = noticeRow(room, message, "reward", `${name} redeemed ${reward.title} · ${reward.cost.toLocaleString()} points`);
      row.sender = { ...row.sender, username: event.user_login, displayName: name };
      return appendTwitchMessage(state, room, row);
    }
    const at = Date.parse(event.redeemed_at || message.timestamp);
    const userId = twitchId(event.user_id);
    const text = event.user_input.trim();
    const rows = state.messages[room.id];
    const index = rows?.findLastIndex((row) =>
      row.rewardId === reward.id && !row.rewardTitle && row.sender.id === userId && row.content.trim() === text &&
      Math.abs(Date.parse(row.created_at) - at) <= REWARD_WINDOW,
    ) ?? -1;
    if (index !== -1) {
      const next = rows.slice();
      next[index] = { ...rows[index], rewardTitle: reward.title };
      const patch = rowsPatch(state, room.id, next);
      const mentions = state.mentions[room.id];
      if (mentions?.some(({ message }) => message.id === next[index].id)) {
        patch.mentions = {
          ...state.mentions,
          [room.id]: mentions.map((mention) => mention.message.id === next[index].id ? { ...mention, message: next[index] } : mention),
        };
      }
      return patch;
    }
    while (pendingTitles.length && (pendingTitles[0].at < at - REWARD_WINDOW || pendingTitles.length >= 64)) pendingTitles.shift();
    pendingTitles.push({ at, userId, text, rewardId: reward.id, title: reward.title });
    return state;
  }

  return {
    applyRewardTitle(row) {
      if (!row.rewardId || row.rewardTitle || !pendingTitles.length) return;
      const at = Date.parse(row.created_at);
      const text = row.content.trim();
      const index = pendingTitles.findIndex((entry) =>
        entry.rewardId === row.rewardId && entry.userId === row.sender.id && entry.text === text && Math.abs(entry.at - at) <= REWARD_WINDOW,
      );
      if (index !== -1) row.rewardTitle = pendingTitles.splice(index, 1)[0].title;
    },
    event(state, room, message) {
      const { event, type, timestamp } = message;
      const append = (kind, content, notice) => appendTwitchMessage(state, room, noticeRow(room, message, kind, content, notice));
      switch (type) {
        case "channel.chat.clear": {
          const row = twitchNotice(room.id, "Chat was cleared by a moderator");
          // Exclude the notice from this clear without protecting it from a later clear.
          row.created_at = new Date((Date.parse(timestamp) || Date.now()) + 1).toISOString();
          return appendTwitchMessage(state, room, row);
        }
        case "channel.chat.clear_user_messages":
          return message.typedModeration ? state : append(
            "moderation", messageRemovalNotice(event.target_user_name || event.target_user_login),
            { action: "messages_removed" },
          );
        case "channel.moderate": {
          const shared = event.action.startsWith(SHARED_CHAT);
          const action = shared ? event.action.slice(SHARED_CHAT.length) : event.action;
          if (!Object.hasOwn(MOD_ACTIONS, action)) return state;
          const target = event[event.action];
          const name = target.user_name || target.user_login;
          const seconds = target.expires_at ? Math.max(0, Math.round((Date.parse(target.expires_at) - Date.parse(timestamp)) / 1000)) : 0;
          const reason = target.reason || target.chat_rules_cited?.join(", ");
          const moderator = event.moderator_user_name || event.moderator_user_login;
          const content = `${moderator} ${MOD_ACTIONS[action](name, seconds)}${reason ? `: ${reason}` : ""}`;
          const row = noticeRow(room, message, "moderation", content, { action, shared, targetUser: name });
          if (shared) row.sourceLogin = event.source_broadcaster_user_login;
          return appendTwitchMessage(state, room, row);
        }
        case "channel.chat.user_message_hold":
        case "channel.chat.user_message_update":
          return holdMessage(state, room, message, completedHolds);
        case "channel.channel_points_custom_reward_redemption.add":
          return redemption(state, room, message);
        case "channel.hype_train.begin":
        case "channel.hype_train.progress":
        case "channel.hype_train.end": {
          const ended = type === "channel.hype_train.end";
          const began = type === "channel.hype_train.begin";
          const same = hype?.id === event.id;
          if (same && (hype.ended || began || (!ended && event.level <= hype.level))) return state;
          hype = { id: event.id, level: event.level, ended };
          if (!same && !began && !ended) return state;
          const name = `${event.is_shared_train ? "Shared " : ""}${HYPE_TYPES[event.type] ?? "Hype Train"}`;
          return append("hype_train", ended ? `${name} ended at level ${event.level}` :
            began ? `${name} started at level ${event.level}` : `${name} reached level ${event.level}`);
        }
        case "channel.goal.begin":
        case "channel.goal.progress":
        case "channel.goal.end": {
          const started = type === "channel.goal.begin";
          const ended = type === "channel.goal.end";
          const previous = goals.get(event.id);
          if (previous?.ended || (!ended && (started ? previous : previous?.amount === event.current_amount))) return state;
          goals.set(event.id, { amount: event.current_amount, ended });
          if (goals.size > 32) goals.delete(goals.keys().next().value);
          const name = event.description || GOAL_NAMES[event.type] || "Goal";
          const action = ended ? (event.is_achieved ? "reached" : "ended") : started ? "started" : "progress";
          return append("goal_progress", `${name} ${action} · ${event.current_amount.toLocaleString()} / ${event.target_amount.toLocaleString()}`);
        }
        case "channel.charity_campaign.start":
          return append("charity", `Charity campaign started for ${event.charity_name}`);
        case "channel.charity_campaign.donate":
          return seenBefore(seenDonations, event.id) ? state :
            append("charity", `${event.user_name || event.user_login} donated ${amountLabel(event.amount)} to ${event.charity_name}`);
        case "channel.charity_campaign.stop":
          return append("charity", `Charity campaign for ${event.charity_name} ended · ${amountLabel(event.current_amount)} raised`);
        case "channel.ad_break.begin":
          return append("ad_break", `${event.is_automatic ? "Scheduled ad break" : "Ad break"} started · ${convertSecondsToHumanReadable(event.duration_seconds)}`);
        case "channel.shoutout.create":
          return append("shoutout", `Shoutout sent to ${event.to_broadcaster_user_name || event.to_broadcaster_user_login}`);
        case "channel.shoutout.receive":
          return append("shoutout", `Shoutout received from ${event.from_broadcaster_user_name || event.from_broadcaster_user_login}`);
        default:
          return state;
      }
    },
  };
}

export function twitchOverlay(message, previous) {
  const { type, event } = message;
  const now = Date.now();
  const received = Date.parse(message.timestamp) || now;
  const started = Date.parse(event.started_at);
  const prediction = type.startsWith("channel.prediction.");
  const same = previous?.id === event.id;
  if (same && previous.finished) return null;
  if (previous && !same && previous.started > started) return null;
  const ended = type.endsWith(".end");
  const locked = type.endsWith(".lock");
  if (same && (previous.locked || previous.expired) && !ended) return null;
  const remaining = (iso) => Math.max(0, Date.parse(iso) - received);
  const duration = (iso) => Math.max(0, (Date.parse(iso) - started) / 1000);
  const marker = { id: event.id, started, finished: ended, locked };
  if (!prediction) {
    const endsAt = ended ? now : now + remaining(event.ends_at);
    return {
      marker,
      expiresIn: endsAt - now + RESULT_MS,
      details: {
        shownAt: event.id,
        title: event.title,
        options: event.choices.map(({ id, title, votes }) => ({ id, label: title, votes: votes ?? 0 })),
        endsAt,
        duration: ended ? 0 : duration(event.ends_at),
        has_voted: false,
        finished: ended,
      },
    };
  }
  const canceled = ended && event.status === "canceled";
  const total = event.outcomes.reduce((sum, outcome) => sum + (outcome.channel_points ?? 0), 0);
  return {
    marker,
    expiresIn: ended ? RESULT_MS : null,
    details: {
      shownAt: event.id,
      userVote: null,
      prediction: {
        id: event.id,
        title: event.title,
        state: canceled ? "CANCELED" : ended ? "RESOLVED" : locked ? "LOCKED" : "ACTIVE",
        endsAt: ended || locked ? now : now + remaining(event.locks_at),
        duration: ended || locked ? 0 : duration(event.locks_at),
        winning_outcome_id: event.winning_outcome_id,
        outcomes: event.outcomes.map(({ id, title, channel_points: points = 0 }) => ({
          id, title, total_vote_amount: points, return_rate: points > 0 ? total / points : null,
        })),
      },
    },
  };
}

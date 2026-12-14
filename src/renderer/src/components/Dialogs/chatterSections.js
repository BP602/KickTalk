// Builds the chatters dialog's two lists. `chatters` are Kick message senders; `stvUsers` come from
// utils/stvChannelPresence. Each list holds everyone of its kind, so its count matches the stat above it: a 7TV user
// who also chatted is in both, and their chatted row carries their 7TV entry as `stv` (null for chatters 7TV has not
// seen). `query` filters both lists case-insensitively by username (and 7TV display name).
export function chatterSections(chatters, stvUsers, query = "") {
  const matches = chatterSearch(query);
  const stvById = new Map(stvUsers.map((user) => [user.kickId, user]));

  return {
    chatted: chatters
      .filter((chatter) => matches(chatter.username))
      .map((chatter) => ({ chatter, stv: stvById.get(String(chatter.id)) ?? null })),
    chattedTotal: chatters.length,
    watching: stvUsers.filter((user) => matches(user.username, user.displayName)),
    watchingTotal: stvUsers.length,
  };
}

export function chatterSearch(query) {
  const needle = query.trim().toLowerCase();
  return (...names) => !needle || names.some((name) => name?.toLowerCase().includes(needle));
}

// The timeline is already memory-only and bounded. Use the latest identity for each sender still in it.
export function observedTwitchChatters(rows) {
  const senders = new Map();
  for (const { platform, type, state, sender } of rows) {
    if (platform !== "twitch" || (type !== "message" && type !== "reply") || (state && state !== "sent")) continue;
    if (sender?.id && sender.username) senders.set(sender.id, sender);
  }
  return Array.from(senders.values(), ({ id, username, displayName }) => ({
    id, username, displayName: displayName || username,
  }));
}

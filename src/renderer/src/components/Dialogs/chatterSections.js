// Builds the chatters dialog's two lists. `chatters` are Kick message senders; `stvUsers` come from
// utils/stvChannelPresence. Each list holds everyone of its kind, so its count matches the stat above it: a 7TV user
// who also chatted is in both, and their chatted row carries their 7TV entry as `stv` (null for chatters 7TV has not
// seen). `query` filters both lists case-insensitively by username (and 7TV display name).
export function chatterSections(chatters, stvUsers, query = "") {
  const needle = query.trim().toLowerCase();
  const matches = (...names) => !needle || names.some((name) => name?.toLowerCase().includes(needle));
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

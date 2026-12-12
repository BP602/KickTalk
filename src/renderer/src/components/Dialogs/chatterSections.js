// Splits the chatters dialog into its two lists. `chatters` are Kick message senders; `stvUsers` come from
// useStvChannelPresence. A 7TV user who also chatted is listed once, under chatted, with their 7TV entry as `stv` (null
// for chatters 7TV has not seen). `query` filters both lists case-insensitively by username (and 7TV display name).
export function chatterSections(chatters, stvUsers, query = "") {
  const needle = query.trim().toLowerCase();
  const matches = (...names) => !needle || names.some((name) => name?.toLowerCase().includes(needle));
  const stvById = new Map(stvUsers.map((user) => [user.kickId, user]));
  const chatterIds = new Set(chatters.map((chatter) => String(chatter.id)));
  const watching = stvUsers.filter((user) => !chatterIds.has(user.kickId));

  return {
    chatted: chatters
      .filter((chatter) => matches(chatter.username))
      .map((chatter) => ({ chatter, stv: stvById.get(String(chatter.id)) ?? null })),
    chattedTotal: chatters.length,
    watching: watching.filter((user) => matches(user.username, user.displayName)),
    watchingTotal: watching.length,
  };
}

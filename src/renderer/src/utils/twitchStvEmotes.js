import { useMemo } from "react";
import useChatStore from "../providers/ChatProvider";

// 7TV emotes in a Twitch room: the global and channel sets the Twitch store loads for the room, then the signed-in
// user's personal sets, in the same order Kick rooms combine them. Every row of a room renders from the same
// combined array and name index, so both are cached by the arrays they were built from.

const EMPTY = Object.freeze([]);
const combined = new WeakMap();
const indexes = new WeakMap();

function combine(channel, personal) {
  if (!personal.length) return channel;
  if (!channel.length) return personal;
  let byPersonal = combined.get(channel);
  if (!byPersonal) combined.set(channel, (byPersonal = new WeakMap()));
  let sets = byPersonal.get(personal);
  if (!sets) byPersonal.set(personal, (sets = [...channel, ...personal]));
  return sets;
}

export function useTwitchStvEmotes(roomId) {
  const channel = useChatStore((state) => state.twitchStvEmotes?.[roomId] ?? EMPTY);
  const personal = useChatStore((state) => (Array.isArray(state.personalEmoteSets) ? state.personalEmoteSets : EMPTY));
  return useMemo(() => combine(channel, personal), [channel, personal]);
}

/**
 * Emote name to the shape the 7TV `Emote` component renders. A later set wins a shared name, so a channel emote
 * shadows a global one and a personal emote shadows both, as 7TV resolves them.
 */
export function stvEmoteIndex(sets) {
  if (!sets.length) return null;
  let index = indexes.get(sets);
  if (index) return index;
  index = new Map();
  for (const set of sets) {
    for (const emote of set?.emotes ?? EMPTY) {
      if (!emote?.id || typeof emote.name !== "string" || !emote.name) continue;
      index.set(emote.name, {
        id: emote.id,
        name: emote.name,
        flags: emote.flags,
        // 7TV v3 active-emote flag bit 0 is zero-width; the other bits do not change rendering.
        isZeroWidth: (emote.flags & 1) === 1,
        width: emote.file?.width || 28,
        height: emote.file?.height || 28,
        file: emote.file,
        alias: emote.alias,
        owner: emote.owner,
        added_timestamp: emote.added_timestamp,
        platform: "7tv",
      });
    }
  }
  indexes.set(sets, index);
  return index;
}

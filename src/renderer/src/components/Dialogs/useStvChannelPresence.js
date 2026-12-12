import { useEffect, useMemo, useState } from "react";
import { buildBadgeFromData, buildPaintFromData } from "../../providers/CosmeticsProvider";

export const STV_EVENT_API = "wss://events.7tv.io/v3";
const RECONNECT_MS = 5_000;

const emptySeen = (channel) => ({ channel, users: new Map(), paints: new Map(), badges: new Map() });

// The Kick identity and selected 7TV paint and badge of the user an entitlement dispatch names, or null when they have
// no Kick connection.
export function presenceUser(body) {
  const user = body?.object?.user;
  const kick = user?.connections?.find((connection) => connection.platform === "KICK");
  if (!user?.id || !kick?.id || !kick.username) return null;
  return {
    kickId: String(kick.id),
    username: kick.username,
    displayName: kick.display_name || kick.username,
    paintId: user.style?.paint_id || null,
    badgeId: user.style?.badge_id || null,
  };
}

// The paint or badge a cosmetic dispatch defines, keyed by kind, or null for anything else.
const cosmeticDefinition = (body) => {
  const object = body?.object;
  if (!object || object.user) return null;
  const build = { PAINT: buildPaintFromData, BADGE: buildBadgeFromData }[object.kind];
  const cosmetic = build?.(object.data);
  return cosmetic ? { key: object.kind === "PAINT" ? "paints" : "badges", cosmetic } : null;
};

// Kick users 7TV reports in a channel while the calling window is open, each with their 7TV paint and badge (or null).
// 7TV announces a user's entitlements to a channel each time their client sends presence there, so the list fills over
// the first minute or so. Users without 7TV badges, paints or personal emotes never appear. Dispatches name no channel,
// so this opens its own connection subscribed to the one channel instead of sharing the chat window's. The same
// subscription sends each paint and badge definition before the first entitlement that uses it.
// `onSubscribed(channel)` runs each time 7TV confirms the subscription, so a presence sent from it is seen by this list.
export function useStvChannelPresence(kickChannelUserId, onSubscribed) {
  const channel = kickChannelUserId ? String(kickChannelUserId) : null;
  const [seen, setSeen] = useState(() => emptySeen(null));

  useEffect(() => {
    if (!channel) return undefined;
    let socket;
    let retry;
    let stopped = false;
    const current = (prev) => (prev.channel === channel ? prev : emptySeen(channel));

    const connect = () => {
      socket = new WebSocket(STV_EVENT_API);
      socket.onmessage = ({ data }) => {
        let message;
        try {
          message = JSON.parse(data);
        } catch {
          return;
        }
        if (message.op === 1) {
          const condition = { platform: "KICK", ctx: "channel", id: channel };
          socket.send(JSON.stringify({ op: 35, d: { type: "entitlement.*", condition } }));
          return;
        }
        if (message.op === 5 && message.d?.command === "SUBSCRIBE") {
          onSubscribed?.(channel);
          return;
        }
        if (message.op !== 0) return;

        if (message.d?.type === "cosmetic.create") {
          const definition = cosmeticDefinition(message.d.body);
          if (!definition) return;
          const { key, cosmetic } = definition;
          setSeen((prev) => {
            const base = current(prev);
            if (base[key].has(cosmetic.id)) return prev;
            return { ...base, [key]: new Map(base[key]).set(cosmetic.id, cosmetic) };
          });
          return;
        }

        if (message.d?.type !== "entitlement.create") return;
        const user = presenceUser(message.d.body);
        if (!user) return;
        // 7TV repeats each user's entitlements on every presence; only a new user or a changed style updates the list.
        setSeen((prev) => {
          const base = current(prev);
          const known = base.users.get(user.kickId);
          if (known && known.paintId === user.paintId && known.badgeId === user.badgeId) return prev;
          return { ...base, users: new Map(base.users).set(user.kickId, user) };
        });
      };
      socket.onclose = () => {
        if (!stopped) retry = setTimeout(connect, RECONNECT_MS);
      };
    };

    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket.onclose = null;
      socket.close();
    };
  }, [channel, onSubscribed]);

  return useMemo(() => {
    if (seen.channel !== channel) return [];
    return [...seen.users.values()].map(({ paintId, badgeId, ...user }) => ({
      ...user,
      paint: (paintId && seen.paints.get(paintId)) || null,
      badge: (badgeId && seen.badges.get(badgeId)) || null,
    }));
  }, [seen, channel]);
}

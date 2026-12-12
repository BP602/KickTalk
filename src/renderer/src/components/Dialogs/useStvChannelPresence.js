import { useEffect, useMemo, useState } from "react";

export const STV_EVENT_API = "wss://events.7tv.io/v3";
const RECONNECT_MS = 5_000;

// The Kick identity of the 7TV user an entitlement dispatch names, or null when it has no Kick connection.
export function presenceUser(body) {
  const user = body?.object?.user;
  const kick = user?.connections?.find((connection) => connection.platform === "KICK");
  if (!user?.id || !kick?.id || !kick.username) return null;
  return { kickId: String(kick.id), username: kick.username, displayName: kick.display_name || kick.username };
}

// Kick users 7TV reports in a channel while the calling window is open. 7TV announces a user's entitlements to a
// channel each time their client sends presence there, so the list fills over the first minute or so. Users without
// 7TV badges, paints or personal emotes never appear. Dispatches name no channel, so this opens its own connection
// subscribed to the one channel instead of sharing the chat window's.
export function useStvChannelPresence(kickChannelUserId) {
  const channel = kickChannelUserId ? String(kickChannelUserId) : null;
  const [seen, setSeen] = useState({ channel: null, users: new Map() });

  useEffect(() => {
    if (!channel) return undefined;
    let socket;
    let retry;
    let stopped = false;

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
        if (message.op !== 0 || message.d?.type !== "entitlement.create") return;
        const user = presenceUser(message.d.body);
        if (!user) return;
        // 7TV repeats each user's entitlements on every presence; only a new user changes the list.
        setSeen((prev) => {
          if (prev.channel === channel && prev.users.has(user.kickId)) return prev;
          const users = new Map(prev.channel === channel ? prev.users : undefined);
          return { channel, users: users.set(user.kickId, user) };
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
  }, [channel]);

  return useMemo(() => (seen.channel === channel ? [...seen.users.values()] : []), [seen, channel]);
}

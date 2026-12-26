import { useEffect, useState } from "react";
import { IconButton } from "@carbon/react";
import { UserIcon, UsersIcon } from "@phosphor-icons/react";
import useChatStore, { roomRates } from "../../providers/ChatProvider";
import { getStvPresence, subscribeStvPresence } from "../../utils/stvChannelPresence";
import { observedTwitchChatters } from "../Dialogs/chatterSections";
import { openTwitchChatterCard } from "../../utils/twitchUserCard";
import { buildAppendDelta, extendHash, hashList } from "@utils/chattersSync.js";

const compactCount = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const SYNC_MS = 1_000;
const EMPTY = [];

// The singleton dialog follows the rooms it was opened for, even after the opening tab or pane unmounts.
let stopCurrentSync;

const twitchViewerCount = (room) =>
  room && room.live !== false && Number.isSafeInteger(room.viewers) && room.viewers >= 0 ? room.viewers : null;

const sameTwitchPrefix = (a, b, length) => {
  if (a.length < length || b.length < length) return false;
  for (let index = 0; index < length; index++) {
    const left = a[index];
    const right = b[index];
    if (left.id !== right.id || left.username !== right.username || left.displayName !== right.displayName) {
      return false;
    }
  }
  return true;
};

const sameTwitchChatters = (a, b) => a.length === b.length && sameTwitchPrefix(a, b, a.length);

function openChatters(kick, twitch) {
  stopCurrentSync?.();
  const bridge = window.app.chattersDialog;
  const sessionId = crypto.randomUUID();
  const kickRoomId = kick?.chatroomId;
  const twitchRoomId = twitch?.id;
  const stvChannelId = kick?.channelUserId;
  let messagesPerSecond = roomRates.read(kickRoomId, twitchRoomId);
  const readKick = (state) => ({
    chatters: state.chatters[kickRoomId] ?? EMPTY,
    stvUsers: getStvPresence(stvChannelId),
  });
  const findTwitchRoom = (state) => state.chatrooms.find((room) => room.id === twitchRoomId);
  const state = useChatStore.getState();
  let twitchRoom = twitch && findTwitchRoom(state);
  const readTwitch = (state) => {
    const status = !twitchRoom ? "room-closed" : state.twitchStatus.account ? "ready" : "signed-out";
    const room = status === "ready" ? twitchRoom : null;
    const rows = room && state.messages[twitchRoomId];
    return {
      status,
      live: room?.live ?? null,
      viewers: twitchViewerCount(room),
      chatters: rows?.length ? observedTwitchChatters(rows) : EMPTY,
    };
  };
  const listState = (list, kind) => ({ list, hash: hashList(list, kind) });
  const kickLists = kick && readKick(state);
  const twitchList = twitch && readTwitch(state);
  let kickChatters = kick ? listState(kickLists.chatters, "kick") : null;
  let kickStvUsers = kick ? listState(kickLists.stvUsers, "stv") : null;
  let twitchChatters = twitch ? listState(twitchList.chatters, "twitch") : null;
  let twitchMeta = twitch ? { status: twitchList.status, live: twitchList.live, viewers: twitchList.viewers } : null;
  let twitchChanged = false;
  let sequence = 0;
  let forceFull = false;
  let lastSync = Date.now();
  let timer;

  const buildListUpdate = (current, next, kind, full, same = null) => {
    if (next === current.list) {
      return full ? { update: next, state: current } : null;
    }
    if (full) return { update: next, state: { list: next, hash: hashList(next, kind) } };
    const delta = buildAppendDelta(current.list, next, kind, current.hash);
    if (delta) {
      return { update: delta, state: { list: next, hash: extendHash(current.hash, delta.append, kind) } };
    }
    if (same && same(next, current.list)) return null;
    return { update: next, state: { list: next, hash: hashList(next, kind) } };
  };

  const sync = () => {
    timer = undefined;
    lastSync = Date.now();
    const current = useChatStore.getState();
    const update = {};
    const full = forceFull;
    forceFull = false;
    if (kick) {
      const next = readKick(current);
      const kickUpdate = { chatroomId: kickRoomId };
      let changed = false;
      const chatters = buildListUpdate(kickChatters, next.chatters, "kick", full);
      if (chatters) {
        kickUpdate.chatters = chatters.update;
        kickChatters = chatters.state;
        changed = true;
      }
      const stvUsers = buildListUpdate(kickStvUsers, next.stvUsers, "stv", full);
      if (stvUsers) {
        kickUpdate.stvUsers = stvUsers.update;
        kickStvUsers = stvUsers.state;
        changed = true;
      }
      if (changed) update.kick = kickUpdate;
    }
    if (twitch && (full || twitchChanged)) {
      twitchChanged = false;
      const next = readTwitch(current);
      const metaChanged = full ||
        next.status !== twitchMeta.status ||
        next.live !== twitchMeta.live ||
        next.viewers !== twitchMeta.viewers;
      let chatters;
      if (full) {
        const same = next.chatters === twitchChatters.list;
        chatters = {
          update: next.chatters,
          state: same ? twitchChatters : { list: next.chatters, hash: hashList(next.chatters, "twitch") },
        };
      } else if (next.status !== "ready") {
        const same = next.chatters === twitchChatters.list;
        if (metaChanged || !same) {
          chatters = {
            update: next.chatters,
            state: same ? twitchChatters : { list: next.chatters, hash: hashList(next.chatters, "twitch") },
          };
        }
      } else {
        chatters = buildListUpdate(twitchChatters, next.chatters, "twitch", false, sameTwitchChatters);
      }
      if (metaChanged || chatters) {
        const nextMeta = { status: next.status, live: next.live, viewers: next.viewers };
        const twitchUpdate = { ...nextMeta };
        if (chatters) {
          twitchUpdate.chatters = chatters.update;
          twitchChatters = chatters.state;
        }
        twitchMeta = nextMeta;
        update.twitch = twitchUpdate;
      }
    }
    const rate = roomRates.read(kickRoomId, twitchRoomId);
    if (full || rate !== messagesPerSecond) {
      messagesPerSecond = rate;
      update.messagesPerSecond = rate;
    }
    if (update.kick || update.twitch || update.messagesPerSecond !== undefined) {
      sequence += 1;
      update.sequence = sequence;
      bridge.update(sessionId, update);
    }
    // Keep aging the last minute of activity even after new chatters stop arriving.
    if (rate > 0) schedule();
  };
  const schedule = () => {
    timer ??= setTimeout(sync, Math.max(0, lastSync + SYNC_MS - Date.now()));
  };
  const offStore = useChatStore.subscribe((next, prev) => {
    if (twitch) {
      const accountChanged = next.twitchStatus.account?.id !== prev.twitchStatus.account?.id;
      const nextRoom = next.chatrooms === prev.chatrooms ? twitchRoom : findTwitchRoom(next);
      const availabilityChanged = Boolean(nextRoom) !== Boolean(twitchRoom);
      const viewershipChanged = nextRoom?.live !== twitchRoom?.live || nextRoom?.viewers !== twitchRoom?.viewers;
      twitchRoom = nextRoom;
      if (accountChanged || (availabilityChanged && !twitchRoom)) {
        // Clear without waiting for the batch, including when a closed room's rows have not been removed yet.
        clearTimeout(timer);
        twitchChanged = true;
        sync();
        return;
      }
      if (availabilityChanged || viewershipChanged || next.messages[twitchRoomId] !== prev.messages[twitchRoomId]) {
        twitchChanged = true;
        schedule();
      }
    }
    if (kick && (next.chatters[kickRoomId] !== prev.chatters[kickRoomId] ||
      next.messages[kickRoomId] !== prev.messages[kickRoomId])) schedule();
  });
  const offStv = stvChannelId ? subscribeStvPresence(stvChannelId, schedule) : null;
  const offResync = bridge.onResync?.(({ sessionId: requested }) => {
    if (requested !== sessionId) return;
    forceFull = true;
    clearTimeout(timer);
    timer = undefined;
    sync();
  }) ?? null;
  const offTwitchUser = twitch
    ? bridge.onTwitchUser(async ({ sessionId: requested, userId }) => {
        if (requested !== sessionId) return;
        const settings = await window.app.store.get();
        if (stopCurrentSync === stop) openTwitchChatterCard({ roomId: twitchRoomId, senderId: userId, settings });
      })
    : null;
  const stop = () => {
    if (stopCurrentSync !== stop) return;
    stopCurrentSync = undefined;
    clearTimeout(timer);
    offStore();
    offStv?.();
    offResync?.();
    offTwitchUser?.();
    offClosed();
  };
  const offClosed = bridge.onClosed((closedSession) => {
    if (sessionId === closedSession) stop();
  });
  stopCurrentSync = stop;
  if (messagesPerSecond > 0) schedule();
  void bridge.open({
    sessionId,
    messagesPerSecond,
    ...(kick && { kick: { ...kick, ...kickLists } }),
    ...(twitch && { twitch: { name: twitch.username, ...twitchList } }),
  }).then((opened) => { if (!opened) stop(); }, stop);
}

// Carbon keeps closed tooltips mounted. Only sample while the user is reading one.
function RateLabel({ kickId, twitchId }) {
  const [rate, setRate] = useState(() => roomRates.read(kickId, twitchId));
  useEffect(() => {
    const timer = setInterval(() => setRate(roomRates.read(kickId, twitchId)), SYNC_MS);
    return () => clearInterval(timer);
  }, [kickId, twitchId]);
  return <span>{rate} msg/s · last 60s</span>;
}

// Paired counts are summed, not deduplicated. Don't present an unavailable count as zero.
export default function ChattersButton({
  chatroomId,
  streamerData,
  userChatroomInfo,
  channel7TVEmotes,
  twitchRoom,
  kickViewers = null,
  showStatus = false,
  live,
  consoleStyle = false,
  liquidGlassStyle = false,
  isLive = false,
}) {
  const [showRate, setShowRate] = useState(false);
  const twitchSignedIn = useChatStore((state) => Boolean(twitchRoom && state.twitchStatus.account));
  const twitchViewers = twitchSignedIn ? twitchViewerCount(twitchRoom) : null;
  const hasBothCounts = kickViewers !== null && twitchViewers !== null;
  const viewers = hasBothCounts ? kickViewers + twitchViewers : kickViewers ?? twitchViewers;
  const viewerCount = viewers === null ? null : `${viewers.toLocaleString()} ${viewers === 1 ? "viewer" : "viewers"}`;
  const paired = chatroomId != null && twitchRoom;
  const source = paired && !hasBothCounts ? (kickViewers !== null ? "Kick: " : "Twitch: ") : "";
  const chattersLabel = viewerCount === null ? "Chatters" : `Chatters (${source}${viewerCount}${hasBothCounts ? " across Kick and Twitch" : ""})`;
  // `live` is true, false or undefined (not yet known). The visible status word is not part of Carbon's accessible name.
  const status = live === true ? "LIVE" : live === false ? "OFFLINE" : "—";
  const label = showStatus ? `${chattersLabel}, ${live === true ? "live" : live === false ? "offline" : "live status unknown"}` : chattersLabel;
  const onClick = () => {
    const kick = chatroomId == null ? null : {
      chatroomId,
      channelUserId: streamerData?.user_id,
      name: streamerData?.user?.username || "",
      livestreamId: streamerData?.livestream?.id ?? null,
      subscriberBadges: streamerData?.subscriber_badges,
      userChatroomInfo,
      channel7TVEmotes,
      viewers: kickViewers,
    };
    setShowRate(false);
    openChatters(kick, twitchRoom);
  };

  return (
    <IconButton
      kind="ghost"
      size="sm"
      label={showRate ? (
        <>{label}<br /><RateLabel key={`${chatroomId}/${twitchRoom?.id}`} kickId={chatroomId} twitchId={twitchRoom?.id} /></>
      ) : label}
      align="bottom-end"
      onMouseEnter={() => setShowRate(true)}
      onMouseLeave={() => setShowRate(false)}
      onFocus={() => setShowRate(true)}
      onBlur={() => setShowRate(false)}
      onClick={onClick}
      className={viewers === null ? "chattersBtn chatMinorIconBtn" : "chattersBtn chattersBtnWithCount chatMinorIconBtn"}>
      {consoleStyle ? (
        <span className="consoleViewers" aria-hidden="true">
          <UsersIcon size={14} weight="fill" />
          {viewers === null ? (
            <span>Chatters</span>
          ) : (
            <>
              <span className="consoleViewersFull">{viewerCount}</span>
              <span className="consoleViewersCompact">{compactCount.format(viewers)}</span>
            </>
          )}
        </span>
      ) : showStatus ? (
        <span className="swissStatus" data-live={live} aria-hidden="true">
          {status}
          {viewerCount && <span className="swissViewers">/ &nbsp;{viewerCount}</span>}
        </span>
      ) : liquidGlassStyle ? (
        <span className="lgHeaderViewers" aria-hidden="true">
          <span className={isLive || viewers !== null ? "lgLiveDot isLive" : "lgLiveDot"} />
          <span>{viewerCount ?? "Chatters"}</span>
        </span>
      ) : (
        <>
          {viewers !== null && <span className="chattersBtnCount" aria-hidden="true">{compactCount.format(viewers)}</span>}
          <UserIcon size={14} aria-hidden="true" />
        </>
      )}
    </IconButton>
  );
}

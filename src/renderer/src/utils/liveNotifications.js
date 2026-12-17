// A live event older than this is a replayed or stale one, not a stream that just started.
export const LIVE_NOTIFICATION_MAX_AGE_MS = 5 * 60 * 1000;

export const getLiveNotificationStreamers = (liveNotifications) =>
  Array.isArray(liveNotifications?.streamers) ? liveNotifications.streamers : [];

// Opt-ins are per room: a Kick room by its numeric id, a Twitch room by "twitch:<user id>".
export const LIVE_ROOM_ID = /^(?:\d{1,20}|twitch:\d{1,20})$/;

// `chatroomIds` is one room id or a tab's ids; a combined tab is switched on only when both of its rooms are.
export const isLiveNotificationEnabled = (liveNotifications, chatroomIds) => {
  const streamers = getLiveNotificationStreamers(liveNotifications);
  const ids = [chatroomIds].flat();
  return ids.length > 0 && ids.every((id) => streamers.includes(String(id)));
};

export const withLiveNotification = (liveNotifications, chatroomIds, enabled) => {
  const ids = [chatroomIds].flat().map(String);
  const others = getLiveNotificationStreamers(liveNotifications).filter((streamer) => !ids.includes(streamer));
  return { ...liveNotifications, streamers: enabled ? [...others, ...ids] : others };
};

export const setLiveNotification = async (chatroomIds, enabled) => {
  const current = await window.app.store.get("liveNotifications");
  const next = withLiveNotification(current, chatroomIds, enabled);
  await window.app.store.set("liveNotifications", next);
  return next;
};

export const getStreamerName = (room) =>
  room?.platform === "twitch"
    ? room.displayName || room.username
    : room?.streamerData?.user?.username || room?.username || room?.displayName;

const isRoomLive = (room) => (room?.platform === "twitch" ? room.live === true : room?.isStreamerLive === true);

// The other room of a combined tab. A combined tab is already live while either of its rooms is.
export const isPartnerLive = ({ chatrooms, pairs }, chatroomId) => {
  const id = String(chatroomId);
  const pair = (pairs || []).find((entry) => entry.combined && (String(entry.kickId) === id || String(entry.twitchId) === id));
  if (!pair) return false;
  const otherId = String(String(pair.kickId) === id ? pair.twitchId : pair.kickId);
  return isRoomLive((chatrooms || []).find((room) => String(room.id) === otherId));
};

// The Settings window cannot rely on the shared localStorage (signed-out preloads clear it), so the
// main window hands it this roster when opening the dialog: one entry per tab, in tab order, as the navbar
// shows them. A combined tab lists both of its rooms in `ids`.
export const getLiveNotificationRoster = (chatrooms, pairs = []) => {
  const rooms = [...(chatrooms || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
  const byId = new Map(rooms.map((room) => [room.id, room]));
  const children = new Map();
  for (const pair of pairs || []) {
    if (pair.combined && byId.has(pair.kickId) && byId.has(pair.twitchId)) children.set(pair.kickId, byId.get(pair.twitchId));
  }
  const hidden = new Set([...children.values()].map((room) => room.id));
  return rooms
    .filter((room) => !hidden.has(room.id))
    .map((room) => {
      const child = children.get(room.id);
      const platforms = child ? " (Kick + Twitch)" : room.platform === "twitch" ? " (Twitch)" : "";
      return {
        id: String(room.id),
        ids: (child ? [room.id, child.id] : [room.id]).map(String),
        name: `${getStreamerName(room)}${platforms}`,
      };
    });
};

// Plays the user's notification sound at their volume.
export const playNotificationAudio = async (settings) => {
  const soundUrl = await window.app.notificationSounds.getSoundUrl(settings?.soundFile);
  const audio = new Audio(soundUrl);
  audio.volume = settings?.volume || 0.1;
  await audio.play();
};

// Resolves an id received over IPC (always a string) to the id the chatroom is stored under.
export const findChatroomId = (chatrooms, id) => (chatrooms || []).find((room) => String(room.id) === String(id))?.id;

const hasLivestreamId = (livestream) => livestream?.id !== undefined && livestream?.id !== null;

/**
 * Whether a live push event is an offline-to-live transition worth announcing.
 * Initial fetches never reach this check; they update room state without a push event. A Twitch room must
 * be known offline: its first status report after opening only fills the room in.
 *
 * @param {object} args
 * @param {object} args.previousRoom room state before the event was applied
 * @param {object} args.livestream livestream payload carried by the event (`id`, `created_at`, `session_title`)
 * @param {string|number|undefined} args.lastNotifiedId livestream id already announced for this room
 * @param {boolean} [args.partnerLive] the other room of a combined tab is already live
 * @param {number} args.now current time in ms
 */
export const isWentLiveTransition = ({ previousRoom, livestream, lastNotifiedId, partnerLive = false, now }) => {
  if (!previousRoom || partnerLive) return false;
  // Kick publishes each go-live twice, one copy without the broadcast id. That copy marks the room live but
  // cannot be announced, so a Kick room only counts as already live once its broadcast is known.
  const alreadyLive =
    previousRoom.platform === "twitch"
      ? previousRoom.live !== false
      : previousRoom.isStreamerLive === true && hasLivestreamId(previousRoom.streamerData?.livestream);
  if (alreadyLive || !hasLivestreamId(livestream)) return false;
  if (lastNotifiedId !== undefined && String(lastNotifiedId) === String(livestream.id)) return false;

  const startedAt = Date.parse(livestream.created_at);
  if (Number.isFinite(startedAt) && now - startedAt > LIVE_NOTIFICATION_MAX_AGE_MS) return false;
  return true;
};

/**
 * Announces a streamer going live when the user opted that streamer in and the event is a real
 * offline-to-live transition. `announced` maps chatroom id to the last announced livestream id.
 * The sound follows the existing notification settings (`notifications.enabled` and `.sound`).
 */
export const announceWentLive = async ({
  previousRoom,
  livestream,
  announced,
  partnerLive = false,
  playSound = playNotificationAudio,
  app = window.app,
  now = Date.now(),
}) => {
  const chatroomId = String(previousRoom?.id);
  const lastNotifiedId = announced.get(chatroomId);
  if (!isWentLiveTransition({ previousRoom, livestream, lastNotifiedId, partnerLive, now })) return false;
  announced.set(chatroomId, livestream.id);

  const [liveNotifications, notifications] = await Promise.all([
    app.store.get("liveNotifications"),
    app.store.get("notifications"),
  ]);
  if (!isLiveNotificationEnabled(liveNotifications, chatroomId)) return false;

  await app.liveNotification.show({
    chatroomId,
    streamerName: getStreamerName(previousRoom),
    streamTitle: livestream.session_title,
  });
  if (notifications?.enabled !== false && notifications?.sound !== false) await playSound(notifications);
  return true;
};

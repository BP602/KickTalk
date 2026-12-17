import { isTwitchId } from "./twitchMessages";

// Moderation actions of the signed-in Twitch account in the chat window: whether it may moderate a room, and the
// actions themselves. The permission is the user's opt-in (`twitchStatus.moderation`) plus the room being the
// account's own or one it moderates; main checks the opt-in and the account again and Twitch has the last word.

const NUMERIC_ID = /^\d{1,20}$/;
const ACTIONS = new Set(["delete", "timeout", "ban", "unban", "pin", "unpin"]);
// Reasons that mean the account may not read the room's pin at all, so a pin shown before is dropped.
const PIN_DENIED = new Set(["unauthenticated", "account_changed", "moderation_off", "room_closed", "not_moderator"]);

/** How long a pin from KickTalk lasts, in seconds: 20 minutes, as on Kick. */
export const TWITCH_PIN_SECONDS = 1200;

// What the user is told when Twitch or main refuses an action, by the reason `twitchModerate` reports.
const FAILURES = {
  unauthenticated: "Sign in to Twitch to moderate.",
  account_changed: "Twitch account changed. Try again.",
  moderation_off: "Turn on Moderation actions in Settings → Accounts.",
  room_closed: "This chat is closed.",
  not_moderator: "You are not a moderator here.",
  already_banned: "User is already banned.",
  not_banned: "User is not banned.",
  protected: "Twitch does not allow this action on this user.",
  not_found: "Message not found. It may be too old.",
  already_pinned: "This message is already pinned.",
  not_pinned: "This message is no longer pinned.",
  conflict: "Someone else is changing this user. Try again.",
  rate_limited: "Twitch is rate limiting. Try again shortly.",
  busy: "Another action is in progress.",
  invalid_request: "Twitch rejected this action.",
  rejected: "Twitch rejected this action.",
  uncertain: "Couldn’t confirm the action. Check chat before trying again.",
};

export const twitchModerationFailure = (reason) => FAILURES[reason] ?? FAILURES.uncertain;

const bareId = (id) => (isTwitchId(id) ? id.slice("twitch:".length) : id);
const emptyModerated = { accountId: null, ids: [] };

const readModerated = (value) =>
  value &&
  (value.accountId === null || (typeof value.accountId === "string" && NUMERIC_ID.test(value.accountId))) &&
  Array.isArray(value.ids) &&
  value.ids.every((id) => typeof id === "string" && NUMERIC_ID.test(id))
    ? { accountId: value.accountId, ids: value.ids }
    : emptyModerated;

const readPin = (pin) =>
  pin && typeof pin === "object" && typeof pin.messageId === "string" && pin.sender && typeof pin.sender.displayName === "string"
    ? pin
    : null;

export function createTwitchModerationSlice(set, get) {
  // Per room, the latest pin read; an older answer arriving later is dropped.
  const pinReads = new Map();
  const setPin = (roomId, pin) => {
    if ((get().twitchPins[roomId] ?? null) === pin) return;
    set((state) => ({ twitchPins: { ...state.twitchPins, [roomId]: pin } }));
  };

  return {
    // The channels the signed-in account moderates, as main last read them from Twitch.
    twitchModeratedRooms: emptyModerated,

    // Room ID to the message pinned there (main's `readPin` shape) or null, read only while the account may moderate
    // the room: Twitch shows the pin to moderators alone and sends no event when it changes.
    twitchPins: {},

    /** Reads the message pinned in `roomId` (`twitch:<id>`) again. */
    refreshTwitchPin: async (roomId) => {
      const state = get();
      if (!state.canModerateTwitch(roomId)) {
        setPin(roomId, null);
        return;
      }
      const read = (pinReads.get(roomId) ?? 0) + 1;
      pinReads.set(roomId, read);
      let result;
      try {
        result = await globalThis.window.app.twitch.pinned({
          accountId: String(state.twitchStatus.account.id),
          broadcasterId: bareId(roomId),
        });
      } catch {
        return;
      }
      if (pinReads.get(roomId) !== read) return;
      // A failed read keeps the pin shown unless the account may no longer read it.
      if (result?.ok === true) setPin(roomId, readPin(result.pin));
      else if (PIN_DENIED.has(result?.reason)) setPin(roomId, null);
    },

    _setTwitchModerated: (snapshot) => set({ twitchModeratedRooms: readModerated(snapshot) }),

    /** Whether the signed-in account has opted in to moderation actions and may moderate `roomId` (`twitch:<id>`). */
    canModerateTwitch: (roomId) => {
      const { twitchStatus, twitchModeratedRooms } = get();
      const accountId = twitchStatus?.account?.id;
      if (twitchStatus?.moderation !== true || !accountId || !isTwitchId(roomId)) return false;
      const id = bareId(roomId);
      if (id === String(accountId)) return true;
      return twitchModeratedRooms.accountId === String(accountId) && twitchModeratedRooms.ids.includes(id);
    },

    /**
     * Deletes, pins (for `duration` seconds) or unpins a message (`messageId`), or times out (`duration` in
     * seconds), bans or unbans `userId` in `roomId`. `roomId` and `userId` may carry the `twitch:` prefix. Resolves
     * `{ ok: true }` or `{ ok: false, reason }`, where `reason` is a short code (see `twitchModerationFailure`).
     */
    twitchModerate: async ({ roomId, action, userId, messageId, duration, reason } = {}) => {
      const state = get();
      const accountId = state.twitchStatus?.account?.id;
      if (!accountId) return { ok: false, reason: "unauthenticated" };
      if (!ACTIONS.has(action) || !isTwitchId(roomId)) return { ok: false, reason: "invalid_request" };
      if (state.twitchStatus.moderation !== true) return { ok: false, reason: "moderation_off" };
      if (!state.canModerateTwitch(roomId)) return { ok: false, reason: "not_moderator" };
      const payload = {
        accountId: String(accountId),
        broadcasterId: bareId(roomId),
        action,
        ...(userId !== undefined && { userId: bareId(userId) }),
        ...(messageId !== undefined && { messageId }),
        ...(duration !== undefined && { duration }),
        ...(reason !== undefined && { reason }),
      };
      let result;
      try {
        result = await globalThis.window.app.twitch.moderate(payload);
      } catch {
        return { ok: false, reason: "uncertain" };
      }
      if (result?.ok !== true) return { ok: false, reason: typeof result?.reason === "string" ? result.reason : "uncertain" };
      if (action === "pin" || action === "unpin") {
        if (action === "unpin" && get().twitchPins[roomId]?.messageId === messageId) setPin(roomId, null);
        void get().refreshTwitchPin(roomId);
      }
      return { ok: true };
    },
  };
}

/** Follows the channels the account moderates; returns the function that stops it. */
export function startTwitchModeration(useChatStore) {
  const bridge = globalThis.window?.app?.twitch;
  if (!bridge?.onModeratedChanged) return () => {};
  let version = 0;
  const apply = (snapshot) => {
    version++;
    useChatStore.getState()._setTwitchModerated(snapshot);
  };
  const off = bridge.onModeratedChanged(apply);
  const read = version;
  void bridge.moderatedChannels().then(
    (snapshot) => {
      // A change pushed meanwhile is newer than this read.
      if (version === read) apply(snapshot);
    },
    () => {},
  );
  return off;
}

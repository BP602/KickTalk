import { useEffect } from "react";
import { createStore, useStore } from "zustand";
import { chatroomErrorHandler, getChatSendFailure } from "../utils/chatErrors";
import { announceWentLive, isPartnerLive, playNotificationAudio } from "../utils/liveNotifications";
import { withRefreshedProfilePic } from "../utils/chatroomProfile";
import { livestreamFromEvent, livestreamFromRoomInfo, usableThumbnail } from "../utils/livestream";
import { noteNetworkRecovered } from "../utils/networkRecovery";
import { startPageLifecycleTelemetry } from "../telemetry/pageLifecycleTelemetry";
import { createChatPipelineWatchdog } from "../telemetry/chatPipeline";

// Helper function to safely compare chatroom IDs and report mismatches
const safeChatroomIdMatch = (roomId, chatroomId, context = 'unknown') => {
  // Twitch ids are 'twitch:<broadcasterId>' strings: compare them exactly, never through a numeric parse.
  if (isTwitchRoomId(roomId) || isTwitchRoomId(chatroomId)) return roomId === chatroomId;

  const numericRoomId = typeof roomId === 'string' ? parseInt(roomId, 10) : roomId;
  const numericChatroomId = typeof chatroomId === 'string' ? parseInt(chatroomId, 10) : chatroomId;

  const match = numericRoomId === numericChatroomId;

  // Report type mismatches to telemetry
  if (!match && roomId == chatroomId) {
    console.warn('[SafeChatroomMatch] Type mismatch detected:', {
      context,
      roomId,
      chatroomId,
      roomIdType: typeof roomId,
      chatroomIdType: typeof chatroomId
    });

    window.app?.telemetry?.recordError?.(new Error('Chatroom ID type mismatch'), {
      operation: context,
      roomId: String(roomId),
      chatroomId: String(chatroomId),
      roomIdType: typeof roomId,
      chatroomIdType: typeof chatroomId,
      severity: 'warning',
      category: 'chatroom_id_type_mismatch'
    });
  }

  return match;
};

// A Kick poll has no id: its title, duration and option labels identify it across updates.
const pollKey = (poll) => JSON.stringify([poll.title, poll.duration, poll.options.map((option) => option.label)]);
// Kick's web chat keeps a resolved prediction's result up for 30 seconds.
const PREDICTION_RESULT_MS = 30_000;
const predictionPool = (prediction) => prediction.outcomes.reduce((sum, outcome) => sum + (Number(outcome.total_vote_amount) || 0), 0);
const predictionExpiryTimers = new Map();
const clearPredictionExpiry = (chatroomId) => {
  clearTimeout(predictionExpiryTimers.get(String(chatroomId)));
  predictionExpiryTimers.delete(String(chatroomId));
};

// Per room, the timer that removes a poll once its results have been shown.
const pollExpiryTimers = new Map();
const clearPollExpiry = (chatroomId) => {
  clearTimeout(pollExpiryTimers.get(String(chatroomId)));
  pollExpiryTimers.delete(String(chatroomId));
};

import queueChannelFetch from "@utils/fetchQueue";
import ConnectionManager from "@utils/services/connectionManager";
import useCosmeticsStore from "./CosmeticsProvider";
import { sendUserPresence } from "@utils/services/seventv/stvAPI";
import { createKickPresenceScheduler, isMessageOnScreen } from "../utils/kickPresence.js";
import { getKickTalkDonators } from "@utils/services/kick/kickAPI";
import { DEFAULT_CHAT_HISTORY_LENGTH } from "@utils/constants";
import { createMentionRegex } from "@utils/regex";
import dayjs from "dayjs";
import { recordChatModeFeatureUsage } from "../telemetry/chatModeTelemetry";
import { createRoomViews, nextArrival, roomLimitError, roomWithKey, saveRoomPairs, visibleRoomId } from "./roomViews.js";
import {
  expandStoredRoom,
  hasInlineEmoteFields,
  migrateSavedChatrooms,
  persistableRoom,
  primeSavedChatrooms,
  replaceSavedChatrooms,
  STORAGE_VERSION,
  updateSavedChatrooms,
  updateSavedRoomEmotes,
} from "./chatroomStorage.js";
import { createTwitchSlice, startTwitch } from "./twitchSlice.js";
import { createTwitchModerationSlice, startTwitchModeration } from "./twitchModeration.js";
import { appendTwitchMessage, twitchNotice } from "./twitchMessages.js";
import { createRoomRates } from "../utils/chatRates.js";
import { isTwitchRoomId } from "../utils/splitPaneLayout.js";
import { createNotificationSettingsMirror } from "../utils/notificationSettings.js";
import { createKickBurst } from "../utils/kickBurst.js";
import { captureKickHistory, createKickHistoryRecovery, kickMessageKey, mergeKickHistory } from "./kickHistoryRecovery.js";

// Kick realtime, cosmetics, and presence updates only use Kick rooms.
const isKickRoom = (room) => room != null && room.platform !== "twitch" && !isTwitchRoomId(room.id);

// Room membership changes only when the chatrooms array is replaced, so cache its Kick id set.
const kickRoomIds = new WeakMap();
const hasKickRoom = (chatrooms, chatroomId) => {
  let ids = kickRoomIds.get(chatrooms);
  if (!ids) {
    ids = new Set();
    for (const room of chatrooms) {
      if (isKickRoom(room)) ids.add(String(room.id));
    }
    kickRoomIds.set(chatrooms, ids);
  }
  return ids.has(String(chatroomId));
};

// Kick prefixes gateway events with the channel; only the final segment names the event.
const eventNameOf = (event) => {
  const separator = event.lastIndexOf("\\");
  return separator === -1 ? event : event.slice(separator + 1);
};

// Only React selectors are coalesced. Rate meters and other imperative subscribers need every row.
const reactListeners = new Set();
const notifyReact = () => { for (const listener of reactListeners) listener(); };
let reactDeferred = false;
let reactDirty = false;
// A visible-list commit can cost more than a whole delivery slice. Limit intermediate
// paints while catching up, but always publish the last slice and all non-burst updates.
const BURST_PAINT_INTERVAL_MS = 64;
let lastBurstPaint = -Infinity;
const kickBurst = createKickBurst({
  onSliceStart() { reactDeferred = true; },
  onSliceEnd(more) {
    reactDeferred = false;
    if (!reactDirty) return;
    const now = performance.now();
    if (more && now - lastBurstPaint < BURST_PAINT_INTERVAL_MS) return;
    lastBurstPaint = now;
    reactDirty = false;
    notifyReact();
  },
});
const kickEventEffects = new Map();

const effectsForKickRoom = (key) => {
  let effects = kickEventEffects.get(key);
  if (!effects) kickEventEffects.set(key, (effects = { active: true }));
  return effects;
};

const invalidateKickEffects = (key) => {
  const effects = kickEventEffects.get(key);
  if (!effects) return;
  effects.active = false;
  kickEventEffects.delete(key);
};

const resetKickDelivery = () => {
  kickBurst.reset();
  for (const effects of kickEventEffects.values()) effects.active = false;
  kickEventEffects.clear();
};

const queueKickMessages = (get, deliver) => async (chatroomId, eventDetail) => {
  const key = String(chatroomId);
  if (!hasKickRoom(get().chatrooms, key)) return;
  const { event, data } = eventDetail;
  const eventName = eventNameOf(event);
  const receivedAt = Date.now();
  const arrival = nextArrival();
  // Visible rooms keep the ordinary inline path: undefined opts out of the
  // burst scheduler's quiet/inline budget. A queued same-room backlog still
  // blocks inline delivery (submit only runs inline with no lane), so new
  // visible messages cannot overtake messages already waiting for that room.
  return kickBurst.submit(key, () => deliver(chatroomId, key, eventName, data, receivedAt, arrival),
    eventName === "ChatMessageEvent" && !isRoomOnScreen(get(), chatroomId) ? receivedAt : undefined);
};

const sameRoomId = (left, right) => left === right || (left != null && right != null && String(left) === String(right));

// A room is on screen when it is the main room or a split pane, or when it is the Twitch half of a
// combined pair whose Kick anchor is on screen.
const isRoomOnScreen = (state, roomId) => {
  if (roomId == null) return false;
  const shown = (id) => {
    if (id == null) return false;
    if (sameRoomId(id, state.currentChatroomId)) return true;
    const splits = state.splitPaneChatrooms;
    if (!splits?.length) return false;
    return splits.includes(id) || splits.some((splitId) => sameRoomId(splitId, id));
  };
  if (shown(roomId)) return true;
  const pairs = state.pairs;
  if (!pairs?.length) return false;
  return pairs.some(
    (pair) => pair.combined && sameRoomId(pair.twitchId, roomId) && shown(pair.kickId),
  );
};

// Rows of a combined pair's Twitch half become read once the pair shares an on-screen pane.
const markVisiblePairsRead = (store) => {
  const state = store.getState();
  const stale = (state.pairs || []).filter(
    (pair) =>
      pair.combined && isRoomOnScreen(state, pair.twitchId) && state.messages[pair.twitchId]?.some((row) => !row.isRead),
  );
  if (!stale.length) return;
  store.setState((current) => {
    const messages = { ...current.messages };
    for (const { twitchId } of stale) {
      messages[twitchId] = (messages[twitchId] || []).map((row) => (row.isRead ? row : { ...row, isRead: true }));
    }
    return { messages };
  });
};

const saveChatrooms = (rooms) => {
  replaceSavedChatrooms(rooms);
};

// Persist membership and Twitch channel metadata, not its changing live status or viewer count.
const chatroomsChanged = (rooms, previous) =>
  rooms.length !== previous.length || rooms.some((room, index) => {
    const old = previous[index];
    return room.id !== old.id || (room !== old && room.platform === "twitch" && (
      room.displayName !== old.displayName || room.customDisplayName !== old.customDisplayName ||
      room.avatar !== old.avatar || room.title !== old.title || room.slug !== old.slug
    ));
  });

// Renderer tracing helpers (no direct imports to avoid ESM/CSP issues)
const getRendererTracer = () =>
  (typeof window !== 'undefined' && (window.__KT_TRACER__ || window.__KT_TRACE_API__?.trace?.getTracer?.('kicktalk-renderer'))) || null;

const startSpan = (name, attributes = {}, parentSpan = null) => {
  try {
    const tracer = getRendererTracer();
    if (!tracer || typeof tracer.startSpan !== 'function') return null;
    const api = typeof window !== 'undefined' ? window.__KT_TRACE_API__ : null;
    const parentContext = parentSpan && api
      ? api.trace.setSpan(api.context.active(), parentSpan) : undefined;
    const span = tracer.startSpan(name, {}, parentContext);
    try {
      if (span && attributes && typeof attributes === 'object') {
        Object.entries(attributes).forEach(([k, v]) => {
          try { span.setAttribute(k, v); } catch {}
        });
      }
    } catch {}
    return span;
  } catch {
    return null;
  }
};

const endSpanOk = (span) => {
  try { span?.setStatus?.({ code: 0 }); } catch {}
  try { span?.end?.(); } catch {}
};

const endSpanError = (span, err) => {
  try { span?.setStatus?.({ code: 2, message: (err && (err.message || String(err))) || '' }); } catch {}
  try { span?.end?.(); } catch {}
};

// Send failures use only fixed reasons/codes; leave unrelated tracing callers unchanged.
const endSendSpanError = (span, failure) => {
  try {
    span?.setAttribute?.('error.type', failure.code);
    if (failure.status !== undefined) span?.setAttribute?.('http.response.status_code', failure.status);
    if (failure.code === 'SEND_TIMEOUT') span?.setAttribute?.('message.delivery', 'unconfirmed');
    span?.setStatus?.({ code: 2, message: failure.reason });
  } catch {}
  try { span?.end?.(); } catch {}
};

// Kick chat messages dispatched by the realtime client must reach the store. A stall exports
// one chat.pipeline.stalled span and its end one chat.pipeline.recovered span; healthy rooms export nothing.
const chatPipeline = createChatPipelineWatchdog({
  emit: (name, attributes) => {
    const span = startSpan(name, attributes);
    if (name === 'chat.pipeline.stalled') endSpanError(span, { message: name });
    else endSpanOk(span);
  },
  context: () => ({ 'app.window.visibility': typeof document === 'undefined' ? 'unknown' : document.visibilityState }),
});
// Read by the main process when the user creates a problem report.
if (typeof window !== 'undefined') window.__KT_CHAT_PIPELINE__ = Object.freeze({ snapshot: () => chatPipeline.snapshot() });

// Every message goes to its sender's log, which the user dialog shows; replies also go to their thread's log.
const logChatMessage = (chatroomId, message) => {
  if (message.platform === "twitch") return;
  const entry = { chatroomId, userId: message.sender.id, message };
  if (message?.type === "reply") window.app.replyLogs.add(entry);
  window.app.logs.add(entry);
};

const applyRealtimeMessage = (get, chatroomId, message, pending, effects) => {
  const { addMessage, messages } = get();
  addMessage(chatroomId, message, effects);
  if (get().messages[chatroomId] !== messages[chatroomId]) chatPipeline.applied(chatroomId);
  else if (pending) chatPipeline.skipped(chatroomId);
};

const checkSendResponse = (response, span) => {
  if (response?.sendError) throw response.sendError;
  const status = response?.status;
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    try { span?.setAttribute?.('http.response.status_code', status); } catch {}
  }
  // Some legacy bridge responses resolve an auth rejection instead of throwing.
  if (response?.data?.status?.code === 401) {
    throw { code: 'Unauthorized', status, showLoginMessage: true };
  }
};

// Private per-action state follows row copies, without retaining removed rows in a registry.
const SEND_LIFECYCLE = Symbol('sendLifecycle');

const recordSendOutcome = (lifecycle, outcome, cause) => {
  if (!lifecycle || lifecycle.outcomes.has(outcome)) return;
  lifecycle.outcomes.add(outcome);
  const elapsed = (Date.now() - lifecycle.startTime) / 1000;
  const duration = outcome === 'attempted' || !Number.isFinite(elapsed) ? 0 : Math.max(0, elapsed);
  try {
    const pending = window.app?.telemetry?.recordSendOutcome?.({
      outcome, messageType: lifecycle.messageType, duration,
      ...(cause ? { cause } : {}),
    });
    // Telemetry must never surface as an unhandled rejection.
    pending?.catch?.(() => {});
  } catch {}
};

const beginSend = (chatroomId, content, operation, sendContext) => {
  const operationId = generateTempId();
  sendContext.operationId = operationId;
  const opSpan = startSpan(`chat.${operation}`, {
    'chat.id': chatroomId,
    'message.length': (content || '').trim().length,
    'message.operation_id': operationId,
  }, sendContext.parentSpan);
  try { sendContext.parentSpan?.setAttribute?.('message.operation_id', operationId); } catch {}
  const lifecycle = {
    operation, operationId, opSpan, sendContext, startTime: Date.now(),
    messageType: operation === 'send' ? 'regular' : 'reply',
    outcomes: new Set(), confirmed: false, timeoutId: undefined,
  };
  recordSendOutcome(lifecycle, 'attempted');
  return lifecycle;
};

const correlateOptimisticSend = (message, lifecycle) => {
  message[SEND_LIFECYCLE] = lifecycle;
  lifecycle.tempId = message.tempId;
  lifecycle.sendContext.tempId = message.tempId;
  try {
    lifecycle.opSpan?.setAttribute?.('message.temp_id', message.tempId);
    lifecycle.opSpan?.addEvent?.('optimistic.add', { 'message.temp_id': message.tempId });
    lifecycle.sendContext.parentSpan?.setAttribute?.('message.temp_id', message.tempId);
  } catch {}
};

const finishSendConfirmation = (lifecycle, result) => {
  if (!lifecycle) return;
  clearTimeout(lifecycle.timeoutId);
  lifecycle.timeoutId = undefined;
  lifecycle.stopWatching?.();
  lifecycle.stopWatching = undefined;

  const onDelivery = lifecycle.sendContext.onDelivery;
  if (onDelivery) {
    delete lifecycle.sendContext.onDelivery;
    onDelivery(result ?? { ok: false, code: 'UNKNOWN_SEND_ERROR' });
  }
};

const cancelConfirmationTimeout = (message) => finishSendConfirmation(message?.[SEND_LIFECYCLE]);

const cancelConfirmationTimeouts = (roomMessages) => {
  for (const messages of Object.values(roomMessages)) messages.forEach(cancelConfirmationTimeout);
};

const confirmSend = (message) => {
  const lifecycle = message?.[SEND_LIFECYCLE];
  if (!lifecycle || lifecycle.confirmed) return;
  lifecycle.confirmed = true;
  finishSendConfirmation(lifecycle, { ok: true });
  recordSendOutcome(lifecycle, 'confirmed');
  const span = startSpan(`chat.${lifecycle.operation}.confirmed`, {
    'chat.id': message.chatroom_id,
    'message.operation_id': lifecycle.operationId,
    'message.temp_id': lifecycle.tempId,
    'message.delivery': 'confirmed',
  }, lifecycle.opSpan);
  endSpanOk(span);
};

// chatroom id -> last livestream id announced as "went live", so repeated events stay silent
const announcedLivestreams = new Map();

// Kick's go-live events carry no thumbnail, and it can take a while after the stream starts for one to exist.
// Ask for the channel's room info again (which carries the loadable v1 thumbnail) until the live room has one.
const THUMBNAIL_REFRESH_DELAYS_MS = [5_000, 30_000, 90_000];
// chatroom id -> the one refresh chain for its current broadcast. The chain's owner object holds the pending
// timer and stays registered from the first wait until the chain ends, so only the owner retries or clears.
const thumbnailRefreshes = new Map();

const findKickRoom = (get, chatroomId) =>
  get().chatrooms.find((room) => String(room.id) === String(chatroomId));

const sameBroadcastId = (a, b) => a == null || b == null || String(a) === String(b);

// A refresh is still wanted while its broadcast is live in the room and has no thumbnail yet.
const needsLiveThumbnail = (room, owner) => {
  const livestream = room?.streamerData?.livestream;
  return isKickRoom(room) && Boolean(room.isStreamerLive) && Boolean(livestream) && !livestream.thumbnail?.url
    && sameBroadcastId(owner.broadcastId, livestream.id);
};

const endThumbnailRefresh = (chatroomId, owner = thumbnailRefreshes.get(String(chatroomId))) => {
  if (!owner) return;
  owner.ended = true;
  clearTimeout(owner.timer);
  if (thumbnailRefreshes.get(String(chatroomId)) === owner) thumbnailRefreshes.delete(String(chatroomId));
};

// Ends a refresh whose room has gone offline, been removed, or already got a thumbnail from another update.
const endObsoleteThumbnailRefresh = (get, chatroomId) => {
  const owner = thumbnailRefreshes.get(String(chatroomId));
  if (owner && !needsLiveThumbnail(findKickRoom(get, chatroomId), owner)) endThumbnailRefresh(chatroomId, owner);
};

const scheduleThumbnailRefresh = (get, chatroomId, owner, attempt) => {
  owner.timer = setTimeout(async () => {
    if (owner.ended) return;
    const room = findKickRoom(get, chatroomId);
    if (!needsLiveThumbnail(room, owner)) return endThumbnailRefresh(chatroomId, owner);
    try {
      const info = await window.app.kick.getChannelChatroomInfo(room.streamerData.slug);
      if (owner.ended) return;
      const fresh = info?.livestream;
      const current = findKickRoom(get, chatroomId);
      if (!needsLiveThumbnail(current, owner)) return endThumbnailRefresh(chatroomId, owner);
      if (fresh?.is_live && sameBroadcastId(fresh.id, current.streamerData.livestream.id)) {
        get().setLiveThumbnail(chatroomId, fresh.thumbnail);
        if (!needsLiveThumbnail(findKickRoom(get, chatroomId), owner)) return endThumbnailRefresh(chatroomId, owner);
      }
    } catch (error) {
      console.error("[LiveThumbnail]: Failed to refresh the live thumbnail:", error);
    }
    if (owner.ended) return;
    if (attempt + 1 >= THUMBNAIL_REFRESH_DELAYS_MS.length) return endThumbnailRefresh(chatroomId, owner);
    scheduleThumbnailRefresh(get, chatroomId, owner, attempt + 1);
  }, THUMBNAIL_REFRESH_DELAYS_MS[attempt]);
};

const refreshMissingLiveThumbnail = (get, chatroomId) => {
  const room = findKickRoom(get, chatroomId);
  const livestream = room?.streamerData?.livestream;
  const running = thumbnailRefreshes.get(String(chatroomId));
  // Repeated events for the broadcast being refreshed leave its chain alone; another broadcast replaces it.
  // A go-live copy without the id can start the chain; pin the id as soon as an event carries it.
  if (running && needsLiveThumbnail(room, running)) {
    running.broadcastId ??= livestream.id ?? null;
    return;
  }
  if (running) endThumbnailRefresh(chatroomId, running);
  const owner = { broadcastId: livestream?.id ?? null, timer: null, ended: false };
  if (!needsLiveThumbnail(room, owner)) return;
  thumbnailRefreshes.set(String(chatroomId), owner);
  scheduleThumbnailRefresh(get, chatroomId, owner, 0);
};

// Applies a live push event and announces it only if it flipped the room from offline to live.
// Initial chatroom fetches call handleStreamStatus directly and never announce.
const applyLiveEvent = (get, chatroomId, event) => {
  const state = get();
  const previousRoom = state.chatrooms.find((room) => String(room.id) === String(chatroomId));
  const partnerLive = isPartnerLive(state, chatroomId);
  get().handleStreamStatus(chatroomId, event, true);
  refreshMissingLiveThumbnail(get, chatroomId);
  announceWentLive({
    previousRoom,
    livestream: event?.livestream,
    announced: announcedLivestreams,
    partnerLive,
  }).catch((error) => console.error("[LiveNotification]: Failed to announce live stream:", error));
};

const markSendFailed = (get, chatroomId, tempId, failure) => {
  const row = get().messages[chatroomId]?.find(message => message.tempId === tempId);
  // Keep a delivery-uncertain row eligible for a real echo even after a delayed request error.
  if (!row?.isOptimistic || row.state === MESSAGE_STATES.CONFIRMED || row.failureCode === 'SEND_TIMEOUT') return false;
  get().updateMessageState(chatroomId, tempId, MESSAGE_STATES.FAILED, failure);
  return true;
};

// Fixed categories only: composer origin and realtime state in the confirming store.
const REALTIME_ROOM_STATES = new Set(['connecting', 'connected', 'reconnecting', 'failed', 'disconnected']);
const composerWindow = (sendContext) => {
  if (sendContext.replyThreadAccountId != null) return 'reply_thread';
  const page = window.location.pathname;
  return page === '/' || page.endsWith('index.html') ? 'main' : 'other';
};

const recordConfirmationTimeout = (get, chatroomId, tempId, lifecycle) => {
  lifecycle.timeoutId = undefined;
  if (tempId) {
    const row = get().messages[chatroomId]?.find(message => message.tempId === tempId);
    if (!row?.isOptimistic || row.state !== MESSAGE_STATES.OPTIMISTIC) {
      finishSendConfirmation(lifecycle);
      return;
    }
  }
  const failure = getChatSendFailure({ code: 'SEND_TIMEOUT' });
  if (tempId) markSendFailed(get, chatroomId, tempId, failure);
  recordSendOutcome(lifecycle, 'unconfirmed', failure.code);
  finishSendConfirmation(lifecycle, { ok: false, code: failure.code });
  const page = composerWindow(lifecycle.sendContext);
  const apiOutcome = lifecycle.outcomes.has('api_accepted') ? 'accepted' : 'pending';
  // The request operation may already be ended; its context still parents this timeout.
  const roomState = get().kickConnectionStates?.[String(chatroomId)]?.state;
  const msSinceApply = chatPipeline.msSinceApply(chatroomId);
  const span = startSpan(`chat.${lifecycle.operation}.confirmation_timeout`, {
    'chat.id': chatroomId,
    ...(tempId ? { 'message.temp_id': tempId } : {}),
    'message.operation_id': lifecycle.operationId,
    'message.delivery': 'unconfirmed',
    'app.window.page': page,
    'send.api_outcome': apiOutcome,
    'realtime.room_state': REALTIME_ROOM_STATES.has(roomState) ? roomState : 'none',
    ...(msSinceApply === null ? {} : { 'chat_pipeline.ms_since_apply': msSinceApply }),
  }, lifecycle.opSpan);
  endSendSpanError(span, failure);
};

const startKickConfirmationDeadline = (get, chatroomId, lifecycle) => setTimeout(() => {
  // A publication received before the deadline can still be waiting for its slice.
  void kickBurst.submit(String(chatroomId), () => recordConfirmationTimeout(get, chatroomId, lifecycle.tempId, lifecycle))
    .catch(() => console.error("[ChatProvider] Unable to apply Kick confirmation deadline"));
}, 30_000);

const handleSendFailure = (error, { get, chatroomId, optimisticMessage, lifecycle }) => {
  const failure = getChatSendFailure(error);
  const tempId = optimisticMessage?.tempId;
  const { operation, opSpan, sendContext } = lifecycle;
  sendContext.failure = failure;
  recordSendOutcome(lifecycle, 'rejected', failure.code);
  // Only an echo/confirmation counts as delivery. A row that vanished (history
  // eviction, room removal) is still a genuine request failure.
  const confirmed = lifecycle.confirmed;
  if (optimisticMessage && confirmed) {
    try { opSpan?.addEvent?.('send.failure_ignored', { 'error.type': failure.code, 'message.temp_id': tempId }); } catch {}
    endSpanOk(opSpan);
    return false;
  }
  if (optimisticMessage) markSendFailed(get, chatroomId, tempId, failure);
  finishSendConfirmation(lifecycle, { ok: false, code: failure.code });
  endSendSpanError(opSpan, failure);
  window.app?.telemetry?.recordError?.(failure.reason, {
    'chatroom.id': chatroomId,
    'message.operation': operation,
    ...(tempId ? { 'message.temp_id': tempId } : {}),
    'error.type': failure.code,
    error_code: failure.code,
    ...(failure.status === undefined ? {} : { 'http.response.status_code': failure.status }),
  });
  if (error?.showLoginMessage === true) {
    get().addMessage(chatroomId, {
      id: crypto.randomUUID(),
      type: 'system',
      content: chatroomErrorHandler({ code: 'Unauthorized' }),
      timestamp: new Date().toISOString(),
    });
  }
  return false;
};

const kickReplyAccountMatches = (state, accountId) => {
  if (accountId == null || accountId === '') return false;
  const profileId = state.currentUser?.id;
  const authId = window.app.auth?.getKickAccountId?.();
  return (profileId != null || authId != null) &&
    (profileId == null || String(profileId) === String(accountId)) &&
    (authId == null || String(authId) === String(accountId));
};

const kickReplyTargetAvailable = (state, chatroomId, metadata) => {
  const { id, content } = metadata?.original_message ?? {};
  const username = metadata?.original_sender?.username;
  return typeof id === 'string' && id.trim() !== '' && typeof content === 'string' &&
    typeof username === 'string' && username.trim() !== '' &&
    // The main process binds historical roots to this session even if they are no longer in scrollback.
    !kickHistoryDeleted.get(String(chatroomId))?.has(id) &&
    !state.messages[chatroomId]?.some((row) => row.id === id && row.deleted);
};

const startKickReplyRelay = (store, dialog) => {
  let lastRequest;
  return dialog?.onKickSendRequest?.(({ sessionId, requestId, chatroomId, accountId, metadata, text }) => {
    // Main dispatches at most one in-flight request per session. Ignore repeat delivery without a registry.
    if (lastRequest && lastRequest.sessionId === sessionId && lastRequest.requestId === requestId) return;
    lastRequest = { sessionId, requestId };

    const result = (delivery) => dialog.kickSendResult(sessionId, requestId, delivery);
    const state = store.getState();
    const room = state.chatrooms.find((candidate) => isKickRoom(candidate) && String(candidate.id) === String(chatroomId));
    if (!room || typeof text !== 'string' || !text.trim() || !kickReplyTargetAvailable(state, room.id, metadata)) {
      result({ ok: false, code: 'UNKNOWN_SEND_ERROR' });
      return;
    }
    if (!kickReplyAccountMatches(state, accountId)) {
      result({ ok: false, code: 'Unauthorized' });
      return;
    }

    // Only the send lifecycle answers this request: the HTTP promise reports acceptance, not delivery.
    void state.sendReply(room.id, text, metadata, { replyThreadAccountId: accountId, onDelivery: result });
  });
};


// Deduplicate support-like events that may arrive via different paths
// (e.g., explicit Subscription events and ChatMessageEvent with type "celebration").
const supportEventDedup = new Map();
const SUPPORT_DEDUPE_TTL_MS = 15 * 1000;
const addSupportDedup = (key, entry = true) => {
  if (supportEventDedup.has(key)) return false;
  supportEventDedup.set(key, entry);
  setTimeout(() => supportEventDedup.delete(key), SUPPORT_DEDUPE_TTL_MS);
  return true;
};

const personalEntitlementDeduper = new Map();

const recordKickEventSender = (get, chatroomId, message) => {
  const sender = message.sender;
  if (!sender?.id) return;
  get().addChatter(chatroomId, sender);
  window.app?.logs?.add?.({ chatroomId, userId: sender.id, message });
};

const addKickSubscription = (get, set, chatroomId, message, effects, isCelebration = false) => {
  // Only a supplied effects token can be stale; direct handler calls have none.
  if (effects && !effects.active) return;
  const { sender } = message;
  // Prefer the username so the variants with and without a user ID share a key.
  const normalizedUser = String(sender?.username ?? sender?.id ?? "unknown").trim().toLowerCase();
  const key = `subscription|${chatroomId}|${normalizedUser}`;
  const previousId = supportEventDedup.get(key);
  if (!previousId) {
    message.id ||= crypto.randomUUID();
    addSupportDedup(key, message.id);
    // Only a celebration is a dispatched ChatMessageEvent, so only it goes through
    // applyRealtimeMessage (its applied() accounting); subscription announcements
    // are never dispatched and must not reset the pending count.
    if (isCelebration) applyRealtimeMessage(get, chatroomId, message, false, effects);
    else get().addMessage(chatroomId, message);
    recordKickEventSender(get, chatroomId, message);
    return;
  }

  // Kick can send the name-only announcement before the variant that identifies the user.
  if (!sender?.id) return;
  const rows = get().messages[chatroomId];
  const index = rows?.findIndex((row) => row.id === previousId) ?? -1;
  if (index === -1 || rows[index].sender?.id) return;

  const attributed = { ...rows[index], sender: { ...rows[index].sender, ...sender } };
  const next = rows.slice();
  next[index] = attributed;
  set((state) => ({ messages: { ...state.messages, [chatroomId]: next } }));
  recordKickEventSender(get, chatroomId, attributed);
};

const shouldDisplayChatEvent = async (eventKey) => {
  try {
    const chatroomSettings = await window.app.store.get("chatrooms");
    const visibility = chatroomSettings?.eventVisibility;

    if (visibility && Object.prototype.hasOwnProperty.call(visibility, eventKey)) {
      return visibility[eventKey] !== false;
    }
  } catch (err) {
    window.app?.telemetry?.recordError?.(err, {
      operation: 'chat_event_visibility_check',
      event_key: eventKey,
    });
  }

  return true;
};

// Renderer telemetry reporter: one snapshot every 10 s, only while telemetry consent is on.
// Observers and timers exist only between start and stop, so opt-out releases them. It replaces the
// ChatPage DOM scan and the former 30 s heap/DOM reporter, so the renderer walks the DOM once per interval.
const RENDERER_SNAPSHOT_INTERVAL_MS = 10000;
const RENDERER_SAMPLE_CAP = 50;
const newRendererStats = () => ({ longTaskCount: 0, longTaskMs: 0, eventDurationsMs: [], scrollResponseMs: [] });

export const createRendererTelemetryReporter = () => {
  let timer = null;
  let observers = [];
  let stats = null;
  let scrollFrame = null;
  let reportingGeneration = 0;

  const onScroll = () => {
    // One pending frame callback at a time: measures scroll event to next frame, not presented FPS
    if (scrollFrame !== null || !stats) return;
    const generation = reportingGeneration;
    const scrolledAt = performance.now();
    scrollFrame = requestAnimationFrame(() => {
      // A frame from an earlier reporting generation must not write into the current stats
      if (generation !== reportingGeneration) return;
      scrollFrame = null;
      if (stats && stats.scrollResponseMs.length < RENDERER_SAMPLE_CAP) {
        stats.scrollResponseMs.push(performance.now() - scrolledAt);
      }
    });
  };

  const observe = (type, options, onEntry) => {
    if (!PerformanceObserver.supportedEntryTypes?.includes(type)) return;
    const observer = new PerformanceObserver((list) => list.getEntries().forEach(onEntry));
    observer.observe({ type, buffered: false, ...options });
    observers.push(observer);
  };

  const tick = () => {
    if (!stats) return;
    const current = stats;
    stats = newRendererStats();
    const { chatrooms, splitPaneChatrooms } = useChatStore.getState();
    const payload = {
      jsHeapUsedBytes: performance.memory?.usedJSHeapSize,
      jsHeapTotalBytes: performance.memory?.totalJSHeapSize,
      domNodes: document.querySelectorAll('*').length,
      imageElements: document.images.length,
      chatrooms: chatrooms?.length,
      splitPanes: splitPaneChatrooms?.length,
      longTasks: { count: current.longTaskCount, totalMs: current.longTaskMs },
      eventDurationsMs: current.eventDurationsMs,
      scrollResponseMs: current.scrollResponseMs,
    };
    try {
      window.app?.telemetry?.recordRendererSnapshot?.(payload)?.catch?.(() => {});
    } catch {
      // Telemetry must never affect chat rendering
    }
  };

  const start = () => {
    if (timer) return;
    stats = newRendererStats();
    observe('longtask', {}, (entry) => {
      if (!stats) return;
      stats.longTaskCount += 1;
      stats.longTaskMs += entry.duration;
    });
    observe('event', { durationThreshold: 16 }, (entry) => {
      if (stats && stats.eventDurationsMs.length < RENDERER_SAMPLE_CAP) stats.eventDurationsMs.push(entry.duration);
    });
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    timer = setInterval(tick, RENDERER_SNAPSHOT_INTERVAL_MS);
  };

  const stop = () => {
    clearInterval(timer);
    timer = null;
    observers.forEach((observer) => observer.disconnect());
    observers = [];
    document.removeEventListener('scroll', onScroll, { capture: true });
    stats = null;
    if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
    reportingGeneration += 1;
  };

  return { sync: (enabled) => (enabled ? start() : stop()) };
};

// v2 repaired corrupted Kick data; v3 adds platform and namespaced keys to every room;
// v4 moves emote payloads out of chatrooms into separate keys (see chatroomStorage.js).
const CORRUPTION_MIGRATION_VERSION = 2;

// Detect corrupted chatroom data
const detectCorruptedChatroomData = (chatroom) => {
  // Case 1: channel7TVEmotes is an object instead of array (Scenario 1)
  if (chatroom?.channel7TVEmotes && !Array.isArray(chatroom.channel7TVEmotes)) {
    return "object_instead_of_array";
  }
  
  // Case 2: Missing essential streamerData fields (Scenarios 3 & 4)  
  if (!chatroom?.streamerData?.id || 
      !chatroom?.streamerData?.user_id ||
      !chatroom?.streamerData?.user?.username) {
    return "missing_streamer_data";
  }
  
  // Case 3: Old structure with user at wrong level (Scenario 2)
  // CheckIcon if we have an array but the channel set is missing user data
  if (Array.isArray(chatroom.channel7TVEmotes)) {
    const channelSet = chatroom.channel7TVEmotes.find(set => set.type === "channel");
    if (channelSet && !channelSet.user) {
      return "wrong_user_nesting";
    }
  }
  
  return null; // No corruption detected
};

// Clean corrupted chatroom data
const cleanCorruptedChatroom = (chatroom, corruptionType) => {
  console.log(`[Migration] Auto-fixing corrupted data for chatroom ${chatroom.id} (${chatroom.username || 'unknown'}): ${corruptionType}`);
  
  const cleaned = { ...chatroom };
  
  // Always clear corrupted emote data to force fresh fetch
  if (cleaned.channel7TVEmotes) {
    delete cleaned.channel7TVEmotes;
    delete cleaned.last7TVSetUpdated;
  }
  
  // For missing streamer data, we can't recover - this chatroom needs to be removed
  if (corruptionType === "missing_streamer_data") {
    console.log(`[Migration] Chatroom ${chatroom.id} has unrecoverable corruption, will be removed`);
    return null; // Signal for removal
  }
  
  return cleaned;
};

// Message states for optimistic sending
const MESSAGE_STATES = {
  OPTIMISTIC: 'optimistic',  // Sent, waiting for confirmation
  CONFIRMED: 'confirmed',    // Received back from server
  FAILED: 'failed'          // Send failed, needs retry
};

const kickMessageTime = (row) => new Date(row.created_at || row.timestamp).getTime();
// Proof belongs to an immutable room array. Reconciliation, recovery, and other writers
// publish new arrays, so they cannot accidentally reuse the proof.
const orderedKickRows = new WeakSet();

function orderMixedKickRows(previous, rows, incoming) {
  if (!incoming.is_old && previous.length > 0 && orderedKickRows.has(previous)) {
    const time = kickMessageTime(incoming);
    if (Number.isFinite(time)) {
      if (time < kickMessageTime(previous[previous.length - 1])) {
        // The new row was appended, so it must follow existing rows with the same time.
        let low = 0;
        let high = previous.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (kickMessageTime(previous[middle]) <= time) low = middle + 1;
          else high = middle;
        }
        rows.pop();
        rows.splice(low, 0, incoming);
      }
      return true;
    }
  }

  // Preserve the native stable sort for unproven histories, prepends, and NaN comparisons.
  rows.sort((a, b) => kickMessageTime(a) - kickMessageTime(b));
  return rows.every((row) => Number.isFinite(kickMessageTime(row)));
}

// Outbound Kick -> 7TV presence, paced by kickPresence. Identity comes only
// from the preload's validated in-memory identity, never localStorage.
let kickPresence = null;

// Global connection manager instance
let connectionManager = null;
let initializationInProgress = false;
let currentUserRequest = null;

const currentKickSessionKey = () => {
  const auth = window.app?.auth;
  const tokens = auth?.getToken?.();
  if (tokens && typeof tokens === "object" && (tokens.token || tokens.session)) {
    return `tokens:${tokens.token ?? ""}:${tokens.session ?? ""}`;
  }
  return `account:${auth?.getKickAccountId?.() ?? ""}`;
};

function channelEmoteChange(pulled, pushed, updated) {
  const replacedIds = new Set();
  const replacements = new Map();
  const removals = [];
  const added = [];
  const renamed = [];

  const replace = (value) => {
    replacedIds.add(value.id);
    const emote = {
      id: value.id,
      actor_id: value.actor_id,
      flags: value.flags ?? 0,
      name: value.name || value.data?.name,
      alias: value.data?.name !== value.name ? value.data?.name : null,
      owner: value.data?.owner,
      file: value.data?.host?.files?.[0],
      added_timestamp: value.timestamp || Date.now(),
      platform: "7tv",
      type: "channel",
    };
    replacements.set(emote.id, emote);
    return emote;
  };

  for (const item of pulled) {
    const old = item?.old_value;
    const id = typeof item === "string" ? item : old?.id;
    if (!id) continue;
    replacedIds.add(id);
    removals.push({ id, name: old?.name || old?.data?.name, owner: old?.data?.owner });
  }
  for (const { value } of pushed) {
    const emote = replace(value);
    if (emote.name) added.push(emote);
  }
  for (const { old_value: old, value } of updated) {
    if (!old?.id || !value?.id) continue;
    replacedIds.add(old.id);
    replacements.delete(old.id);
    const emote = replace(value);
    const oldName = old.name || old.data?.name;
    if (oldName && emote.name && oldName !== emote.name) {
      renamed.push({ ...emote, oldName, newName: emote.name });
    }
  }
  return { replacedIds, replacements, removals, added, renamed };
}

function channelEmoteNotice({ authoredBy, added, removed, updated }) {
  const changes = [];
  if (added.length) changes.push(`added ${added.map((emote) => emote.name).join(", ")}`);
  if (removed.length) changes.push(`removed ${removed.map((emote) => emote.name).join(", ")}`);
  if (updated.length) changes.push(`renamed ${updated.map((emote) => `${emote.oldName} → ${emote.newName}`).join(", ")}`);
  return `7TV: ${authoredBy.display_name || authoredBy.username} ${changes.join("; ")}`;
}

function twitchStvRooms(state) {
  const rooms = new Map();
  for (const room of state.chatrooms) {
    if (room.platform !== "twitch") continue;
    const channelSet = state.twitchStvEmotes[room.id]?.find((set) => set.type === "channel");
    rooms.set(room.id, { broadcasterId: room.broadcasterId, setId: channelSet?.setInfo?.id || "0" });
  }
  return rooms;
}

const modeChangesRef = new Map();

// Helper functions for optimistic messaging
const generateTempId = () => `temp_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

const createOptimisticMessage = (chatroomId, content, sender) => {
  // Try to find user's identity color from existing messages
  const store = useChatStore.getState();
  const existingMessages = store.messages[chatroomId] || [];
  const userMessage = existingMessages.find(msg => 
    msg.sender?.id === sender?.id && 
    msg.sender?.identity?.color
  );

  const enhancedSender = {
    ...sender,
    identity: userMessage?.sender?.identity || sender?.identity || {
      color: null // Will use CSS default text color for theme compatibility
    }
  };

  return {
    id: generateTempId(),
    tempId: generateTempId(), // Separate temp ID for tracking
    content: content.trim(),
    type: "message",
    chatroom_id: chatroomId,
    sender: enhancedSender,
    created_at: new Date().toISOString(),
    state: MESSAGE_STATES.OPTIMISTIC,
    isOptimistic: true,
  };
};

const createOptimisticReply = (chatroomId, content, sender, metadata) => {
  // Try to find user's identity color from existing messages
  const store = useChatStore.getState();
  const existingMessages = store.messages[chatroomId] || [];
  const userMessage = existingMessages.find(msg => 
    msg.sender?.id === sender?.id && 
    msg.sender?.identity?.color
  );

  const enhancedSender = {
    ...sender,
    identity: userMessage?.sender?.identity || sender?.identity || {
      color: null // Will use CSS default text color for theme compatibility
    }
  };

  return {
    id: generateTempId(),
    tempId: generateTempId(), // Separate temp ID for tracking
    content: content.trim(),
    type: "reply",
    chatroom_id: chatroomId,
    sender: enhancedSender,
    created_at: new Date().toISOString(),
    metadata,
    state: MESSAGE_STATES.OPTIMISTIC,
    isOptimistic: true,
  };
};

// The main window waits for validated sets from preload. A reply thread is created on demand and reads the
// saved snapshot, which preload marks with its validated owner and clears on sign-out or account change.
const initialPersonalEmoteSets = () => {
  if (!window.location.pathname.endsWith("/replyThread.html")) return [];
  if (!localStorage.getItem("stvPersonalEmoteSetsKickAccountId")) return [];
  return JSON.parse(localStorage.getItem("stvPersonalEmoteSets")) || [];
};

// Load initial state from local storage
const getInitialState = () => {
  const savedRaw = localStorage.getItem("chatrooms");
  let savedChatrooms = JSON.parse(savedRaw) || [];
  const currentVersion = parseInt(localStorage.getItem("chatrooms_version") || "1");
  
  console.log(`[Migration] Current version: ${currentVersion}, Target version: ${STORAGE_VERSION}`);
  console.log(`[Migration] Loaded ${savedChatrooms.length} chatrooms from localStorage`);
  
  // Run migration if needed
  if (currentVersion < CORRUPTION_MIGRATION_VERSION) {
    console.log(`[Migration] Running migration from version ${currentVersion} to ${STORAGE_VERSION}`);
    
    let migrationStats = {
      total: savedChatrooms.length,
      fixed: 0,
      removed: 0,
      corrupted: 0
    };
    
    // Process each chatroom for corruption
    const migratedChatrooms = [];
    
    for (const chatroom of savedChatrooms) {
      if (!isKickRoom(chatroom)) {
        migratedChatrooms.push(chatroom);
        continue;
      }
      console.log(`[Migration] Checking chatroom ${chatroom.id} (${chatroom.username}):`, {
        hasChannel7TVEmotes: !!chatroom.channel7TVEmotes,
        isArray: Array.isArray(chatroom.channel7TVEmotes),
        type: typeof chatroom.channel7TVEmotes,
        hasStreamerData: !!chatroom.streamerData,
        hasStreamerId: !!chatroom.streamerData?.id,
        streamerDataStructure: chatroom.streamerData,
        hasUserObject: !!chatroom.streamerData?.user,
        hasUsername: !!chatroom.streamerData?.user?.username
      });
      
      const corruptionType = detectCorruptedChatroomData(chatroom);
      console.log(`[Migration] Corruption detection result for ${chatroom.id}: ${corruptionType || 'CLEAN'}`);
      
      if (corruptionType) {
        migrationStats.corrupted++;
        console.log(`[Migration] Found corruption in chatroom ${chatroom.id}: ${corruptionType}`);
        
        const cleaned = cleanCorruptedChatroom(chatroom, corruptionType);
        
        if (cleaned === null) {
          // Chatroom was too corrupted to recover
          migrationStats.removed++;
          console.log(`[Migration] Removed unrecoverable chatroom ${chatroom.id}`);
        } else {
          // Chatroom was cleaned successfully
          migrationStats.fixed++;
          migratedChatrooms.push(cleaned);
        }
      } else {
        // Chatroom is clean, keep as-is
        migratedChatrooms.push(chatroom);
      }
    }
    
    savedChatrooms = migratedChatrooms;
    
    console.log(`[Migration] Migration completed:`, migrationStats);
    
    if (migrationStats.corrupted > 0) {
      console.log(`[Migration] ✅ Fixed ${migrationStats.fixed} chatrooms, removed ${migrationStats.removed} unrecoverable chatrooms`);
    }
  }
  
  const restoredSetCache = new Map();
  const expandedChatrooms = savedChatrooms.map((room) => expandStoredRoom(room, restoredSetCache));
  const chatrooms = expandedChatrooms.map((room) => roomWithKey(persistableRoom(room)));
  // KickTalk 2.1 writes emotes back inline but leaves the version alone, so check the rooms too.
  if (currentVersion < STORAGE_VERSION || savedChatrooms.some(hasInlineEmoteFields)) {
    try {
      const complete = migrateSavedChatrooms(savedChatrooms, chatrooms);
      console.log(`[Migration] Rooms migrated to version ${STORAGE_VERSION}${complete ? "" : " without emotes"}`);
    } catch (error) {
      // The previous stored format is still intact and usable.
      console.warn(`[Migration] Deferred to next start: ${error?.message || error}`);
    }
  }
  primeSavedChatrooms(localStorage.getItem("chatrooms"), chatrooms);

  return {
    chatrooms,
    messages: {},
    kickConnectionStates: {},
    chatters: {},
    donators: [],
    personalEmoteSets: initialPersonalEmoteSets(),
    recentPersonalUpdates: new Set(), // Track recent personal emote set updates to prevent duplicates
    recentChannelUpdates: new Set(), // Track recent channel emote set updates to prevent duplicates
    isChatroomPaused: {}, // Store for all Chatroom Pauses
    mentions: {}, // Store for all Mentions
    currentChatroomId: null, // Track the currently active chatroom
    currentUser: null, // Cache current user info for optimistic messages
    kickProfileUnavailable: false, // Signed in, but Kick has not answered the profile lookup yet
    chatHistorySettings: { // Default chat history settings
      chatHistoryLength: DEFAULT_CHAT_HISTORY_LENGTH
    },
    draftMessages: new Map(), // Store draft messages per chatroom
    splitPaneChatrooms: readSavedSplitPanes(chatrooms), // Chatroom IDs shown in split panes, in pane order
  };
};

const SPLIT_PANES_STORAGE_KEY = "splitPaneChatrooms";

// Split panes saved by the last session, limited to rooms that still exist.
function readSavedSplitPanes(chatrooms) {
  try {
    const saved = JSON.parse(localStorage.getItem(SPLIT_PANES_STORAGE_KEY));
    if (!Array.isArray(saved)) return [];
    const roomIds = new Set(chatrooms.map((room) => room.id));
    return [...new Set(saved.map(normalizeChatroomIdForSplitPane))].filter((id) => roomIds.has(id));
  } catch {
    return [];
  }
}

const normalizeChatroomIdForSplitPane = (rawId) => {
  if (rawId == null) {
    return null;
  }

  if (typeof rawId === 'number') {
    return Number.isFinite(rawId) ? rawId : null;
  }

  // A Twitch split reference is its prefixed room id, never parsed as a number.
  if (isTwitchRoomId(rawId)) {
    return rawId;
  }

  return typeof rawId === "string" && /^\d+$/.test(rawId) ? Number(rawId) : null;
};

// Cached mention regex to avoid rebuilding on every message
let cachedMentionRegex = null;
let cachedUsername = null;

// One live mirror of the main-owned `notifications` setting for Kick alerts, shared across rooms.
let notificationMirror = null;
let notificationMirrorStore = null;
const getNotificationMirror = () => {
  const store = globalThis.window?.app?.store;
  if (typeof store?.get !== "function") return null;
  if (!notificationMirror || notificationMirrorStore !== store) {
    notificationMirror?.stop();
    notificationMirrorStore = store;
    notificationMirror = createNotificationSettingsMirror(store);
  }
  return notificationMirror;
};

// Mentions are immutable records stored under one object per list update. Cache each record's parsed timestamp and
// the sorted across-room view so unrelated state changes skip both the sort and the date parsing.
const mentionTimestamps = new WeakMap();
let allMentionsCache = { source: null, sorted: null };

const mentionTimestamp = (mention) => {
  let time = mentionTimestamps.get(mention);
  if (time === undefined) {
    const timestamp = mention?.timestamp;
    time = typeof timestamp === "string" ? Date.parse(timestamp) : new Date(timestamp).getTime();
    mentionTimestamps.set(mention, time);
  }
  return time;
};

const collectAllMentions = (mentions) => {
  if (mentions === allMentionsCache.source) return allMentionsCache.sorted;

  const allMentions = [];
  Object.keys(mentions).forEach((chatroomId) => {
    allMentions.push(...mentions[chatroomId]);
  });

  // Sort by timestamp, newest first
  allMentions.sort((a, b) => mentionTimestamp(b) - mentionTimestamp(a));
  allMentionsCache = { source: mentions, sorted: allMentions };
  return allMentions;
};

const pendingEmoteRefreshes = new Map();

// A failed Kick profile lookup is retried with backoff, and at once when the network returns.
const PROFILE_RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
let profileRetry = { timer: undefined, step: 0, run: undefined };
const stopProfileRetry = () => {
  clearTimeout(profileRetry.timer);
  if (profileRetry.run) window.removeEventListener("online", profileRetry.run);
  profileRetry = { timer: undefined, step: 0, run: undefined };
};
const scheduleProfileRetry = (run) => {
  clearTimeout(profileRetry.timer);
  profileRetry.timer = setTimeout(run, PROFILE_RETRY_MS[Math.min(profileRetry.step, PROFILE_RETRY_MS.length - 1)]);
  profileRetry.step += 1;
  if (profileRetry.run !== run) {
    window.addEventListener("online", run);
    profileRetry.run = run;
  }
};

const kickHistoryDeleted = new Map();
const kickHistoryCleared = new Set();

const rememberKickDeletion = (chatroomId, messageId) => {
  const id = kickMessageKey(messageId);
  if (id === undefined) return;
  const key = String(chatroomId);
  let deleted = kickHistoryDeleted.get(key);
  if (!deleted) kickHistoryDeleted.set(key, (deleted = new Set()));
  deleted.add(id);
};

const kickHistoryRecovery = createKickHistoryRecovery({
  load: (channelId) => channelId == null ? undefined : window.app.kick.initialLoad.messages(channelId),
  apply: (key, cut, liveIds, response) => {
    useChatStore.setState((state) => {
      const room = state.chatrooms.find((candidate) => isKickRoom(candidate) && String(candidate.id) === key);
      if (!room || state.kickConnectionStates[key]?.state !== "connected") return state;
      const rows = state.messages[key] || [];
      let gapId;
      let merged = mergeKickHistory(rows, room.id, cut, liveIds, kickHistoryDeleted.get(key), response, () => (gapId = crypto.randomUUID()));
      if (merged === rows) return state;

      const limit = state.chatHistorySettings?.chatHistoryLength || DEFAULT_CHAT_HISTORY_LENGTH;
      const paused = state.isChatroomPaused?.[key];
      if (merged.length > (paused ? limit * 2 : limit)) {
        const trimTo = paused ? Math.floor(limit * 1.5) : limit;
        let firstToKeep = merged.length - trimTo;
        let gap;
        for (let index = 0; index < firstToKeep; index += 1) {
          const row = merged[index];
          if (gapId && row.id === gapId) {
            // Reserve a slot even if live traffic filled the window while history was in flight.
            gap = row;
            firstToKeep += 1;
          } else {
            cancelConfirmationTimeout(row);
          }
        }
        merged = merged.slice(firstToKeep);
        if (gap) merged.unshift(gap);
      }

      // Bypass addMessage: recovery is display history, not a realtime echo or notification.
      return { messages: { ...state.messages, [key]: merged } };
    });
  },
});

// Index only the latest chatter list per room. Keying by the list array itself means a
// replaced, restored or externally seeded list is always indexed from its own contents.
const chatterIdsByList = new WeakMap();

const indexChatterIds = (list) => {
  const ids = new Set();
  for (const entry of list) ids.add(entry.id);
  chatterIdsByList.set(list, ids);
  return ids;
};

const initialState = getInitialState();
const rawChatStore = createStore((set, get) => ({
  ...initialState,
  ...createRoomViews(set, get, initialState.chatrooms),
  ...createTwitchSlice(set, get),
  ...createTwitchModerationSlice(set, get),

  // Starts a freshly added Kick room on the shared manager, creating the first manager when none exists.
  // Twitch rooms never reach the Kick manager, and a room the manager already runs is not restarted.
  registerKickRoom: (room) => {
    if (!isKickRoom(room)) return;
    if (connectionManager) {
      if (connectionManager.chatrooms.get(String(room.id)) === room) return;
      void connectionManager.addChatroom(room);
      void connectionManager.fetchChatroomEmotes(room);
    } else {
      void get().initializeConnections();
    }
  },

  // Clean up connection manager
  cleanupConnections: () => {
    console.log("[ChatProvider] Cleaning up connections...");

    // Reset initialization flag
    initializationInProgress = false;
    resetKickDelivery();
    kickHistoryRecovery.reset();

    cancelConfirmationTimeouts(get().messages);

    // Clean up connection manager
    if (connectionManager) {
      connectionManager.cleanup();
      connectionManager = null;
    }

    set({ kickConnectionStates: {} });

    console.log("[ChatProvider] Connections cleaned up");
  },

  // Get connection manager status for debugging
  getConnectionStatus: () => {
    if (connectionManager) {
      return connectionManager.getConnectionStatus();
    }
    return { manager: "not initialized" };
  },

  // Development helper to access the active connection manager
  getConnectionManagerInstance: () => connectionManager,


  get7TVStatus: () => connectionManager?.getConnectionStatus().stv || {
    state: "disconnected",
    chatrooms: 0,
    events: 0,
  },



  // Cache current user info for optimistic messages. Concurrent callers share one read
  // only within the same session; an account or token change discards the older answer.
  cacheCurrentUser: async () => {
    const sessionKey = currentKickSessionKey();
    if (currentUserRequest?.sessionKey === sessionKey) return currentUserRequest.promise;
    const request = { sessionKey };
    request.promise = (async () => {
      try {
        const currentUser = await window.app.kick.getSelfInfo();
        if (currentUserRequest !== request) return null;
        if (currentKickSessionKey() !== sessionKey) {
          currentUserRequest = null;
          return await get().cacheCurrentUser();
        }
        stopProfileRetry();
        set({ currentUser, kickProfileUnavailable: false });
        return currentUser;
      } catch (error) {
        if (currentUserRequest !== request) return null;
        if (currentKickSessionKey() !== sessionKey) {
          currentUserRequest = null;
          return await get().cacheCurrentUser();
        }
        // Kick did not answer: the saved session is still there, so this is not a sign-out.
        console.error("[Chat Store]: Failed to cache user info:", error);
        if (!get().currentUser?.id) {
          set({ kickProfileUnavailable: true });
          scheduleProfileRetry(get().cacheCurrentUser);
        }
        return null;
      } finally {
        if (currentUserRequest === request) currentUserRequest = null;
      }
    })();
    currentUserRequest = request;
    return request.promise;
  },

  sendMessage: async (chatroomId, content, sendContext = {}) => {
    // Twitch sends go through sendTwitch; a Twitch id must never reach the Kick API.
    if (isTwitchRoomId(chatroomId)) return false;
    const lifecycle = beginSend(chatroomId, content, 'send', sendContext);
    const { opSpan } = lifecycle;
    const chatroom = get().chatrooms.find(room => room.id === chatroomId);
    const streamerName = chatroom?.streamerData?.user?.username || chatroom?.username || `chatroom_${chatroomId}`;
    try { opSpan?.setAttribute?.('streamer.name', streamerName); } catch {}
    console.log(`[Telemetry] sendMessage - chatroomId: ${chatroomId}, streamerName: ${streamerName}`);
    
    let optimisticMessage;
    try {
      const message = content.trim();
      console.info("Sending message to chatroom:", chatroomId);

      // Use cached user info for instant optimistic message, fallback to API call
      let currentUser = get().currentUser;
      if (!currentUser) {
        currentUser = await get().cacheCurrentUser();
      }

      if (!currentUser) throw { code: 'Unauthorized', showLoginMessage: true };

      // Create and immediately add optimistic message (should be instant now!)
      optimisticMessage = createOptimisticMessage(chatroomId, message, currentUser);
      correlateOptimisticSend(optimisticMessage, lifecycle);

      lifecycle.timeoutId = startKickConfirmationDeadline(get, chatroomId, lifecycle);
      get().addMessage(chatroomId, optimisticMessage);

      // Send message to server
      const apiStartTime = Date.now();
      const url = `https://kick.com/api/v2/messages/send/${chatroomId}`;
      const apiSpan = startSpan('chat.api.sendMessage', {
        'http.request.method': 'POST',
        'server.address': 'kick.com',
        'server.port': 443,
        'url.full': url,
        'api.endpoint': 'kick_send_message',
        'message.temp_id': optimisticMessage.tempId,
        'message.operation_id': lifecycle.operationId,
      }, opSpan);
      let response;
      try {
        response = await window.app.kick.sendMessage(chatroomId, message);
        checkSendResponse(response, apiSpan);
        endSpanOk(apiSpan);
        recordSendOutcome(lifecycle, 'api_accepted');
        // Fire-and-forget: presence never awaits or changes the send outcome.
        try {
          const identity = window.app?.auth?.getPresenceIdentity?.();
          if (identity?.kickAccountId != null) kickPresence?.noteActivity(chatroom?.streamerData?.user_id, identity.kickAccountId);
        } catch {}
      } catch (err) {
        endSendSpanError(apiSpan, getChatSendFailure(err));
        throw err;
      }
      const apiDuration = (Date.now() - apiStartTime) / 1000;

      // Record API request timing
      try {
        const statusCode = response?.status;
        if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
          await window.app?.telemetry?.recordAPIRequest?.('kick_send_message', 'POST', statusCode, apiDuration);
        }
      } catch (telemetryError) {
        console.warn('[Telemetry]: Failed to record API request:', telemetryError);
      }

      endSpanOk(opSpan);

      // Message sent successfully - it will be confirmed when we receive it back via WebSocket
      return true;
    } catch (error) {
      return handleSendFailure(error, {
        get, chatroomId, optimisticMessage, lifecycle,
      });
    }
  },

  sendReply: async (chatroomId, content, metadata = {}, sendContext = {}) => {
    if (isTwitchRoomId(chatroomId)) return false;
    const lifecycle = beginSend(chatroomId, content, 'reply', sendContext);
    const { opSpan } = lifecycle;
    const chatroom = get().chatrooms.find(room => room.id === chatroomId);
    const streamerName = chatroom?.streamerData?.user?.username || chatroom?.username || `chatroom_${chatroomId}`;
    try { opSpan?.setAttribute?.('streamer.name', streamerName); } catch {}
    console.log(`[Telemetry] sendReply - chatroomId: ${chatroomId}, streamerName: ${streamerName}`);
    
    const { replyThreadAccountId } = sendContext;
    const relayed = replyThreadAccountId != null;
    const startTimeout = () => startKickConfirmationDeadline(get, chatroomId, lifecycle);

    let optimisticReply;
    try {
      const message = content.trim();
      console.info("Sending reply to chatroom:", chatroomId);

      if (relayed) {
        const cancel = (code) => {
          // A request already handed to Kick can still echo after the detached caller loses its account.
          if (lifecycle.tempId) markSendFailed(get, chatroomId, lifecycle.tempId, getChatSendFailure({ code: 'SEND_TIMEOUT' }));
          finishSendConfirmation(lifecycle, { ok: false, code });
        };
        const offStore = useChatStore.subscribe((state, previous) => {
          if (state.currentUser !== previous.currentUser &&
              ((!state.currentUser && previous.currentUser) || !kickReplyAccountMatches(state, replyThreadAccountId))) {
            cancel('Unauthorized');
          } else if (state.chatrooms !== previous.chatrooms &&
              !state.chatrooms.some((room) => isKickRoom(room) && room.id === chatroomId)) {
            cancel('UNKNOWN_SEND_ERROR');
          }
        });
        const offAccount = window.app.auth?.onKickAccountId?.((accountId) => {
          if (String(accountId) !== String(replyThreadAccountId)) cancel('Unauthorized');
        });
        lifecycle.stopWatching = () => { offStore(); offAccount?.(); };
        // Include a fallback profile lookup in the deadline; it must not cause a send after timeout.
        lifecycle.timeoutId = startTimeout();
      }

      // Use cached user info for instant optimistic reply, fallback to API call
      let currentUser = get().currentUser;
      if (!currentUser) {
        currentUser = await get().cacheCurrentUser();
        if (relayed && !sendContext.onDelivery) {
          endSpanOk(opSpan);
          return false;
        }
        if (relayed && !kickReplyAccountMatches(get(), replyThreadAccountId)) throw { code: 'Unauthorized' };
        if (relayed && !kickReplyTargetAvailable(get(), chatroomId, metadata)) throw { code: 'UNKNOWN_SEND_ERROR' };
      }
      if (!currentUser) throw { code: 'Unauthorized', showLoginMessage: true };

      // Create and immediately add optimistic reply (should be instant now!)
      optimisticReply = createOptimisticReply(chatroomId, message, currentUser, metadata);
      correlateOptimisticSend(optimisticReply, lifecycle);

      if (!relayed) lifecycle.timeoutId = startTimeout();
      get().addMessage(chatroomId, optimisticReply);
      if (relayed && !sendContext.onDelivery) {
        endSpanOk(opSpan);
        return false;
      }

      // Send reply to server
      const apiStartTime = Date.now();
      const url = `https://kick.com/api/v2/messages/send/${chatroomId}`;
      const apiSpan = startSpan('chat.api.sendReply', {
        'http.request.method': 'POST',
        'server.address': 'kick.com',
        'server.port': 443,
        'url.full': url,
        'api.endpoint': 'kick_send_reply',
        'message.temp_id': optimisticReply.tempId,
        'message.operation_id': lifecycle.operationId,
      }, opSpan);
      let response;
      try {
        response = await window.app.kick.sendReply(chatroomId, message, metadata);
        checkSendResponse(response, apiSpan);
        endSpanOk(apiSpan);
        recordSendOutcome(lifecycle, 'api_accepted');
        // Fire-and-forget: presence never awaits or changes the send outcome.
        try {
          const identity = window.app?.auth?.getPresenceIdentity?.();
          if (identity?.kickAccountId != null) kickPresence?.noteActivity(chatroom?.streamerData?.user_id, identity.kickAccountId);
        } catch {}
      } catch (err) {
        endSendSpanError(apiSpan, getChatSendFailure(err));
        throw err;
      }
      const apiDuration = (Date.now() - apiStartTime) / 1000;

      // Record API request timing
      try {
        const statusCode = response?.status;
        if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
          await window.app?.telemetry?.recordAPIRequest?.('kick_send_reply', 'POST', statusCode, apiDuration);
        }
      } catch (telemetryError) {
        console.warn('[Telemetry]: Failed to record API request:', telemetryError);
      }

      endSpanOk(opSpan);

      // ReplyIcon sent successfully - it will be confirmed when we receive it back via WebSocket
      return true;
    } catch (error) {
      return handleSendFailure(error, {
        get, chatroomId, optimisticMessage: optimisticReply, lifecycle,
      });
    }
  },

  getUpdateSoundPlayed: (chatroomId, messageId) => {
    set((state) => ({
      messages: {
        ...state.messages,
        [chatroomId]: state.messages[chatroomId].map((message) => {
          if (message.id === messageId) {
            return { ...message, soundPlayed: true };
          }
          return message;
        }),
      },
    }));
  },


  // Fetch and cache donators list from API
  fetchDonators: async () => {
    try {
      const donators = await getKickTalkDonators();
      set({ donators: donators || [] });

      return donators;
    } catch (error) {
      console.error("[Chat Provider]: Error fetching donators:", error);
      set({ donators: [] });
      return [];
    }
  },

  initializeConnections: async () => {
    // Prevent multiple simultaneous initializations
    if (initializationInProgress) {
      console.log("[ChatProvider] Initialization already in progress, skipping...");
      return;
    }

    initializationInProgress = true;
    console.log("[ChatProvider] Starting OPTIMIZED connection initialization...");

    try {
      // Fetch donators list once on initialization
      get().fetchDonators();

      const state = get();
      const chatrooms = state.chatrooms.filter(isKickRoom);
      const stvRooms = twitchStvRooms(state);
      if (!chatrooms.length && !stvRooms.size) {
        console.log("[ChatProvider] No chatrooms to initialize");
        return;
      }

      // Cleanup existing connection manager if it exists
      if (connectionManager) {
        connectionManager.cleanup();
      }

      // Create new connection manager
      const manager = new ConnectionManager();
      connectionManager = manager;
      resetKickDelivery();
      kickHistoryRecovery.reset();
      if (stvRooms.size) connectionManager.syncTwitchStvRooms(stvRooms);
      set({ kickConnectionStates: {} });
      if (chatrooms.length && !get().currentUser) get().cacheCurrentUser().catch(console.error);

    // Set up event handlers for the shared connections
    const eventHandlers = {
      // Main-owned realtime event handlers
      onKickMessage: (event) => {
        if (connectionManager !== manager) return;
        try {
          const { chatroomId } = event.detail;
          if (chatroomId) {
            void get().handleKickMessage(chatroomId, event.detail).catch(() => {
              console.error("[ChatProvider] Unable to process Kick publication");
            });
          }
        } catch (error) {
          console.error("[ChatProvider] Unable to process Kick message event");
        }
      },
      onKickChannel: ({ detail }) => {
        if (connectionManager !== manager) return;
        const { chatroomId } = detail;
        void kickBurst.submit(String(chatroomId), () => get().handleKickChannel(chatroomId, detail)).catch(() => {
          console.error("[ChatProvider] Unable to process Kick channel publication");
        });
      },
      onKickConnectionState: ({ detail }) => {
        if (connectionManager !== manager) return;
        const arrival = nextArrival();
        const observedAt = Date.now();
        void kickBurst.submit(String(detail.chatroomId), () => get().handleKickConnection(detail, arrival, observedAt)).catch(() => {
          console.error("[ChatProvider] Unable to process Kick connection state");
        });
      },
      // 7TV event handlers
      onStvMessage: (event) => {
        try {
          get().handleStvMessage(event.detail);
        } catch (error) {
          console.error("[ChatProvider] Error handling 7TV message:", error);
        }
      },
      onStvOpen: (event) => {
        try {
          const { chatroomId } = event.detail;
          if (chatroomId) {
            console.log(`[ChatProvider] 7TV WebSocket connected for chatroom: ${chatroomId}`);
          } else {
            console.log("[ChatProvider] 7TV WebSocket connected for all chatrooms");
          }
        } catch (error) {
          console.error("[ChatProvider] Error handling 7TV open:", error);
        }
      },
      onStvConnection: () => {
        try {
          console.log("[ChatProvider] 7TV shared connection established");
        } catch (error) {
          console.error("[ChatProvider] Error handling 7TV connection:", error);
        }
      },
    };

      try {
        console.log(`[ChatProvider] Initializing ${chatrooms.length} chatrooms with optimized connections...`);

        // Prepare store callbacks to avoid circular imports
        const storeCallbacks = {
          getVisibleRoomIds: () => {
            const current = get();
            return [current.currentChatroomId, ...(current.splitPaneChatrooms || [])]
              .filter((id) => id != null)
              .map((id) => visibleRoomId(id, current.pairs));
          },
          handlePinnedMessageCreated: get().handlePinnedMessageCreated,
          handlePinnedMessageDeleted: get().handlePinnedMessageDeleted,
          addInitialChatroomMessages: get().addInitialChatroomMessages,
          handleStreamStatus: get().handleStreamStatus,
          handleChatroomUpdated: get().handleChatroomUpdated,
          updateChannel7TVEmotes: get().setChatroomChannel7TVEmotes,
          setInitialChatroomInfo: get().setInitialChatroomInfo,
          setKickEmotes: (roomId, emotes) => {
            let filteredEmotes;
            let matched = false;
            set((state) => ({
              chatrooms: state.chatrooms.map((room) => {
                if (!isKickRoom(room) || String(room.id) !== String(roomId)) return room;
                const names = new Set((room.channel7TVEmotes || [])
                  .flatMap((set) => set.emotes || []).map((emote) => emote.name));
                const filtered = Array.isArray(emotes) ? emotes.map((set) => ({
                  ...set,
                  emotes: (set.emotes || []).filter((emote) => !names.has(emote.name)),
                })) : emotes;
                filteredEmotes = filtered;
                matched = true;
                return { ...room, emotes: filtered };
              }),
            }));
            if (matched) {
              updateSavedRoomEmotes(
                (savedId) => String(savedId) === String(roomId),
                { emotes: filteredEmotes },
              );
            }
          },
          setUserChatroomInfo: (roomId, userChatroomInfo) => {
            set((state) => ({
              chatrooms: state.chatrooms.map((room) => isKickRoom(room) && String(room.id) === String(roomId)
                ? { ...room, userChatroomInfo }
                : room),
            }));
            updateSavedChatrooms(
              (savedId) => String(savedId) === String(roomId),
              (room) => ({ ...room, userChatroomInfo }),
            );
          },
          handlePollUpdate: get().handlePollUpdate,
          handlePollDelete: get().handlePollDelete,
        };

        // Initialize connections with the new manager
        await connectionManager.initializeConnections(chatrooms, eventHandlers, storeCallbacks);

        console.log("[ChatProvider] ✅ Optimized connection initialization completed!");
        console.log("[ChatProvider] 📊 Connection status:", connectionManager.getConnectionStatus());


        try {
          const refreshedChatrooms = get().chatrooms;
          const summary = refreshedChatrooms.reduce(
            (acc, room) => {
              if (!isKickRoom(room)) return acc;
              const info = room.chatroomInfo || room.initialChatroomInfo?.chatroom;
              if (!info) return acc;
              const accountAgeEnabled = typeof info.account_age === 'object' ? info.account_age?.enabled : info.account_age;
              if (info.emotes_mode) acc.emote += 1;
              if (info.followers_mode) acc.followers += 1;
              if (info.subscribers_mode) acc.subscribers += 1;
              if (info.slow_mode) acc.slow += 1;
              if (accountAgeEnabled) acc.accountAge += 1;
              acc.total += 1;
              return acc;
            },
            { total: 0, emote: 0, followers: 0, subscribers: 0, slow: 0, accountAge: 0 },
          );

          recordChatModeFeatureUsage('chat_mode_startup_summary', 'hydrate', summary);
        } catch (err) {
          window.app?.telemetry?.recordError?.(err, {
            operation: 'chat_mode_startup_summary',
          });
        }

      } catch (error) {
        console.error("[ChatProvider] Error initializing shared connections:", error);
      }
    } finally {
      initializationInProgress = false;
    }
  },


  // Shared connection event handlers
  handleKickMessage: queueKickMessages(get, async (chatroomId, key, eventName, data, receivedAt, arrival) => {
    if (!hasKickRoom(get().chatrooms, key)) return;
    if (eventName === "ChatroomClearEvent") {
      invalidateKickEffects(key);
      kickHistoryRecovery.invalidate(key);
      kickHistoryCleared.add(key);
      set((state) => {
        // A clear queued in the background can drain after a local send. Keep
        // optimistic rows that arrived after the clear, after the notice, and
        // cancel confirmation timeouts only for the rows actually removed.
        // History, recovered and system rows can predate the clear even when
        // their insertion arrival is later, so only local sends survive.
        const kept = [];
        for (const row of state.messages[chatroomId] || []) {
          if (row.isOptimistic && row.arrival > arrival) kept.push(row);
          else cancelConfirmationTimeout(row);
        }
        const mentions = { ...state.mentions };
        delete mentions[chatroomId];
        return {
          mentions,
          messages: {
            ...state.messages,
            [chatroomId]: [{
              id: crypto.randomUUID(),
              type: "system",
              content: "Chat was cleared by a moderator",
              timestamp: new Date(receivedAt).toISOString(),
              chatroom_id: chatroomId,
              arrival,
              deleted: false,
              isRead: isRoomOnScreen(state, chatroomId),
            }, ...kept],
          },
        };
      });
      return;
    }
    let parsedEvent;
    try {
      parsedEvent = JSON.parse(data);
    } catch (error) {
      if (eventName === "ChatMessageEvent") chatPipeline.dispatched(chatroomId);
      throw error;
    }

    const effects = effectsForKickRoom(key);
    if (!effects.active) return;
    if (eventName === "ChatMessageEvent") {
      // Normalize celebration → subscription support message (Kick sometimes
      // emits subscription signals as ChatMessageEvent with type "celebration")
      try {
        if (parsedEvent?.type === "celebration") {
          const c = parsedEvent?.metadata?.celebration || parsedEvent?.celebration || {};
          const subtype = typeof c?.type === 'string' ? c.type : '';
          if (/^subscription_(started|renewed|resumed|gifted|upgraded)/.test(subtype)) {
            const supportMessage = {
              id: parsedEvent.id,
              type: "subscription",
              chatroom_id: chatroomId,
              timestamp: parsedEvent?.created_at || new Date(receivedAt).toISOString(),
              arrival,
              sender: parsedEvent?.sender,
              metadata: {
                username: parsedEvent?.sender?.username,
                months: parsedEvent?.sender?.months_subscribed || c?.total_months,
                celebration_type: subtype,
                user_id: parsedEvent?.sender?.id,
                ...parsedEvent?.metadata,
              },
            };
            addKickSubscription(get, set, chatroomId, supportMessage, effects, true);
            return; // suppress raw celebration chat line
          }
        }
      } catch (e) {
        console.warn('[ChatProvider] celebration mapping failed:', e?.message || e);
      }
      const messageId = parsedEvent?.id;
      const existing = get().messages[chatroomId]?.find((row) => row.id === messageId);
      const trackPending = !existing;
      if (trackPending) chatPipeline.dispatched(chatroomId);
      const message = { ...parsedEvent, timestamp: parsedEvent?.created_at || new Date(receivedAt).toISOString(), arrival };
      get().addChatter(chatroomId, message.sender);
      applyRealtimeMessage(get, chatroomId, message, trackPending, effects);
      const isNew = trackPending || Boolean(existing.kickRecovered);
      kickHistoryRecovery.received(key, message, isNew);
      // The visible live copy was already logged. Upserting a replay would also undo a logged deletion.
      // Initial history logs only the sender log, never the reply thread's, so a live
      // copy of a history-only row still needs logging, unless it was deleted.
      if (isNew || (existing?.is_old && !existing.deleted)) logChatMessage(chatroomId, message);
    } else if (eventName === "MessageDeletedEvent") {
      get().handleMessageDelete(chatroomId, parsedEvent.message.id);
    } else if (eventName === "UserBannedEvent") {
      get().handleUserBanned(chatroomId, parsedEvent, arrival);
    } else if (eventName === "UserUnbannedEvent") {
      get().handleUserUnbanned(chatroomId, parsedEvent, arrival);
    } else if (eventName === "SubscriptionEvent") {
      await get().handleSubscriptionEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "ChannelSubscriptionEvent") {
      await get().handleChannelSubscriptionEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "RewardRedeemedEvent") {
      await get().handleRewardRedeemedEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "GiftedSubscriptionsEvent") {
      await get().handleGiftedSubscriptionsEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "LuckyUsersWhoGotGiftSubscriptionsEvent") {
      await get().handleLuckyUsersGiftSubscriptionEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "StreamHostedEvent") {
      await get().handleStreamHostedEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "StreamHostEvent") {
      await get().handleStreamHostEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "ChatMoveToSupportedChannelEvent") {
      await get().handleChatMoveToSupportedChannelEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "GoalProgressUpdateEvent") {
      await get().handleGoalProgressUpdateEvent(chatroomId, parsedEvent, effects);
    } else if (eventName === "KicksGifted") {
      await get().handleKicksGiftEvent(chatroomId, parsedEvent, effects);
    }
  }),

  handleKickChannel: async (chatroomId, eventDetail) => {
    if (!hasKickRoom(get().chatrooms, chatroomId)) return;
    const parsedEvent = JSON.parse(eventDetail.data);
    const effects = effectsForKickRoom(String(chatroomId));
    // This call can still deliver a cached async side effect after a clear.
    if (!effects.active) return;

    switch (eventNameOf(eventDetail.event)) {
      case "LivestreamUpdated":
        applyLiveEvent(get, chatroomId, parsedEvent);
        break;
      case "ChatroomUpdatedEvent":
        get().handleChatroomUpdated(chatroomId, parsedEvent);
        break;
      case "StreamerIsLive": {
        applyLiveEvent(get, chatroomId, parsedEvent);
        if (!(await shouldDisplayChatEvent("streamStatus")) || !effects.active) break;
        // Add stream start message to chat
        const chatroom = get().chatrooms.find(c => c.id === chatroomId);
        const streamLiveMessage = {
          id: crypto.randomUUID(),
          type: "stream_live",
          content: "Stream started",
          timestamp: new Date().toISOString(),
          sender: {
            id: "system",
            username: chatroom?.streamerData?.user?.username || "System"
          },
          metadata: {
            streamer: chatroom?.streamerData?.user?.username,
            event_type: "live",
            stream_title: parsedEvent.livestream?.session_title,
            livestream_id: parsedEvent.livestream?.id
          }
        };
        get().addMessage(chatroomId, streamLiveMessage);
        break;
      }
      case "StopStreamBroadcast": {
        get().handleStreamStatus(chatroomId, parsedEvent, false);
        if (!effects.active) break;
        if (!(await shouldDisplayChatEvent("streamStatus")) || !effects.active) break;
        // Add stream end message to chat  
        const chatroom = get().chatrooms.find(c => c.id === chatroomId);
        const streamEndMessage = {
          id: crypto.randomUUID(),
          type: "stream_end",
          content: "Stream ended",
          timestamp: new Date().toISOString(),
          sender: {
            id: "system",
            username: chatroom?.streamerData?.user?.username || "System"
          },
          metadata: {
            streamer: chatroom?.streamerData?.user?.username,
            event_type: "offline",
            livestream_id: parsedEvent.livestream?.id,
            channel_id: parsedEvent.livestream?.channel?.id
          }
        };
        get().addMessage(chatroomId, streamEndMessage);
        break;
      }
      case "PinnedMessageCreatedEvent":
        get().handlePinnedMessageCreated(chatroomId, parsedEvent);
        break;
      case "PinnedMessageDeletedEvent":
        get().handlePinnedMessageDeleted(chatroomId);
        break;
      case "PollUpdateEvent":
        get().handlePollUpdate(chatroomId, parsedEvent?.poll);
        break;
      case "PollDeleteEvent":
        get().handlePollDelete(chatroomId);
        break;
      case "PredictionCreated":
        get().handlePredictionUpdate(chatroomId, parsedEvent?.prediction, null);
        break;
      case "PredictionUpdated":
        get().handlePredictionUpdate(chatroomId, parsedEvent?.prediction);
        break;
    }
  },

  handleKickConnection: (eventDetail, arrival, observedAt) => {
    const { chatroomId, state, attempt, reason, code } = eventDetail;
    if (!REALTIME_ROOM_STATES.has(state)) return;
    const key = String(chatroomId);
    if (!hasKickRoom(get().chatrooms, key)) return;
    const store = get();
    const room = store.chatrooms.find((candidate) => isKickRoom(candidate) && String(candidate.id) === key);
    if (!room) return;
    const previous = store.kickConnectionStates[key];
    if (previous?.state === "connected" && state !== "connected") {
      kickHistoryRecovery.dropped(key, (lastPublication) => captureKickHistory(
        store.messages[key], lastPublication, arrival ?? nextArrival(), observedAt ?? Date.now(), kickHistoryCleared.has(key),
      ));
    }
    set((store) => ({
      kickConnectionStates: {
        ...store.kickConnectionStates,
        [key]: { state, attempt, ...(reason ? { reason } : {}), ...(code != null ? { code } : {}) },
      },
    }));
    if (state !== "connected" && connectionManager?.chatrooms.has(key)) connectionManager?.noteRealtimeDisconnected?.(chatroomId);
    // Routine notices live in the tab status indicator, including terminal failure.
    // Reconcile modes and livestream state only when the primary subscription is ready.
    if (state === "connected" && previous?.state !== "connected") {
      noteNetworkRecovered();
      const activeRoom = connectionManager?.chatrooms.get(key);
      if (get().kickConnectionStates[key]?.state !== "connected") return;
      kickHistoryRecovery.reconnected(key, room.streamerData?.id);
      if (activeRoom) void connectionManager.refreshRoomInfoOnConnect(activeRoom);
    }
  },

  retryKickConnection: async (roomId) => {
    if (isTwitchRoomId(roomId)) return;
    try {
      if (!connectionManager) await get().initializeConnections();
      await connectionManager?.kickRealtime.retry(roomId);
    } catch {
      get().handleKickConnection({
        chatroomId: roomId,
        state: "failed",
        attempt: get().kickConnectionStates[String(roomId)]?.attempt || 0,
        reason: "Realtime retry unavailable",
      });
    }
  },

  handleStvMessage: ({ type, body, chatroomIds, isPersonalEmoteSet }) => {
    switch (type) {
      case "emote_set.update":
        get().handleEmoteSetUpdate(chatroomIds, body, isPersonalEmoteSet);
        break;
      case "cosmetic.create":
        useCosmeticsStore.getState().addCosmetic(body);
        break;
      case "cosmetic.delete":
        useCosmeticsStore.getState().removeCosmetic(body);
        break;
      case "entitlement.create":
      case "entitlement.delete": {
        const { kind, ref_id: refId, user } = body?.object || {};
        const action = type === "entitlement.create" ? "create" : "delete";
        if (kind === "EMOTE_SET") {
          const key = `${type}:${user?.id}:${refId}`;
          const now = Date.now();
          for (const [id, seenAt] of personalEntitlementDeduper) {
            if (now - seenAt <= 1800000) break;
            personalEntitlementDeduper.delete(id);
          }
          if (personalEntitlementDeduper.has(key)) break;
          personalEntitlementDeduper.set(key, now);
          get().handlePersonalEmoteSetEntitlement(body, action);
        } else if (kind === "BADGE" || kind === "PAINT") {
          useCosmeticsStore.getState().applyEntitlement(body, action);
        } else {
          const span = startSpan(`seventv.unhandled_entitlement_${action}`);
          span?.setAttributes?.({
            'entitlement.object_kind': kind || 'unknown',
            'entitlement.ref_id': refId || 'unknown'
          });
          span?.end?.();
        }
        break;
      }
    }
  },

  // [Notification Sounds & Mentions]
  handleNotification: async (chatroomId, message, effects) => {
    // The Twitch slice handles live alerts using the Twitch account.
    if (isTwitchRoomId(chatroomId)) return;
    try {
      if (message.is_old && message.type !== "message") return;
      if (message.soundPlayed) return;

      const mirror = getNotificationMirror();
      if (!mirror) return;
      await mirror.ready();
      if (effects && !effects.active) return;
      const notificationSettings = mirror.current();
      // Only gate on notifications being enabled; sound and phrases are handled per-trigger below
      if (!notificationSettings?.enabled) return;

      const userId = localStorage.getItem("kickId");
      const username = (localStorage.getItem("kickUsername") || "").toLowerCase();

      // Skip own messages
      if (message?.sender?.id == userId) return;

      // Only handle recent messages (within last 5 seconds)
      const messageTime = new Date(message.created_at || message.timestamp).getTime();
      if (Date.now() - messageTime > 5000) return;

      // CheckIcon if it's a reply to user's message first
      if (message?.metadata?.original_sender?.id == userId && message?.sender?.id != userId) {
        if (notificationSettings?.sound) {
          get().playNotificationSound(chatroomId, message, notificationSettings, effects);
        }
        get().addMention(chatroomId, message, "reply");
        return;
      }

      // CheckIcon for direct @mention of current user's username (case-insensitive)
      if (username && message?.content) {
        try {
          // Use cached regex if username hasn't changed, otherwise rebuild
          if (cachedUsername !== username) {
            cachedMentionRegex = createMentionRegex(username);
            cachedUsername = username;
          }

          if (cachedMentionRegex && cachedMentionRegex.test(message.content)) {
            if (notificationSettings?.sound) {
              get().playNotificationSound(chatroomId, message, notificationSettings, effects);
            }
            get().addMention(chatroomId, message, "mention");
            return;
          }
        } catch (_) {
          // Non-fatal; continue to phrase highlights
        }
      }

      // Otherwise check for highlight phrases (if any configured)
      const phrases = mirror.phrases();
      if (phrases) {
        const content = message.content?.toLowerCase();
        const hasHighlightPhrase = phrases.some((phrase) => content?.includes(phrase));

        if (hasHighlightPhrase) {
          if (notificationSettings?.sound) {
            get().playNotificationSound(chatroomId, message, notificationSettings, effects);
          }
          get().addMention(chatroomId, message, "highlight");
        }
      }
    } catch (error) {
      console.error("[Notifications]: Error handling notification:", error);
    }
  },

  // Helper function to play notification sound
  playNotificationSound: async (chatroomId, message, settings, effects) => {
    try {
      console.log("[Notifications]: Playing notification sound");

      await playNotificationAudio(settings);
      if (!effects || effects.active) get().getUpdateSoundPlayed(chatroomId, message.id);
    } catch (error) {
      console.error("[Notifications]: Error playing notification sound:", error);
    }
  },

  addMessage: (chatroomId, message, effects) => {
    // Twitch rows are owned by the Twitch slice, including their moderation and echo handling.
    if (isTwitchRoomId(chatroomId) || message?.platform === "twitch") return;
    const before = effects && get().messages[chatroomId];
    set((state) => {
      const messages = state.messages[chatroomId] || [];

      // Rooms on screen, in the main panel or a split pane (or a combined pair's Twitch half beside its
      // on-screen Kick anchor), receive messages already read.
      const isRead = message?.is_old || isRoomOnScreen(state, chatroomId);

      const newMessage = {
        ...message,
        chatroom_id: chatroomId,
        deleted: false,
        isRead: isRead,
      };

      const duplicateIndex = messages.findIndex((msg) => msg.id === newMessage.id ||
        (msg.kickRecovered && String(msg.id) === String(newMessage.id)));
      if (duplicateIndex !== -1 &&
          (newMessage.is_old || (!messages[duplicateIndex].is_old && !messages[duplicateIndex].kickRecovered))) {
        return state;
      }

      // Rows that did not get an arrival when received (optimistic, system, history) get one on insertion.
      newMessage.arrival = message?.arrival ?? nextArrival();

      // Only a live publication can confirm a send; a history copy cannot establish delivery.
      if (!newMessage.isOptimistic && !newMessage.is_old && !newMessage.kickRecovered &&
          (newMessage.type === "message" || newMessage.type === "reply")) {
        const replyRoot = newMessage.type === "reply" ? newMessage.metadata?.original_message?.id : null;
        let optimisticIndex = -1;
        let bestRank = Infinity;
        for (let i = 0; i < messages.length; i += 1) {
          const msg = messages[i];
          if (!msg.isOptimistic || msg.content !== newMessage.content ||
            msg.sender?.id !== newMessage.sender?.id || msg.type !== newMessage.type) continue;
          // A queued publication cannot confirm a send that did not exist when it arrived.
          if (effects && newMessage.arrival < msg.arrival) continue;
          const optimisticRoot = msg.metadata?.original_message?.id;
          if (replyRoot && optimisticRoot && optimisticRoot !== replyRoot) continue;
          const late = msg.state === MESSAGE_STATES.FAILED && msg.failureCode === 'SEND_TIMEOUT';
          if (msg.state !== MESSAGE_STATES.OPTIMISTIC && !late) continue;
          // Prefer the known matching root, then an active send over a timed-out send.
          const rank = (replyRoot && !optimisticRoot ? 2 : 0) + (late ? 1 : 0);
          if (rank >= bestRank) continue;
          optimisticIndex = i;
          bestRank = rank;
          if (rank === 0) break;
        }

        if (optimisticIndex !== -1) {
          // Replace optimistic message with confirmed message
          confirmSend(messages[optimisticIndex]);
          const updatedMessages = [...messages];
          updatedMessages[optimisticIndex] = {
            ...newMessage,
            arrival: messages[optimisticIndex].arrival ?? newMessage.arrival,
            state: MESSAGE_STATES.CONFIRMED,
            isOptimistic: false
          };
          if (duplicateIndex !== -1) updatedMessages.splice(duplicateIndex, 1);

          return {
            ...state,
            messages: {
              ...state.messages,
              [chatroomId]: updatedMessages,
            },
          };
        }
      }

      if (duplicateIndex !== -1) return state;
      let updatedMessages = message?.is_old ? [newMessage, ...messages] : [...messages, newMessage];

      // Sort messages by timestamp to handle edge cases where messages arrive out of order
      // Only sort if we have a mix of optimistic and confirmed messages to avoid unnecessary work
      const hasOptimistic = updatedMessages.some(msg => msg.isOptimistic);
      const hasConfirmed = updatedMessages.some(msg => !msg.isOptimistic);

      const ordered = hasOptimistic && hasConfirmed && orderMixedKickRows(messages, updatedMessages, newMessage);

      // Get chat history settings with fallbacks
      const chatHistoryLength = state.chatHistorySettings?.chatHistoryLength || DEFAULT_CHAT_HISTORY_LENGTH;
      
      // Calculate limits: normal = base, paused = 2x, trim = 1.5x
      const normalLimit = chatHistoryLength;
      const pausedLimit = chatHistoryLength * 2;
      const pausedTrimTo = Math.floor(chatHistoryLength * 1.5);

      // Keep a configurable window of messages based on pause state
      if (state.isChatroomPaused?.[chatroomId] && updatedMessages.length > pausedLimit) {
        for (let index = 0; index < updatedMessages.length - pausedTrimTo; index++) {
          cancelConfirmationTimeout(updatedMessages[index]);
        }
        updatedMessages = updatedMessages.slice(-pausedTrimTo);
      } else if (!state.isChatroomPaused?.[chatroomId] && updatedMessages.length > normalLimit) {
        for (let index = 0; index < updatedMessages.length - normalLimit; index++) {
          cancelConfirmationTimeout(updatedMessages[index]);
        }
        updatedMessages = updatedMessages.slice(-normalLimit);
      }

      // Trimming only removes a prefix, which cannot invalidate this proof.
      if (ordered) orderedKickRows.add(updatedMessages);
      return {
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages,
        },
      };
    });

    // Refresh statuses aren't alerts; a replay that changed no live row isn't another alert.
    if (!message.emoteRefreshPending && (!effects || before !== get().messages[chatroomId])) {
      void get().handleNotification(chatroomId, message, effects);
    }
  },

  addChatter: (chatroomId, chatter) => {
    set((state) => {
      const current = state.chatters[chatroomId];
      let ids = chatterIdsByList.get(current);
      if (!ids) ids = current ? indexChatterIds(current) : new Set();

      const id = chatter.id;
      // Keep the previous strict comparison, including numeric versus string IDs.
      if (!Number.isNaN(id) && ids.has(id)) return state;

      const next = current ? current.concat([chatter]) : [chatter];
      // Move the index instead of copying it: a restored previous list must not inherit this ID.
      if (current) chatterIdsByList.delete(current);
      ids.add(id);
      chatterIdsByList.set(next, ids);

      return {
        chatters: {
          ...state.chatters,
          [chatroomId]: next,
        },
      };
    });
  },

  addChatroom: async (username) => {
    try {
      const { chatrooms } = get();

      // Check for duplicates on Kick only.
      const isDuplicate = chatrooms.some(
        (chatroom) =>
          isKickRoom(chatroom) &&
          (chatroom.username.toLowerCase() === username.toLowerCase() ||
            chatroom.username.toLowerCase() === username.replaceAll("-", "_"))
      );

      if (isDuplicate) {
        return { error: "DUPLICATE", message: `Chatroom "${username}" is already added` };
      }

      const full = roomLimitError(get(), "kick");
      if (full) return full;

      const response = await queueChannelFetch(username);
      if (!response?.user) return response;

      // The room list can change while the lookup is in flight. Add through the same limit
      // and validation path as the multi-platform dialog.
      const id = Number(response.chatroom?.id);
      if (get().chatrooms.some((room) => room.id === id)) {
        return { error: "DUPLICATE", message: `Chatroom "${username}" is already added` };
      }
      const result = get().addRooms({ kick: response });
      if (result.error) return { error: result.error, message: result.message };
      return get().chatrooms.find((room) => room.id === result.id);
    } catch (error) {
      console.error("[Chatroom Store]: Error adding chatroom:", error);
    }
  },

  // Update message state (optimistic -> confirmed/failed)
  updateMessageState: (chatroomId, tempId, newState, failure) => {
    set((state) => {
      const messages = state.messages[chatroomId] || [];
      const updatedMessages = messages.map(msg => {
        if (msg.tempId !== tempId) return msg;
        if (newState === MESSAGE_STATES.FAILED && (!msg.isOptimistic || msg.state === MESSAGE_STATES.CONFIRMED)) return msg;
        const message = { ...msg };
        delete message.failureReason;
        delete message.failureCode;
        return newState === MESSAGE_STATES.FAILED
          ? { ...message, state: newState, failureReason: failure?.reason || chatroomErrorHandler(), failureCode: failure?.code }
          : { ...message, state: newState };
      });

      return {
        ...state,
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages
        }
      };
    });
  },

  // Remove optimistic message and replace with confirmed message
  confirmMessage: (chatroomId, tempId, confirmedMessage) => {
    set((state) => {
      const messages = state.messages[chatroomId] || [];
      const updatedMessages = messages.map(msg => {
        if (msg.tempId !== tempId) return msg;
        confirmSend(msg);
        const confirmed = {
          ...confirmedMessage,
          arrival: msg.arrival ?? confirmedMessage.arrival ?? nextArrival(),
          state: MESSAGE_STATES.CONFIRMED,
          isOptimistic: false,
        };
        delete confirmed.failureReason;
        delete confirmed.failureCode;
        delete confirmed[SEND_LIFECYCLE];
        return confirmed;
      });

      return {
        ...state,
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages
        }
      };
    });
  },

  // Remove failed optimistic messages
  removeOptimisticMessage: (chatroomId, tempId) => {
    set((state) => {
      const messages = state.messages[chatroomId] || [];
      cancelConfirmationTimeout(messages.find(msg => msg.tempId === tempId));
      const updatedMessages = messages.filter(msg => msg.tempId !== tempId);

      return {
        ...state,
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages
        }
      };
    });
  },

  // Retry failed optimistic message
  retryFailedMessage: async (chatroomId, tempId) => {
    const messages = get().messages[chatroomId] || [];
    const failedMessage = messages.find(msg => msg.tempId === tempId && msg.state === MESSAGE_STATES.FAILED);

    if (!failedMessage) return false;

    // Remove the failed message
    get().removeOptimisticMessage(chatroomId, tempId);

    // Resend based on message type
    if (failedMessage.type === "reply") {
      return await get().sendReply(chatroomId, failedMessage.content, failedMessage.metadata);
    } else {
      return await get().sendMessage(chatroomId, failedMessage.content);
    }
  },

  removeChatroom: (chatroomId) => {
    pendingEmoteRefreshes.delete(chatroomId);
    endThumbnailRefresh(chatroomId);
    const twitchRoom = isTwitchRoomId(chatroomId);
    (get().messages[chatroomId] || []).forEach(cancelConfirmationTimeout);
    // Kick realtime has separate cleanup; 7TV tracks Twitch rooms through their loaded sets.
    if (!twitchRoom) {
      const key = String(chatroomId);
      kickBurst.cancel(key);
      invalidateKickEffects(key);
      kickHistoryRecovery.invalidate(key);
      kickHistoryDeleted.delete(key);
      kickHistoryCleared.delete(key);
      console.log(`[ChatProvider]: Removing chatroom ${chatroomId}`);
      chatPipeline.removed(chatroomId);
      clearPredictionExpiry(chatroomId);
      clearPollExpiry(chatroomId);
      connectionManager?.removeChatroom(chatroomId);
    }

    const pairsBefore = get().pairs;
    set((state) => {
      const { [chatroomId]: _, ...messages } = state.messages;
      const { [String(chatroomId)]: __, ...kickConnectionStates } = state.kickConnectionStates;
      const { [chatroomId]: ___, ...mentions } = state.mentions;
      const { [chatroomId]: _chatters, ...chatters } = state.chatters;
      const { [chatroomId]: _paused, ...isChatroomPaused } = state.isChatroomPaused;

      const next = {
        chatrooms: state.chatrooms.filter((room) => room.id !== chatroomId),
        messages,
        kickConnectionStates,
        mentions,
        chatters,
        isChatroomPaused,
        splitPaneChatrooms: (state.splitPaneChatrooms || []).filter(
          (id) => !safeChatroomIdMatch(id, chatroomId, 'removeChatroom'),
        ),
      };

      if (twitchRoom) {
        const { [chatroomId]: ____, ...twitchStates } = state.twitchStates || {};
        const { [chatroomId]: _____, ...twitchBadges } = state.twitchBadges || {};
        const { [chatroomId]: ______, ...twitchStvEmotes } = state.twitchStvEmotes;
        const { [chatroomId]: _nativeEmotes, ...twitchEmotes } = state.twitchEmotes;
        next.twitchStates = twitchStates;
        next.twitchBadges = twitchBadges;
        next.twitchStvEmotes = twitchStvEmotes;
        next.twitchEmotes = twitchEmotes;
      }

      if (state.draftMessages?.has(chatroomId)) {
        next.draftMessages = new Map(state.draftMessages);
        next.draftMessages.delete(chatroomId);
      }

      // Closing either half of a pair ends the pair; the other room stays as an ordinary tab.
      const pairs = (state.pairs || []).filter((pair) => pair.kickId !== chatroomId && pair.twitchId !== chatroomId);
      if (pairs.length !== (state.pairs || []).length) next.pairs = pairs;

      return next;
    });
    if (get().pairs !== pairsBefore) saveRoomPairs(get());
  },

  updateChatroomOrder: (chatroomId, newOrder) => {
    set((state) => ({
      chatrooms: state.chatrooms.map((room) => (room.id === chatroomId ? { ...room, order: newOrder } : room)),
    }));

    updateSavedChatrooms(
      (savedId) => savedId === chatroomId,
      (room) => ({ ...room, order: newOrder }),
    );
  },

  reorderChatrooms: (reorderedChatrooms) => {
    // A room the caller does not list (the hidden Twitch half of a combined pair) stays, after the listed rooms.
    const listed = new Set(reorderedChatrooms.map((chatroom) => chatroom.id));
    const chatroomsWithNewOrder = [
      ...reorderedChatrooms,
      ...get().chatrooms.filter((chatroom) => !listed.has(chatroom.id)),
    ].map((chatroom, index) => ({
      ...chatroom,
      order: index,
    }));

    set({ chatrooms: chatroomsWithNewOrder });
    saveChatrooms(chatroomsWithNewOrder);
  },

  // Split pane management methods
  addToSplitPane: (chatroomId) => {
    const normalizedId = normalizeChatroomIdForSplitPane(chatroomId);
    if (normalizedId == null) {
      console.warn('[SplitPane] Ignoring invalid chatroom id for split pane');
      return;
    }

    set((state) => {
      const currentSplitPanes = state.splitPaneChatrooms || [];
      const targetRoom = state.chatrooms.find((room) =>
        safeChatroomIdMatch(room.id, normalizedId, 'addToSplitPane:lookup'),
      );
      if (!targetRoom) {
        console.warn('[SplitPane] Tried to add unknown chatroom to split pane');
        return state;
      }

      const alreadySplit = currentSplitPanes.some((id) =>
        safeChatroomIdMatch(id, targetRoom.id, 'addToSplitPane:duplicate'),
      );
      // The main panel's room is already on screen.
      const isMainRoom =
        state.currentChatroomId != null && safeChatroomIdMatch(state.currentChatroomId, targetRoom.id, 'addToSplitPane:main');
      if (alreadySplit || isMainRoom) {
        return state;
      }

      return {
        splitPaneChatrooms: [...currentSplitPanes, targetRoom.id],
      };
    });
  },

  removeFromSplitPane: (chatroomId) => {
    set((state) => ({
      splitPaneChatrooms: (state.splitPaneChatrooms || []).filter(
        (id) => !safeChatroomIdMatch(id, chatroomId, 'removeFromSplitPane'),
      ),
    }));
  },

  // Puts `replacementId` in the split slot holding `chatroomId`, e.g. the old main room when a split room moves to
  // main. A replacement already in another split trades slots with `chatroomId`; a missing one frees the slot.
  replaceInSplitPane: (chatroomId, replacementId) => {
    set((state) => {
      const splits = state.splitPaneChatrooms || [];
      const index = splits.findIndex((id) => safeChatroomIdMatch(id, chatroomId, 'replaceInSplitPane'));
      if (index === -1) return state;

      const replacement = state.chatrooms.find((room) =>
        safeChatroomIdMatch(room.id, replacementId, 'replaceInSplitPane:lookup'),
      );
      const next = [...splits];
      if (!replacement) {
        next.splice(index, 1);
        return { splitPaneChatrooms: next };
      }
      const otherIndex = splits.findIndex((id) =>
        safeChatroomIdMatch(id, replacement.id, 'replaceInSplitPane:duplicate'),
      );
      if (otherIndex !== -1) next[otherIndex] = splits[index];
      next[index] = replacement.id;
      return { splitPaneChatrooms: next };
    });
  },

  clearSplitPane: () => {
    set({ splitPaneChatrooms: [] });
  },

  handleUserBanned: (chatroomId, event, arrival) => {
    if (!hasKickRoom(get().chatrooms, chatroomId)) return;
    set((state) => {
      const messages = state.messages[chatroomId];
      if (!messages) return state;

      const updatedMessages = messages.map((message) => {
        if (message?.sender?.id === event?.user?.id) {
          if (!message.isOptimistic) rememberKickDeletion(chatroomId, message.id);
          return {
            ...message,
            deleted: true,
            modAction: event?.permanent ? "banned" : "ban_temporary",
            modActionDetails: event,
          };
        }
        return message;
      });

      return {
        ...state,
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages,
        },
      };
    });

    // The timeline chooses the specific notice, the generic fallback, or neither.
    const moderationMessage = {
      id: crypto.randomUUID(),
      type: "moderation",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      arrival,
      sender: { username: "system" },
      metadata: {
        action: event?.permanent ? "banned" : "timed_out",
        target_user: event?.user?.username,
        moderator: event?.banned_by?.username,
        permanent: event?.permanent,
        duration: event?.duration,
        ...event
      },
    };

    get().addMessage(chatroomId, moderationMessage);
  },

  // Synchronous, like bans, so a later ban cannot overtake it. The timeline hides the notice when bans are off.
  handleUserUnbanned: (chatroomId, event, arrival) => {
    if (!hasKickRoom(get().chatrooms, chatroomId)) return;
    set((state) => {
      const messages = state.messages[chatroomId];
      if (!messages) return state;

      const updatedMessages = messages.map((message) => {
        if (message?.sender?.id === event?.user?.id) {
          return { ...message, deleted: false, modAction: "unbanned", modActionDetails: event };
        }
        return message;
      });

      return {
        ...state,
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages,
        },
      };
    });

    // Add a moderation notification message for unban
    const moderationMessage = {
      id: crypto.randomUUID(),
      type: "moderation",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      arrival,
      sender: { username: "system" },
      metadata: {
        action: "unbanned",
        target_user: event?.user?.username,
        moderator: event?.unbanned_by?.username,
        permanent: false,
        ...event
      },
    };

    get().addMessage(chatroomId, moderationMessage);
  },

  // handleUpdatePlaySound: (chatroomId, messageId) => {
  //   set((state) => {
  //     return {
  //       ...state,
  //       messages: state.messages[chatroomId].map((message) => {
  //         if (message.id === messageId) {
  //           return { ...message, playSound: !message.playSound };
  //         }
  //         return message;
  //       }),
  //     };
  //   });
  // },

  handleMessageDelete: (chatroomId, messageId) => {
    if (isTwitchRoomId(chatroomId)) return;
    const id = kickMessageKey(messageId);
    if (id === undefined) return;
    rememberKickDeletion(chatroomId, id);
    set((state) => {
      const messages = state.messages[chatroomId];
      if (!messages) return state;

      const updatedMessages = messages.map((message) => {
        if (kickMessageKey(message.id) === id) {
          return { ...message, deleted: true };
        }
        return message;
      });

      return {
        ...state,
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages,
        },
      };
    });

    // Update persistent logs with deleted status
    window.app.logs.updateDeleted(chatroomId, messageId);
    window.app.replyLogs.updateDeleted(chatroomId, messageId);
  },

  getDeleteMessage: async (chatroomId, messageId) => {
    if (isTwitchRoomId(chatroomId)) return false;
    try {
      await window.app.modActions.getDeleteMessage(chatroomId, messageId);
      return true;
    } catch (error) {
      console.error("[Delete Message]: Error getting delete message:", error);

      // if (error.response?.status === 400) {
      //   const errMsg = chatroomErrorHandler({ code: "DELETE_MESSAGE_ERROR" });
      //   get().addMessage(chatroomId, {
      //     id: crypto.randomUUID(),
      //     type: "system",
      //     content: errMsg,
      //     timestamp: new Date().toISOString(),
      //   });
      // }

      return false;
    }
  },

  getPinMessage: async (chatroomId, messageData) => {
    if (isTwitchRoomId(chatroomId)) return false;
    try {
      await window.app.kick.getPinMessage(messageData);
      return true;
    } catch (error) {
      console.error("[Pin Message]: Error getting pin message:", error);
      if (messageData?.type === "dialog") return false;

      if (error.response?.status === 400) {
        const errMsg = chatroomErrorHandler({ code: "PINNED_MESSAGE_NOT_FOUND_ERROR" });
        get().addMessage(chatroomId, {
          id: crypto.randomUUID(),
          type: "system",
          content: errMsg,
          timestamp: new Date().toISOString(),
        });
      }

      return false;
    }
  },

  handlePinnedMessageCreated: (chatroomId, event) => {
    set((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (room.id === chatroomId) {
          return { ...room, pinDetails: event };
        }
        return room;
      }),
    }));
  },

  // `poll` is a Kick poll from the realtime broadcast or the poll endpoint. `remaining` is a snapshot in seconds, so the
  // store keeps an absolute `endsAt`. Results stay up for `result_display_duration` seconds after the end; once the poll
  // has ended, Kick reports that field as the seconds of results left. The broadcast always says `has_voted: false`;
  // the vote recorded for the same poll is kept. `shownAt` changes only when a different poll starts.
  handlePollUpdate: (chatroomId, poll) => {
    if (!poll?.title || !Array.isArray(poll.options)) return;
    const room = get().chatrooms.find((r) => String(r.id) === String(chatroomId));
    if (!room) return;

    const now = Date.now();
    const remaining = Math.max(0, Number(poll.remaining) || 0);
    const current = room.pollDetails;
    // The same question asked again after the last one ended is a new poll.
    const samePoll = Boolean(current) && pollKey(current) === pollKey(poll) && !(remaining > 0 && now >= current.endsAt);
    const keepVote = samePoll && current.has_voted && !poll.has_voted;
    const endsAt = samePoll && remaining === 0 ? Math.min(current.endsAt, now) : now + remaining * 1000;
    const pollDetails = {
      ...poll,
      endsAt,
      shownAt: samePoll ? current.shownAt : now,
      has_voted: keepVote || Boolean(poll.has_voted),
      voted_option_id: keepVote ? current.voted_option_id : (poll.voted_option_id ?? null),
    };

    set((state) => ({
      chatrooms: state.chatrooms.map((r) => (r === room ? { ...r, pollDetails } : r)),
    }));

    clearPollExpiry(chatroomId);
    const hideAt = (remaining > 0 ? endsAt : now) + Math.max(0, Number(poll.result_display_duration) || 0) * 1000;
    pollExpiryTimers.set(
      String(chatroomId),
      setTimeout(() => get().handlePollDelete(chatroomId), Math.max(0, hideAt - now)),
    );
  },

  // Re-reads the room's poll so the counts and the account's own vote stay current. Only updates the poll already
  // shown: a response that arrives after the poll was deleted does not bring it back.
  refreshPoll: async (chatroomId, slug) => {
    if (isTwitchRoomId(chatroomId)) return;
    let response;
    try {
      response = await window.app.kick.getInitialPollInfo(slug);
    } catch {
      return;
    }
    const poll = response?.data?.status?.code === 200 ? response.data.data?.poll : null;
    const current = get().chatrooms.find((room) => String(room.id) === String(chatroomId))?.pollDetails;
    if (!poll?.title || !Array.isArray(poll.options) || !current || pollKey(current) !== pollKey(poll)) return;
    get().handlePollUpdate(chatroomId, poll);
  },

  // Records the account's accepted vote until Kick's own counts arrive.
  markPollVoted: (chatroomId, optionId) => {
    set((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        const poll = room.pollDetails;
        if (String(room.id) !== String(chatroomId) || !poll || poll.has_voted) return room;
        const options = poll.options.map((option) => (option.id === optionId ? { ...option, votes: option.votes + 1 } : option));
        return { ...room, pollDetails: { ...poll, options, has_voted: true, voted_option_id: optionId } };
      }),
    }));
  },

  handlePinnedMessageDeleted: (chatroomId) => {
    set((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (room.id === chatroomId) {
          return { ...room, pinDetails: null };
        }
        return room;
      }),
    }));
  },

  handlePollDelete: (chatroomId) => {
    clearPollExpiry(chatroomId);
    set((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        String(room.id) === String(chatroomId) && room.pollDetails ? { ...room, pollDetails: null } : room,
      ),
    }));
  },

  // `prediction` is a Kick channel-points prediction (state ACTIVE, LOCKED, RESOLVED or CANCELLED) from the realtime
  // broadcast, the latest-prediction endpoint or a bet response. `userVote` is the account's bet
  // (`{ outcome_id, total_vote_amount }`), null for none, or undefined to keep the bet recorded for the same prediction.
  // A cancelled prediction disappears; a resolved one stays up for PREDICTION_RESULT_MS after it was resolved.
  handlePredictionUpdate: (chatroomId, prediction, userVote) => {
    if (!prediction?.id || !Array.isArray(prediction.outcomes) || prediction.outcomes.length < 2) return;
    const room = get().chatrooms.find((r) => String(r.id) === String(chatroomId));
    if (!room) return;
    const current = room.predictionDetails;
    const same = current?.prediction.id === prediction.id;

    const now = Date.now();
    const resolvedAt = Date.parse(prediction.updated_at);
    const hideAt = prediction.state === "RESOLVED" ? (Number.isNaN(resolvedAt) ? now : resolvedAt) + PREDICTION_RESULT_MS : null;
    if (prediction.state === "CANCELLED" || (hideAt !== null && now >= hideAt)) {
      if (same) get().handlePredictionDelete(chatroomId);
      return;
    }

    const predictionDetails = {
      prediction,
      userVote: userVote === undefined ? (same ? current.userVote : null) : userVote,
      shownAt: same ? current.shownAt : now,
      receivedAt: now,
    };
    set((state) => ({
      chatrooms: state.chatrooms.map((r) => (r === room ? { ...r, predictionDetails } : r)),
    }));

    clearPredictionExpiry(chatroomId);
    if (hideAt !== null) {
      predictionExpiryTimers.set(String(chatroomId), setTimeout(() => get().handlePredictionDelete(chatroomId), hideAt - now));
    }
  },

  // Loads the room's latest prediction with the account's bet. A realtime update that arrived while the request was
  // in flight is newer, so the response is then dropped. Resolves without change when signed out.
  refreshPrediction: async (chatroomId, slug) => {
    if (isTwitchRoomId(chatroomId)) return;
    const startedAt = Date.now();
    let body;
    try {
      body = await window.app.kick.getLatestPrediction(slug);
    } catch {
      return;
    }
    if (body === null) return;
    const current = get().chatrooms.find((room) => String(room.id) === String(chatroomId))?.predictionDetails;
    if (current && current.receivedAt >= startedAt) return;
    const latest = body?.data;
    if (latest?.prediction) get().handlePredictionUpdate(chatroomId, latest.prediction, latest.user_vote ?? null);
    else if (current) get().handlePredictionDelete(chatroomId);
  },

  // Applies Kick's answer to an accepted bet. Its prediction snapshot may be older than a broadcast already shown;
  // the larger pool of an open prediction is the newer one.
  recordPredictionVote: (chatroomId, data) => {
    const current = get().chatrooms.find((room) => String(room.id) === String(chatroomId))?.predictionDetails;
    if (!data?.prediction || current?.prediction.id !== data.prediction.id) return;
    const keepShown = current.prediction.state !== "ACTIVE" || predictionPool(current.prediction) > predictionPool(data.prediction);
    get().handlePredictionUpdate(chatroomId, keepShown ? current.prediction : data.prediction, data.user_vote ?? current.userVote);
  },

  handlePredictionDelete: (chatroomId) => {
    clearPredictionExpiry(chatroomId);
    set((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        String(room.id) === String(chatroomId) && room.predictionDetails ? { ...room, predictionDetails: null } : room,
      ),
    }));
  },

  handleStreamStatus: (chatroomId, event, isLive) => {
    const currentChatroom = get().chatrooms.find((room) => String(room.id) === String(chatroomId));
    if (!isKickRoom(currentChatroom)) return;
    const updatedChatroom = {
      ...currentChatroom,
      isStreamerLive: isLive,
      streamerData: {
        ...currentChatroom.streamerData,
        livestream: isLive ? livestreamFromEvent(currentChatroom.streamerData?.livestream, event?.livestream) : null,
      },
    };

    set((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (String(room.id) === String(chatroomId)) {
          return updatedChatroom;
        }
        return room;
      }),
    }));
    endObsoleteThumbnailRefresh(get, chatroomId);
    if (connectionManager?.chatrooms.has(String(chatroomId))) {
      void connectionManager.kickRealtime.addChatroom(updatedChatroom);
    }

    // Update local storage with the updated chatroom
    updateSavedChatrooms(
      (savedId) => String(savedId) === String(chatroomId),
      () => updatedChatroom,
    );
  },

  // Gives a live room its thumbnail without touching any other livestream field, so a delayed answer cannot undo a
  // newer title or viewer update. A room that already has one, or is no longer live, is left as it is.
  setLiveThumbnail: (chatroomId, thumbnail) => {
    const room = get().chatrooms.find((candidate) => String(candidate.id) === String(chatroomId));
    const livestream = room?.streamerData?.livestream;
    const usable = usableThumbnail(thumbnail);
    if (!isKickRoom(room) || !room.isStreamerLive || !livestream || livestream.thumbnail?.url || !usable) return false;

    const updatedChatroom = {
      ...room,
      streamerData: { ...room.streamerData, livestream: { ...livestream, thumbnail: usable } },
    };
    set((state) => ({
      chatrooms: state.chatrooms.map((candidate) => (String(candidate.id) === String(chatroomId) ? updatedChatroom : candidate)),
    }));
    updateSavedChatrooms(
      (savedId) => String(savedId) === String(chatroomId),
      () => updatedChatroom,
    );
    return true;
  },

  setInitialChatroomInfo: (chatroomId, chatroomData) => {
    if (!chatroomData || isTwitchRoomId(chatroomId)) return;

    const hydrateSpan = startSpan('chat.mode.hydrate', {
      'chat.id': chatroomId,
      'chat.slug': chatroomData?.slug || chatroomData?.chatroom?.slug || '',
      'chat.mode.string': chatroomData?.chatroom?.chat_mode || '',
      'chat.mode.emotes': Boolean(chatroomData?.chatroom?.emotes_mode),
      'chat.mode.followers': Boolean(chatroomData?.chatroom?.followers_mode),
      'chat.mode.subscribers': Boolean(chatroomData?.chatroom?.subscribers_mode),
      'chat.mode.slow': Boolean(chatroomData?.chatroom?.slow_mode),
      'chat.mode.account_age': Boolean(chatroomData?.chatroom?.account_age?.enabled || chatroomData?.chatroom?.account_age),
    });

    set((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (safeChatroomIdMatch(room.id, chatroomId, 'setInitialChatroomInfo')) {
          return {
            ...room,
            initialChatroomInfo: chatroomData,
            isStreamerLive: chatroomData?.livestream?.is_live,
            streamerData: {
              ...withRefreshedProfilePic(room.streamerData, chatroomData),
              livestream: livestreamFromRoomInfo(room.streamerData?.livestream, chatroomData?.livestream),
            },
          };
        }
        return room;
      }),
    }));

    updateSavedChatrooms(
      (roomId) => safeChatroomIdMatch(roomId, chatroomId, 'setInitialChatroomInfo:storage'),
      (room) => ({
        ...room,
        initialChatroomInfo: chatroomData,
        isStreamerLive: chatroomData?.livestream?.is_live,
        streamerData: {
          ...withRefreshedProfilePic(room.streamerData, chatroomData),
          livestream: livestreamFromRoomInfo(room.streamerData?.livestream, chatroomData?.livestream),
        },
      }),
    );
    endObsoleteThumbnailRefresh(get, chatroomId);

    const modeFlags = {
      emotes_mode: Boolean(chatroomData?.chatroom?.emotes_mode),
      followers_mode: Boolean(chatroomData?.chatroom?.followers_mode),
      subscribers_mode: Boolean(chatroomData?.chatroom?.subscribers_mode),
      slow_mode: Boolean(chatroomData?.chatroom?.slow_mode),
      account_age_mode: Boolean(chatroomData?.chatroom?.account_age?.enabled || chatroomData?.chatroom?.account_age),
    };

    recordChatModeFeatureUsage('chat_mode_hydrate', 'hydrate', {
      chatroom_id: String(chatroomId),
      slug: chatroomData?.slug || chatroomData?.chatroom?.slug,
      chat_mode: chatroomData?.chatroom?.chat_mode,
      ...modeFlags,
    });

    endSpanOk(hydrateSpan);
  },

  handleChatroomUpdated: (chatroomId, event) => {
    if (isTwitchRoomId(chatroomId)) return;
    let driftEvents = [];
    let modeChanges = [];
    let latestFlags = null;

    set((state) => {
      let foundMatch = false;
      const updatedChatrooms = state.chatrooms.map((room) => {
        if (safeChatroomIdMatch(room.id, chatroomId, 'handleChatroomUpdated')) {
          foundMatch = true;
          const prevInitial = room.initialChatroomInfo?.chatroom;
          const prevLive = room.chatroomInfo;
          const updatedRoom = { ...room, chatroomInfo: event };

          const extractFlags = (source) => ({
            emotes_mode: source?.emotes_mode ?? null,
            followers_mode: source?.followers_mode ?? null,
            subscribers_mode: source?.subscribers_mode ?? null,
            slow_mode: source?.slow_mode ?? null,
            account_age_mode:
              typeof source?.account_age === 'object'
                ? source?.account_age?.enabled ?? null
                : source?.account_age ?? null,
          });

          const newFlags = extractFlags(event);
          const prevLiveFlags = extractFlags(prevLive);
          const prevInitialFlags = extractFlags(prevInitial);

          Object.entries(newFlags).forEach(([key, value]) => {
            const prevInitialValue = prevInitialFlags[key];
            const prevLiveValue = prevLiveFlags[key];

            if (prevInitialValue !== null && prevInitialValue !== undefined && value !== prevInitialValue) {
              driftEvents.push({ key, previous: prevInitialValue, next: value });
            }

            if (prevLiveValue !== null && prevLiveValue !== undefined && value !== prevLiveValue) {
              modeChanges.push({ key, previous: prevLiveValue, next: value });
            }
          });

          latestFlags = {
            emotes_mode: Boolean(event?.emotes_mode),
            followers_mode: Boolean(event?.followers_mode),
            subscribers_mode: Boolean(event?.subscribers_mode),
            slow_mode: Boolean(event?.slow_mode),
            account_age_mode: Boolean(event?.account_age?.enabled || event?.account_age),
          };

          return updatedRoom;
        }
        return room;
      });

      // Report unmatched chatroom events to telemetry - this is critical!
      if (!foundMatch) {
        const error = new Error('ChatroomUpdatedEvent received for unknown chatroom');
        const kickRooms = state.chatrooms.filter(isKickRoom);
        console.error('[ChatProvider] CRITICAL: Unmatched ChatroomUpdatedEvent', {
          chatroomId,
          availableChatrooms: kickRooms.map(r => ({ id: r.id, username: r.username })),
          event
        });

        window.app?.telemetry?.recordError?.(error, {
          operation: 'handleChatroomUpdated',
          chatroomId: String(chatroomId),
          chatroomIdType: typeof chatroomId,
          availableChatroomCount: kickRooms.length,
          availableChatroomIds: kickRooms.map(r => r.id).join(','),
          severity: 'critical',
          category: 'unmatched_chatroom_event'
        });
      }

      return { chatrooms: updatedChatrooms };
    });

    try {
      const room = get().chatrooms.find((r) => safeChatroomIdMatch(r.id, chatroomId, 'handleChatroomUpdated:telemetry'));
      const slug = room?.slug || room?.streamerData?.user?.username;

      const emitUsage = (name, payload) => {
        recordChatModeFeatureUsage(name, 'update', {
          chatroom_id: String(chatroomId),
          slug,
          ...payload,
        });
      };

      if (!latestFlags && room?.chatroomInfo) {
        latestFlags = {
          emotes_mode: Boolean(room.chatroomInfo?.emotes_mode),
          followers_mode: Boolean(room.chatroomInfo?.followers_mode),
          subscribers_mode: Boolean(room.chatroomInfo?.subscribers_mode),
          slow_mode: Boolean(room.chatroomInfo?.slow_mode),
          account_age_mode: Boolean(room.chatroomInfo?.account_age?.enabled || room.chatroomInfo?.account_age),
        };
      }

      if (latestFlags) {
        emitUsage('chat_mode_update_snapshot', latestFlags);
      }

      if (driftEvents.length) {
        driftEvents.forEach(({ key, previous, next }) => {
          emitUsage('chat_mode_drift', { mode: key, previous, next });
        });
      }

      if (modeChanges.length) {
        emitUsage('chat_mode_changed', {
          changes: modeChanges.map(({ key, previous, next }) => `${key}:${previous}->${next}`).join(','),
        });
      }

      modeChangesRef.set(chatroomId, modeChanges);
    } catch (err) {
      window.app?.telemetry?.recordError?.(err, {
        operation: 'chat_mode_update_telemetry',
        chatroom_id: String(chatroomId),
      });
    }
  },

  // Add initial chatroom messages, reverse the order of the messages
  addInitialChatroomMessages: (chatroomId, data) => {
    const key = String(chatroomId);
    if (isTwitchRoomId(chatroomId) || kickHistoryCleared.has(key)) return;

    // Common case: replay the per-row loop in memory and publish once. Optimistic
    // (pending or failed) existing rows, history copies of them, paused and normal
    // trims are all simulated step by step so position, dedupe and timer
    // cancellation match addMessage exactly; only malformed input, Twitch history
    // rows, or a bad limit fall through to the original loop below.
    const state = get();
    const existingRows = state.messages[key] || [];
    const existingChatters = state.chatters[key];
    const deletedIds = kickHistoryDeleted.get(key);
    let batch = Array.isArray(data) && Array.isArray(existingRows) &&
      (existingChatters == null || Array.isArray(existingChatters));
    const existingIds = new Set();
    if (batch) {
      for (const row of existingRows) {
        if (!row || typeof row !== "object") {
          batch = false;
          break;
        }
        existingIds.add(kickMessageKey(row.id));
      }
    }
    if (batch && existingChatters) {
      for (const chatter of existingChatters) {
        if (!chatter || typeof chatter !== "object") {
          batch = false;
          break;
        }
      }
    }

    // Validate newest first, mirroring the loop: a malformed row aborts before
    // any side effect, so the fallback reproduces the same partial effects.
    const retained = [];
    if (batch) {
      const seen = new Set(existingIds);
      for (let index = data.length - 1; index >= 0; index--) {
        const message = data[index];
        if (!message || typeof message !== "object" || Array.isArray(message) ||
            message.platform === "twitch") {
          batch = false;
          break;
        }
        const id = kickMessageKey(message.id);
        if (seen.has(id) || deletedIds?.has(id)) continue;
        seen.add(id);
        const sender = message.sender;
        if (!sender || typeof sender !== "object") {
          batch = false;
          break;
        }
        let metadata;
        try {
          metadata = JSON.parse(message.metadata);
        } catch {
          batch = false;
          break;
        }
        retained.push({ message, metadata });
      }
    }

    const limit = state.chatHistorySettings?.chatHistoryLength || DEFAULT_CHAT_HISTORY_LENGTH;
    const paused = Boolean(state.isChatroomPaused?.[chatroomId]);
    if (batch && (!Number.isInteger(limit) || limit <= 0)) batch = false;

    if (batch) {
      // The manager supplies oldest first. Stamp in that order, then replay
      // newest first exactly as the per-row loop would.
      for (const message of data) message.arrival = nextArrival();
      if (retained.length === 0) return;

      const chatterIds = new Set();
      const nextChatters = existingChatters ? [...existingChatters] : [];
      for (const chatter of existingChatters || []) chatterIds.add(chatter.id);
      const rows = [...existingRows];
      const isOptimistic = (row) => Boolean(row.isOptimistic);
      let optimistic = rows.filter(isOptimistic).length;
      let rowsSorted = false;
      const toCancel = [];
      const trim = (drop) => {
        const dropped = rows.splice(0, drop);
        if (optimistic) optimistic -= dropped.filter(isOptimistic).length;
        toCancel.push(...dropped);
      };
      for (const { message, metadata } of retained) {
        message.is_old = true;
        message.metadata = metadata;
        const sender = message.sender;
        // addChatter: strict id match, NaN ids always append.
        if (Number.isNaN(sender.id) || !chatterIds.has(sender.id)) {
          chatterIds.add(sender.id);
          nextChatters.push(sender);
        }
        const newRow = { ...message, chatroom_id: chatroomId, deleted: false, isRead: true };
        rows.unshift(newRow);
        if (newRow.isOptimistic) optimistic += 1;
        if (optimistic > 0 && optimistic < rows.length) {
          if (rowsSorted && Number.isFinite(kickMessageTime(newRow))) {
            // A stable sort keeps the prepended row ahead of rows with an
            // equal time, so it belongs before the first row with time >= its own.
            const time = kickMessageTime(newRow);
            // Search only the rows after the prepended one (index 0).
            let low = 1;
            let high = rows.length;
            while (low < high) {
              const middle = (low + high) >>> 1;
              if (kickMessageTime(rows[middle]) < time) low = middle + 1;
              else high = middle;
            }
            rows.splice(0, 1);
            rows.splice(low - 1, 0, newRow);
          } else {
            rows.sort((a, b) => kickMessageTime(a) - kickMessageTime(b));
            rowsSorted = rows.every((row) => Number.isFinite(kickMessageTime(row)));
          }
        }
        if (paused && rows.length > limit * 2) {
          trim(rows.length - Math.floor(limit * 1.5));
        } else if (!paused && rows.length > limit) {
          trim(rows.length - limit);
        }
      }

      const chattersChanged = nextChatters.length !== (existingChatters?.length || 0);
      set((current) => ({
        ...(chattersChanged ? { chatters: { ...current.chatters, [chatroomId]: nextChatters } } : {}),
        messages: { ...current.messages, [chatroomId]: rows },
      }));
      // Timers cancel only for rows the trims actually dropped, and only
      // after the single publish, so a history copy never confirms a send.
      for (const row of toCancel) cancelConfirmationTimeout(row);
      for (const { message } of retained) {
        window.app.logs.add({
          chatroomId: chatroomId,
          userId: message.sender.id,
          message: message,
        });
        if (!message.emoteRefreshPending) get().handleNotification(chatroomId, message);
      }
      return;
    }

    const existing = new Set();
    for (const row of get().messages[key] || []) existing.add(kickMessageKey(row.id));
    const deleted = kickHistoryDeleted.get(key);
    // The manager supplies oldest first. Stamp in that order, then prepend newest first.
    for (const message of data) message.arrival = nextArrival();
    for (let index = data.length - 1; index >= 0; index--) {
      const message = data[index];
      const id = kickMessageKey(message.id);
      if (existing.has(id) || deleted?.has(id)) continue;
      existing.add(id);
      message.is_old = true;
      message.metadata = JSON.parse(message.metadata);

      get().addChatter(chatroomId, message?.sender);
      window.app.logs.add({
        chatroomId: chatroomId,
        userId: message?.sender?.id,
        message: message,
      });

      get().addMessage(chatroomId, message);
    }
  },

  handleChatroomPause: (chatroomId, isPaused) => {
    set((state) => ({
      isChatroomPaused: { ...state.isChatroomPaused, [chatroomId]: isPaused },
    }));
  },

  updateChatHistorySettings: (settings) => {
    set((state) => ({
      chatHistorySettings: { ...state.chatHistorySettings, ...settings },
    }));
  },

  handleEmoteSetUpdate: (chatroomIds, body, isPersonalEmoteSet) => {
    // 7TV sends every chatter's personal-set updates to each room; only the user's own sets apply, and the rest
    // must not create spans, which would otherwise dominate trace volume.
    if (isPersonalEmoteSet) {
      const personalEmoteSets = get().personalEmoteSets;
      if (!Array.isArray(personalEmoteSets) || !personalEmoteSets.some((set) => set.setInfo?.id === body?.id)) return;
    }

    const updateSpan = startSpan('seventv.emote_set_update', chatroomIds.length ? {
      'chatroom.id': chatroomIds[0], 'chatroom.count': chatroomIds.length,
    } : {});

    const startTime = performance.now();

    if (!body) {
      updateSpan?.addEvent?.('empty_body_received');
      endSpanOk(updateSpan);
      return;
    }

    const { pulled = [], pushed = [], updated = [] } = body;

    updateSpan?.setAttributes?.({
      'emotes.pulled.count': pulled.length,
      'emotes.pushed.count': pushed.length,
      'emotes.updated.count': updated.length
    });

    // Use the isPersonalEmoteSet flag from the WebSocket layer
    const isPersonalSetUpdate = isPersonalEmoteSet ?? false;

    // Handle personal emote set updates GLOBALLY (not per-chatroom)
    if (isPersonalSetUpdate) {
      const updateSignature = JSON.stringify({ pulled, pushed, updated });

      // Use a stable signature to prevent processing the same personal set update multiple times
      const updateKey = `personal_${body?.id || 'unknown'}_${updateSignature}`;
      if (get().recentPersonalUpdates?.has?.(updateKey)) {
        updateSpan?.addEvent?.('personal_set_already_processed');
        endSpanOk(updateSpan);
        return;
      }

      // Mark this update as processed
      const recentUpdates = get().recentPersonalUpdates || new Set();
      recentUpdates.add(updateKey);

      // Clean old update keys (keep only last 100)
      if (recentUpdates.size > 100) {
        const updatesArray = Array.from(recentUpdates);
        updatesArray.slice(0, updatesArray.length - 100).forEach(key => recentUpdates.delete(key));
      }

      set({ recentPersonalUpdates: recentUpdates });

      // Process personal emote set update once globally
      get().handlePersonalEmoteSetUpdate(body, updateSpan);
      return;
    }

    const setId = body.id || body.object_id || body.emote_set_id;
    const state = get();
    const updateKey = `channel_${setId}_${JSON.stringify({ pulled, pushed, updated })}`;
    const { recentChannelUpdates } = state;
    if (recentChannelUpdates.has(updateKey)) {
      updateSpan?.addEvent?.('channel_update_already_processed');
      endSpanOk(updateSpan);
      return;
    }

    const roomIds = new Set(chatroomIds);
    const rooms = [];
    for (const room of state.chatrooms) {
      if (!roomIds.has(room.id)) continue;
      const sets = isKickRoom(room) ? room.channel7TVEmotes : state.twitchStvEmotes[room.id];
      const channelSet = Array.isArray(sets)
        ? sets.find((set) => set.type === "channel" && set.setInfo?.id === setId)
        : null;
      if (channelSet) rooms.push({ room, sets, channelSet });
    }
    if (!rooms.length) {
      updateSpan?.addEvent?.('no_channel_emotes');
      endSpanOk(updateSpan);
      return;
    }

    recentChannelUpdates.add(updateKey);
    if (recentChannelUpdates.size > 200) recentChannelUpdates.delete(recentChannelUpdates.values().next().value);

    const change = channelEmoteChange(pulled, pushed, updated);
    const kickEmotes = new Map();
    let twitchEmotes;
    const announcements = new Map();
    for (const { room, sets, channelSet } of rooms) {
      const emotes = channelSet.emotes.filter((emote) => !change.replacedIds.has(emote.id));
      for (const emote of change.replacements.values()) emotes.push(emote);
      emotes.sort((a, b) => a.name.localeCompare(b.name));
      const next = sets.map((entry) => entry === channelSet ? { ...channelSet, emotes } : entry);
      if (isKickRoom(room)) {
        kickEmotes.set(room.id, next);
      } else {
        twitchEmotes ??= { ...state.twitchStvEmotes };
        twitchEmotes[room.id] = next;
      }

      if (!body.actor) continue;
      const paneId = visibleRoomId(room.id, state.pairs);
      if (announcements.has(paneId)) continue;
      const removed = [];
      for (const entry of change.removals) {
        const emote = entry.name ? entry : channelSet.emotes.find((emote) => emote.id === entry.id);
        if (emote) removed.push(emote);
      }
      if (!change.added.length && !removed.length && !change.renamed.length) continue;
      announcements.set(paneId, { room, data: {
        setType: "channel",
        setName: channelSet.setInfo.name || "Channel",
        typeOfUpdate: change.added.length ? "added" : removed.length ? "removed" : "updated",
        setId,
        authoredBy: body.actor,
        added: change.added,
        removed,
        updated: change.renamed,
      } });
    }

    const chatrooms = kickEmotes.size ? state.chatrooms.map((room) =>
      kickEmotes.has(room.id) ? { ...room, channel7TVEmotes: kickEmotes.get(room.id) } : room
    ) : state.chatrooms;
    set({ chatrooms, twitchStvEmotes: twitchEmotes ?? state.twitchStvEmotes });
    for (const [roomId, sets] of kickEmotes) {
      updateSavedRoomEmotes(
        (savedId) => String(savedId) === String(roomId),
        { channel7TVEmotes: sets },
      );
    }

    for (const [paneId, { room, data }] of announcements) {
      if (isTwitchRoomId(paneId)) {
        set((state) => appendTwitchMessage(state, room, twitchNotice(paneId, channelEmoteNotice(data))));
      } else {
        get().addMessage(paneId, {
          id: crypto.randomUUID(),
          type: "stvEmoteSetUpdate",
          timestamp: new Date().toISOString(),
          data,
        });
      }
    }

    try {
      const chatroomId = chatroomIds[0];
      // Report once per emote-set event rather than counting a shared set once per room.
      const removedCount = change.removals.length;
      if (change.added.length || removedCount || change.renamed.length) {
        window.app?.telemetry?.recordSevenTVEmoteChanges?.(
          chatroomId, change.added.length, removedCount, change.renamed.length, 'channel',
        );
        updateSpan?.addEvent?.('emote_changes_detected', {
          'emotes.added': change.added.length,
          'emotes.removed': removedCount,
          'emotes.updated': change.renamed.length,
          'set.type': 'channel',
        });
      }
      const processingDuration = performance.now() - startTime;
      window.app?.telemetry?.recordSevenTVEmoteUpdate?.(
        chatroomId, pulled.length, pushed.length, updated.length, processingDuration,
      );
      updateSpan?.addEvent?.('emote_update_completed');
      updateSpan?.setAttribute?.('processing.duration_ms', processingDuration);
      endSpanOk(updateSpan);
    } catch (error) {
      console.warn('[Telemetry] Failed to record 7TV emote update:', error);
      endSpanError(updateSpan, error);
    }
  },

  handlePersonalEmoteSetUpdate: (body, updateSpan) => {
    const startTime = performance.now();

    if (!body) {
      updateSpan?.addEvent?.('empty_personal_body_received');
      endSpanOk(updateSpan);
      return;
    }

    const { pulled = [], pushed = [], updated = [] } = body;

    // The personal set ID identifies the user's 7TV account, so it is not exported.
    updateSpan?.addEvent?.('processing_personal_emote_update', {
      'emotes.pulled.count': pulled.length,
      'emotes.pushed.count': pushed.length,
      'emotes.updated.count': updated.length,
    });

    // handleEmoteSetUpdate only passes updates to one of the user's own sets.
    const personalEmoteSets = get().personalEmoteSets;
    const personalSetBeingUpdated = personalEmoteSets.find((set) => body.id === set.setInfo?.id);

    let personalEmotes = [...(personalSetBeingUpdated?.emotes || [])];

    // Track changes for telemetry
    let addedCount = 0;
    let removedCount = 0;
    let updatedCount = 0;

    // Process pulled (removed) emotes
    if (pulled.length > 0) {
      pulled.forEach((pulledItem) => {
        let emoteId = null;
        if (typeof pulledItem === "string") {
          emoteId = pulledItem;
        } else if (pulledItem?.old_value?.id) {
          emoteId = pulledItem.old_value.id;
        }

        if (emoteId) {
          const beforeLength = personalEmotes.length;
          personalEmotes = personalEmotes.filter((emote) => emote.id !== emoteId);
          if (personalEmotes.length < beforeLength) {
            removedCount++;
          }
        }
      });
    }

    // Process pushed (added) emotes
    if (pushed.length > 0) {
      pushed.forEach((pushedItem) => {
        const { value } = pushedItem;
        if (!value) return;

        const emoteName = value.name || value.data?.name;
        if (!emoteName) return;

        // Remove any existing emote with the same ID first
        personalEmotes = personalEmotes.filter((emote) => emote.id !== value.id);

        const transformedEmote = {
          id: value.id,
          actor_id: value.actor_id,
          flags: value.data?.flags || 0,
          name: emoteName,
          alias: value.data?.name !== value.name ? value?.data?.name : null,
          owner: value.data?.owner,
          file: value.data?.host.files?.[0] || value.data?.host.files?.[1],
          added_timestamp: value.timestamp || Date.now(),
          platform: "7tv",
          type: "personal",
        };

        personalEmotes.push(transformedEmote);
        addedCount++;
      });
    }

    // Process updated (renamed) emotes
    if (updated.length > 0) {
      updated.forEach((emote) => {
        const { old_value, value } = emote;
        if (!old_value?.id || !value?.id) return;

        const newName = value.name || value.data?.name;
        if (!newName) return;

        // Remove old emote and add updated one
        personalEmotes = personalEmotes.filter((e) => e.id !== old_value.id);

        const transformedEmote = {
          id: value.id,
          actor_id: value.actor_id,
          flags: value.data?.flags || 0,
          name: newName,
          alias: value.data?.name !== value.name ? value?.data?.name : null,
          owner: value.data?.owner,
          file: value.data?.host.files?.[0] || value.data?.host.files?.[1],
          added_timestamp: value.timestamp || Date.now(),
          platform: "7tv",
          type: "personal",
        };

        personalEmotes.push(transformedEmote);
        updatedCount++;
      });
    }

    // Sort personal emotes
    personalEmotes = personalEmotes.sort((a, b) => a.name.localeCompare(b.name));

    // Update personal emote sets globally
    const updatedPersonalSets = personalEmoteSets.map((set) => {
      if (body.id === set.setInfo?.id) {
        return {
          ...set,
          emotes: personalEmotes,
        };
      }
      return set;
    });

    set({ personalEmoteSets: [...updatedPersonalSets] });
    localStorage.setItem("stvPersonalEmoteSets", JSON.stringify([...updatedPersonalSets]));

    // Record telemetry for personal emote set update
    try {
      const processingDuration = performance.now() - startTime;

      // Record the processing as a single update operation
      window.app?.telemetry?.recordSevenTVEmoteUpdate?.(
        'personal_global', // Use a special ID for personal emotes
        pulled.length,
        pushed.length,
        updated.length,
        processingDuration
      );

      // Record specific change counts
      if (addedCount > 0 || removedCount > 0 || updatedCount > 0) {
        window.app?.telemetry?.recordSevenTVEmoteChanges?.(
          'personal_global',
          addedCount,
          removedCount,
          updatedCount,
          'personal'
        );
      }

      updateSpan?.addEvent?.('personal_emote_update_completed', {
        'processing.duration_ms': processingDuration,
        'emotes.added': addedCount,
        'emotes.removed': removedCount,
        'emotes.updated': updatedCount
      });
      endSpanOk(updateSpan);
    } catch (error) {
      console.warn('[Telemetry] Failed to record personal emote update:', error);
      endSpanError(updateSpan, error);
    }
  },

  handlePersonalEmoteSetEntitlement: (body, action) => {
    // Handle entitlement.create/delete for EMOTE_SET kind
    // These events notify us when ANY user gains/loses access to a personal emote set
    // This is important for rendering other users' personal emotes in chat

    const emoteSetId = body?.object?.ref_id;
    const userId = body?.object?.user?.id;
    const username = body?.object?.user?.connections?.find((c) => c.platform === "KICK")?.username;

    if (!emoteSetId) {
      console.warn('[7TV Entitlement] Missing emote set ID in entitlement event', body);
      return;
    }

    const currentUserStvId = localStorage.getItem('stvId');
    const isCurrentUser = userId === currentUserStvId;

    console.log(`[7TV Entitlement] ${action} for ${isCurrentUser ? 'current user' : username || userId}, emote set: ${emoteSetId}`);

    // TODO: Implement full handler (see GitHub issue #48)
    // For current user's personal emote sets:
    //   - 'create': fetch emote set and add to personalEmoteSets state
    //   - 'delete': remove from personalEmoteSets state
    // For other users' personal emote sets:
    //   - Need separate tracking system (userEmoteSets map?) to render their emotes in chat
  },

  refresh7TVEmotes: async (chatroom, stillCurrent) => {
    if (chatroom.last7TVSetUpdated > dayjs().subtract(30, "second").toISOString()) return { ok: false, reason: "recent" };
    const { emotes: channel7TVEmotes, failed } = await window.app.stv.getChannelEmotesResult(chatroom.streamerData.user_id, "kick");
    if (failed || !Array.isArray(channel7TVEmotes)) return { ok: false, reason: "failed" };
    if (!stillCurrent()) return { ok: false, reason: "stale" };

    const { id } = chatroom;
    const updated = { channel7TVEmotes, last7TVSetUpdated: dayjs().toISOString() };
    updateSavedRoomEmotes(
      (savedId) => savedId === id,
      updated,
    );
    set((state) => ({ chatrooms: state.chatrooms.map((room) => room.id === id ? { ...room, ...updated } : room) }));
    return { ok: true };
  },

  refreshKickEmotes: async (chatroom, stillCurrent) => {
    if (chatroom.lastKickEmoteRefresh > dayjs().subtract(30, "second").toISOString()) return { ok: false, reason: "recent" };
    const emotes = await window.app.kick.getEmotes(chatroom.slug);
    if (!Array.isArray(emotes)) return { ok: false, reason: "failed" };
    if (!stillCurrent()) return { ok: false, reason: "stale" };

    const { id } = chatroom;
    const lastKickEmoteRefresh = dayjs().toISOString();
    updateSavedRoomEmotes(
      (savedId) => savedId === id,
      { emotes, lastKickEmoteRefresh },
    );
    set((state) => ({
      chatrooms: state.chatrooms.map((room) => room.id === id ? { ...room, emotes, lastKickEmoteRefresh } : room),
    }));
    return { ok: true };
  },

  // One editable notice per provider and room, even if a pane refreshes both platforms.
  refreshRoomEmotes: async (roomId) => {
    const state = get();
    const room = state.chatrooms.find(({ id }) => id === roomId);
    const twitch = isTwitchRoomId(roomId);
    if (!room || (twitch && !state.twitchStatus?.account)) return;
    const pending = pendingEmoteRefreshes.get(roomId);
    // Twitch sign-out clears its rows; a new account should not be blocked by the old account's request.
    if (pending && (!twitch || state.messages[roomId]?.some(({ id }) => id === pending))) return;

    const platform = twitch ? "Twitch" : "Kick";
    const content = `Refreshing ${platform} emotes`;
    const notice = twitch ? twitchNotice(roomId, content) : {
      id: crypto.randomUUID(), type: "system", content, timestamp: new Date().toISOString(),
    };
    notice.emoteRefreshPending = true;
    pendingEmoteRefreshes.set(roomId, notice.id);
    if (twitch) set((current) => appendTwitchMessage(current, room, notice));
    else state.addMessage(roomId, notice);

    const stillCurrent = () => pendingEmoteRefreshes.get(roomId) === notice.id;
    const [native, stv] = await Promise.allSettled(twitch
      ? [state.refreshTwitchEmotes(roomId, "native"), state.refreshTwitchEmotes(roomId, "7tv")]
      : [state.refreshKickEmotes(room, stillCurrent), state.refresh7TVEmotes(room, stillCurrent)]);
    if (!stillCurrent()) return;
    pendingEmoteRefreshes.delete(roomId);
    const failed = (result) => result.status === "rejected" || (!result.value.ok && result.value.reason !== "recent");
    const nativeFailed = failed(native);
    const stvFailed = failed(stv);
    let summary;
    if (nativeFailed && stvFailed) summary = `Couldn’t refresh ${platform} emotes.`;
    else if (nativeFailed) summary = `Couldn’t refresh ${platform} native emotes.`;
    else if (stvFailed) summary = `Couldn’t refresh ${platform} 7TV emotes.`;
    else if (native.value.ok || stv.value.ok) summary = `${platform} emotes refreshed.`;
    else summary = `${platform} emotes were refreshed recently.`;

    set((current) => {
      const rows = current.messages[roomId];
      const index = rows?.findIndex(({ id }) => id === notice.id) ?? -1;
      if (index === -1) return current;
      const next = rows.slice();
      next[index] = { ...rows[index], content: summary, emoteRefreshPending: false };
      return { messages: { ...current.messages, [roomId]: next } };
    });
  },

  renameChatroom: (chatroomId, newDisplayName) => {
    if (isTwitchRoomId(chatroomId)) {
      const room = get().chatrooms.find(({ id }) => id === chatroomId);
      if (!room || room.displayName === newDisplayName) return;
      // Persist through the room subscription, just like Twitch metadata hydration.
      set((state) => ({
        chatrooms: state.chatrooms.map((item) => item === room
          ? { ...item, displayName: newDisplayName, customDisplayName: true }
          : item),
      }));
      return;
    }

    // Update localStorage
    updateSavedChatrooms(
      (savedId) => savedId === chatroomId,
      (room) => ({ ...room, displayName: newDisplayName }),
    );

    set((state) => ({
      chatrooms: state.chatrooms.map((room) => {
        if (room.id === chatroomId) {
          return { ...room, displayName: newDisplayName };
        }
        return room;
      }),
    }));
  },

  // Add function to get highlighted messages for a chatroom
  getHighlightedMessages: (chatroomId) => {
    return get().highlightedMessages[chatroomId] || [];
  },

  // Add function to clear highlighted messages for a chatroom
  clearHighlightedMessages: (chatroomId) => {
    set((state) => ({
      highlightedMessages: {
        ...state.highlightedMessages,
        [chatroomId]: [],
      },
    }));
  },

  // Add a mention to the mentions
  addMention: (chatroomId, message, type) => {
    const mention = {
      id: crypto.randomUUID(),
      messageId: message.id,
      chatroomId,
      message: {
        id: message.id,
        content: message.content,
        sender: message.sender,
        created_at: message.created_at || message.timestamp,
        metadata: message.metadata,
      },
      chatroomInfo: (() => {
        const chatroom = get().chatrooms.find((room) => room.id === chatroomId);
        return {
          slug: chatroom?.slug,
          displayName: chatroom?.displayName || chatroom?.username,
          streamerUsername: chatroom?.streamerData?.user?.username,
        };
      })(),
      type, // reply highlight or regular message highlight
      timestamp: new Date().toISOString(),
      isRead: false,
    };

    set((state) => ({
      mentions: {
        ...state.mentions,
        [chatroomId]: [...(state.mentions[chatroomId] || []), mention],
      },
    }));

    console.log(`[Mentions]: Added ${type} mention for chatroom ${chatroomId}:`, mention);
  },

  // Get all mentions across all chatrooms
  getAllMentions: () => {
    return collectAllMentions(get().mentions);
  },

  // Get mentions for a specific chatroom
  getChatroomMentions: (chatroomId) => {
    return get().mentions[chatroomId] || [];
  },

  // Get unread mention count
  getUnreadMentionCount: () => {
    const allMentions = get().getAllMentions();
    return allMentions.filter((mention) => !mention.isRead).length;
  },

  // Get unread mention count for specific chatroom
  getChatroomUnreadMentionCount: (chatroomId) => {
    const mentions = get().getChatroomMentions(chatroomId);
    return mentions.filter((mention) => !mention.isRead).length;
  },

  // Mark mention as read
  markMentionAsRead: (mentionId) => {
    set((state) => {
      const newMentions = { ...state.mentions };

      Object.keys(newMentions).forEach((chatroomId) => {
        newMentions[chatroomId] = newMentions[chatroomId].map((mention) =>
          mention.id === mentionId ? { ...mention, isRead: true } : mention,
        );
      });

      return { mentions: newMentions };
    });
  },

  // Mark all mentions as read
  markAllMentionsAsRead: () => {
    set((state) => {
      const newMentions = { ...state.mentions };

      Object.keys(newMentions).forEach((chatroomId) => {
        newMentions[chatroomId] = newMentions[chatroomId].map((mention) => ({ ...mention, isRead: true }));
      });

      return { mentions: newMentions };
    });
  },

  // Mark all mentions in a chatroom as read
  markChatroomMentionsAsRead: (chatroomId) => {
    set((state) => ({
      mentions: {
        ...state.mentions,
        [chatroomId]: (state.mentions[chatroomId] || []).map((mention) => ({ ...mention, isRead: true })),
      },
    }));
  },

  // Clear all mentions
  clearAllMentions: () => {
    set({ mentions: {} });
  },

  // Clear mentions for a specific chatroom
  clearChatroomMentions: (chatroomId) => {
    set((state) => {
      const { [chatroomId]: _, ...remainingMentions } = state.mentions;
      return { mentions: remainingMentions };
    });
  },

  // Delete a specific mention
  deleteMention: (mentionId) => {
    set((state) => {
      const newMentions = { ...state.mentions };

      Object.keys(newMentions).forEach((chatroomId) => {
        newMentions[chatroomId] = newMentions[chatroomId].filter((mention) => mention.id !== mentionId);
      });

      return { mentions: newMentions };
    });
  },

  // Mark all messages in a chatroom as read
  markChatroomMessagesAsRead: (chatroomId) => {
    set((state) => {
      // Keep already-read rows by reference: list/filter/marker caches key on row identity.
      const markRead = (rows) => rows.some((row) => !row.isRead)
        ? rows.map((row) => (row.isRead ? row : { ...row, isRead: true }))
        : rows;
      const messages = { ...state.messages };
      let changed = false;
      if (state.messages[chatroomId]) {
        const next = markRead(state.messages[chatroomId]);
        if (next !== state.messages[chatroomId]) { messages[chatroomId] = next; changed = true; }
      }
      // A combined pair shows its Twitch rows in the Kick anchor's pane, so reading one reads both.
      for (const pair of state.pairs || []) {
        if (pair.combined && String(pair.kickId) === String(chatroomId) && state.messages[pair.twitchId]) {
          const next = markRead(state.messages[pair.twitchId]);
          if (next !== state.messages[pair.twitchId]) { messages[pair.twitchId] = next; changed = true; }
        }
      }
      return changed ? { messages } : state;
    });
  },

  // Get unread message count for a chatroom
  getUnreadMessageCount: (chatroomId) => {
    const messages = get().messages[chatroomId] || [];
    return messages.filter((message) => !message.isRead && message.type !== "system").length;
  },

  // Set the current active chatroom
  setCurrentChatroom: (chatroomId) => {
    set({ currentChatroomId: chatroomId });
  },

  // Draft message management
  saveDraftMessage: (chatroomId, content) => {
    set((state) => {
      const newDraftMessages = new Map(state.draftMessages);
      if (content.trim()) {
        newDraftMessages.set(chatroomId, content);
      } else {
        newDraftMessages.delete(chatroomId);
      }
      return { draftMessages: newDraftMessages };
    });
  },

  getDraftMessage: (chatroomId) => {
    return get().draftMessages.get(chatroomId) || '';
  },

  clearDraftMessage: (chatroomId) => {
    set((state) => {
      const newDraftMessages = new Map(state.draftMessages);
      newDraftMessages.delete(chatroomId);
      return { draftMessages: newDraftMessages };
    });
  },

  // Support Event Handlers

  handleSubscriptionEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.subscriptions === false) {
      return;
    }

    addKickSubscription(get, set, chatroomId, {
      id: parsedEvent.id,
      type: "subscription",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent.username },
      metadata: parsedEvent,
    }, effects);
  },

  handleChannelSubscriptionEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.subscriptions === false) {
      return;
    }

    const { user_ids: userIds, username } = parsedEvent;
    // The payload names one subscriber but does not map that name to entries in a multi-ID list.
    const userId = userIds?.length === 1 ? userIds[0] : undefined;
    addKickSubscription(get, set, chatroomId, {
      id: parsedEvent.id,
      type: "subscription",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username, ...(Number.isSafeInteger(userId) && userId > 0 && { id: userId }) },
      metadata: parsedEvent,
    }, effects);
  },

  handleRewardRedeemedEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if reward events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.rewards === false) {
      return;
    }

    const supportMessage = {
      id: parsedEvent?.id || crypto.randomUUID(),
      type: "reward",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.username, id: parsedEvent?.user_id },
      metadata: {
        ...parsedEvent,
        username: parsedEvent?.username,
        reward_title: parsedEvent?.reward_title,
        user_input: parsedEvent?.user_input,
        reward_background_color: parsedEvent?.reward_background_color,
      },
    };

    const dKey = [
      chatroomId, 'explicit', 'reward',
      parsedEvent?.username || '', parsedEvent?.reward_title || '', supportMessage?.id || ''
    ].join('|');
    
    if (!addSupportDedup(dKey)) return;

    get().addMessage(chatroomId, supportMessage);
    recordKickEventSender(get, chatroomId, supportMessage);
  },

  handleKicksGiftEvent: async (chatroomId, parsedEvent, effects) => {
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.kickGifts === false) {
      return;
    }

    const supportMessage = {
      id: crypto.randomUUID(),
      type: "kick_gift",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: parsedEvent?.sender || {},
      metadata: {
        ...parsedEvent,
        gift: parsedEvent?.gift,
        message: parsedEvent?.message,
        gift_image_url: parsedEvent?.gift?.gift_id
          ? `https://files.kick.com/kicks/gifts/${parsedEvent.gift.gift_id.replace(/_/g, '-')}.webp`
          : null,
      },
    };

    get().addMessage(chatroomId, supportMessage);
    recordKickEventSender(get, chatroomId, supportMessage);
  },

  handleGiftedSubscriptionsEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.subscriptions === false) {
      return;
    }

    const supportMessage = {
      id: parsedEvent?.id || crypto.randomUUID(),
      type: "subscription",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.gifter_username },
      metadata: {
        ...parsedEvent,
        username: parsedEvent?.gifter_username,
        gifted_usernames: parsedEvent?.gifted_usernames,
        gifter_total: parsedEvent?.gifter_total,
        type: 'gift'
      },
    };

    const dKey = [
      chatroomId, 'explicit', 'gift_subscription',
      parsedEvent?.gifter_username || '', 
      parsedEvent?.gifted_usernames?.length || '', 
      supportMessage?.id || ''
    ].join('|');
    
    if (!addSupportDedup(dKey)) return;

    get().addMessage(chatroomId, supportMessage);
    recordKickEventSender(get, chatroomId, supportMessage);
  },

  handleLuckyUsersGiftSubscriptionEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.subscriptions === false) {
      return;
    }

    const supportMessage = {
      id: parsedEvent?.id || crypto.randomUUID(),
      type: "subscription",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.gifter_username },
      metadata: {
        ...parsedEvent,
        username: parsedEvent?.gifter_username,
        usernames: parsedEvent?.usernames,
        type: 'gift_received'
      },
    };

    const dKey = [
      chatroomId, 'explicit', 'gift_received',
      parsedEvent?.gifter_username || '', 
      parsedEvent?.usernames?.length || '', 
      supportMessage?.id || ''
    ].join('|');
    
    if (!addSupportDedup(dKey)) return;

    get().addMessage(chatroomId, supportMessage);
    recordKickEventSender(get, chatroomId, supportMessage);
  },

  // Host/Raid Event Handlers

  handleStreamHostedEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if host events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.hosts === false) {
      return;
    }

    const hostMessage = {
      id: parsedEvent?.message?.id || crypto.randomUUID(),
      type: "host",
      chatroom_id: chatroomId,
      timestamp: parsedEvent?.message?.createdAt || new Date().toISOString(),
      sender: parsedEvent?.user,
      metadata: {
        numberOfViewers: parsedEvent?.message?.numberOfViewers,
        optionalMessage: parsedEvent?.message?.optionalMessage,
        type: 'hosted'
      },
    };

    get().addMessage(chatroomId, hostMessage);
    recordKickEventSender(get, chatroomId, hostMessage);
  },

  handleStreamHostEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if host events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.hosts === false) {
      return;
    }

    const hostMessage = {
      id: crypto.randomUUID(),
      type: "host",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.host_username },
      metadata: {
        numberOfViewers: parsedEvent?.number_viewers,
        optionalMessage: parsedEvent?.optional_message,
        type: 'hosting'
      },
    };

    get().addMessage(chatroomId, hostMessage);
    recordKickEventSender(get, chatroomId, hostMessage);
  },

  handleChatMoveToSupportedChannelEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if raid events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.raids === false) {
      return;
    }

    // Kick delivers this on the raiding channel's own `channel.<id>` feed: `channel` is the raider (this room's
    // channel) and `hosted` / `slug` is the channel being raided. `hosted.viewers_count` is the raid size.
    const raider = parsedEvent?.channel;
    const raidMessage = {
      id: crypto.randomUUID(),
      type: "raid",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { id: raider?.user_id, username: raider?.slug },
      metadata: {
        ...parsedEvent,
        type: 'raid',
      },
    };

    get().addMessage(chatroomId, raidMessage);
    recordKickEventSender(get, chatroomId, raidMessage);
  },

  handleGoalProgressUpdateEvent: async (chatroomId, parsedEvent, effects) => {
    // Check if goal progress events are enabled
    const settings = await window.app.store.get("chatrooms");
    if ((effects && !effects.active) || settings?.eventVisibility?.goalProgress === false) {
      return;
    }

    const goalMessage = {
      id: crypto.randomUUID(),
      type: "goal_progress",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: "System" },
      metadata: {
        ...parsedEvent,
        type: 'followers',
        goal_type: 'followers'
      },
    };

    get().addMessage(chatroomId, goalMessage);
      window.app?.logs?.add?.({
      chatroomId: chatroomId,
      userId: 'system',
      message: goalMessage,
    });
  },

  setChatroomChannel7TVEmotes: (chatroomId, channel7TVEmotes = []) => {
    if (!chatroomId || isTwitchRoomId(chatroomId) || !Array.isArray(channel7TVEmotes)) {
      return;
    }

    try {
      const seenNames = new Set();
      const sanitizedSets = channel7TVEmotes.map((set) => {
        if (!Array.isArray(set?.emotes)) return { ...set, emotes: [] };
        const { emotes } = set;
        let filtered = null;
        for (let index = 0; index < emotes.length; index++) {
          const emote = emotes[index];
          const name = emote?.name?.toLowerCase?.();
          if (name && seenNames.has(name)) {
            if (!filtered) filtered = emotes.slice(0, index);
            continue;
          }
          if (name) seenNames.add(name);
          if (filtered) filtered.push(emote);
        }
        // Keep the original set and emote references so rooms can share immutable global sets.
        return filtered ? { ...set, emotes: filtered } : set;
      });

      const timestamp = dayjs().toISOString();

      set((state) => ({
        chatrooms: state.chatrooms.map((room) =>
          room.id === chatroomId ? { ...room, channel7TVEmotes: sanitizedSets, last7TVSetUpdated: timestamp } : room,
        ),
      }));

      updateSavedRoomEmotes(
        (savedId) => savedId === chatroomId,
        { channel7TVEmotes: sanitizedSets, last7TVSetUpdated: timestamp },
      );
    } catch (error) {
      console.error("[ChatProvider] Failed to set channel 7TV emotes:", error);
    }
  },
}));

const reactStore = {
  getState: rawChatStore.getState,
  getInitialState: rawChatStore.getInitialState,
  subscribe(listener) {
    reactListeners.add(listener);
    return () => reactListeners.delete(listener);
  },
};
const useChatStore = (selector) => useStore(reactStore, selector);
Object.assign(useChatStore, rawChatStore);
rawChatStore.subscribe(() => {
  if (reactDeferred) reactDirty = true;
  else notifyReact();
});

useChatStore.subscribe((state, previous) => {
  if (state.chatrooms !== previous.chatrooms) {
    for (const room of previous.chatrooms) {
      if (!isKickRoom(room)) continue;
      const key = String(room.id);
      if (hasKickRoom(state.chatrooms, key)) continue;
      kickBurst.cancel(key);
      invalidateKickEffects(key);
    }
  }
  if (state.twitchStvEmotes !== previous.twitchStvEmotes || state.chatrooms !== previous.chatrooms) {
    const desired = twitchStvRooms(state);
    if (connectionManager) {
      connectionManager.syncTwitchStvRooms(desired);
    } else if (desired.size) {
      void state.initializeConnections();
    }
  }
  if (state.splitPaneChatrooms !== previous.splitPaneChatrooms) {
    localStorage.setItem(SPLIT_PANES_STORAGE_KEY, JSON.stringify(state.splitPaneChatrooms));
  }
  // Rooms added through addRooms (or Twitch metadata resolved after launch) persist here.
  if (state.chatrooms !== previous.chatrooms && chatroomsChanged(state.chatrooms, previous.chatrooms)) {
    saveChatrooms(state.chatrooms);
  }
  if (
    state.pairs !== previous.pairs ||
    state.currentChatroomId !== previous.currentChatroomId ||
    state.splitPaneChatrooms !== previous.splitPaneChatrooms
  ) {
    markVisiblePairsRead(useChatStore);
  }
});

const isChatWindow = window.location.pathname === "/" || window.location.pathname.endsWith("index.html");
export const roomRates = isChatWindow ? createRoomRates(useChatStore) : null;

if (isChatWindow) {
  // Preload replays the validated snapshot on subscription, then publishes profile changes.
  const stopPersonalEmoteSets = window.app?.auth?.onPersonalEmoteSets?.((sets) => {
    if (sets.length || useChatStore.getState().personalEmoteSets.length) {
      useChatStore.setState(sets.length
        ? { personalEmoteSets: sets }
        : { personalEmoteSets: sets, recentPersonalUpdates: new Set() });
    }
  });

  // Start the single settings read and update subscription before chat connects so no alert waits on it.
  getNotificationMirror();
  const stopKickReplyRelay = startKickReplyRelay(useChatStore, window.app?.replyThreadDialog);
  if (stopKickReplyRelay) window.addEventListener("beforeunload", stopKickReplyRelay, { once: true });

  // Initialize connections when the store is created
  useChatStore.getState().initializeConnections();
  const stopTwitch = startTwitch(useChatStore);
  const stopTwitchModeration = startTwitchModeration(useChatStore);

  const pageLifecycle = startPageLifecycleTelemetry({ hot: import.meta.hot });

  // Renderer telemetry follows the main-owned consent setting (top-level `telemetry.enabled`)
  const rendererTelemetry = createRendererTelemetryReporter();
  (async () => {
    try {
      const telemetry = await window.app?.store?.get?.('telemetry');
      rendererTelemetry.sync(telemetry?.enabled === true);
      pageLifecycle.sync(telemetry?.enabled === true);
      window.app?.store?.onUpdate?.((data) => {
        if (data && Object.prototype.hasOwnProperty.call(data, 'telemetry')) {
          rendererTelemetry.sync(data.telemetry?.enabled === true);
          pageLifecycle.sync(data.telemetry?.enabled === true);
        }
      });
    } catch {}
  })();

  // Presence only runs in the main chat window, so child windows never
  // duplicate reports. Identity is validated in preload; a delayed profile
  // fetch resumes reporting when it lands.
  kickPresence = createKickPresenceScheduler({
    requestPresence: sendUserPresence,
    getIdentity: () => window.app?.auth?.getPresenceIdentity?.() ?? null,
    isOnScreen: (roomId, kickAccountId) => isMessageOnScreen(useChatStore.getState().messages[roomId], kickAccountId),
  });
  const syncPresenceRooms = (state) => kickPresence.sync(
    (state?.chatrooms ?? []).filter(isKickRoom).map((room) => ({
      channelUserId: room.streamerData?.user_id,
      roomId: room.id,
    })),
  );
  useChatStore.subscribe((state, previous) => {
    if (state.chatrooms !== previous.chatrooms) syncPresenceRooms(state);
  });
  window.app?.auth?.onPresenceIdentity?.((identity) => kickPresence.setIdentity(identity));
  kickPresence.setIdentity(window.app?.auth?.getPresenceIdentity?.() ?? null);
  syncPresenceRooms(useChatStore.getState());

  let donationBadgesInterval = null;

  // Initialize donation badge fetch every 30 minutes
  const initializeDonationBadges = () => {
    if (donationBadgesInterval) {
      clearInterval(donationBadgesInterval);
    }

    donationBadgesInterval = setInterval(useChatStore.getState().fetchDonators, 15 * 60 * 1000);
  };

  initializeDonationBadges();

  // Cleanup when window is about to unload
  window.addEventListener("beforeunload", () => {
    stopPersonalEmoteSets?.();
    resetKickDelivery();
    kickHistoryRecovery.reset();
    cancelConfirmationTimeouts(useChatStore.getState().messages);
    roomRates.stop();
    stopTwitch();
    stopTwitchModeration();
    pageLifecycle.stop();

    kickPresence?.stop();

    if (donationBadgesInterval) {
      clearInterval(donationBadgesInterval);
    }
  });
}

// Expose debug functions globally in development
if (process.env.NODE_ENV === 'development') {
  window.debugKickTalk = {
    getChatrooms: () => {
      return useChatStore.getState().chatrooms.map(room => ({
        id: room.id,
        username: room.username,
        isLive: room.isStreamerLive
      }));
    },
    getConnectionStatus: () => {
      return useChatStore.getState().getConnectionStatus();
    },
    get7TVStatus: () => {
      return useChatStore.getState().get7TVStatus();
    },
    getConnectionManager: () => useChatStore.getState().getConnectionManagerInstance(),
  };
}

// Cleanup component to handle unmounting
export const ChatProviderCleanup = () => {
  useEffect(() => {
    return () => cancelConfirmationTimeouts(useChatStore.getState().messages);
  }, []);

  return null;
};


export default useChatStore;

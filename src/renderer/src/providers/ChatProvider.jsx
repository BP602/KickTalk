import { useEffect } from "react";
import { create } from "zustand";
import { chatroomErrorHandler, getChatSendFailure } from "../utils/chatErrors";
import { announceWentLive, isPartnerLive, playNotificationAudio } from "../utils/liveNotifications";
import { withRefreshedProfilePic } from "../utils/chatroomProfile";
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

// Simple deterministic hash function for creating dedupe keys from payloads
const hashCode = (str) => {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash).toString(36); // base36 for shorter string
};
import queueChannelFetch from "@utils/fetchQueue";
import ConnectionManager from "@utils/services/connectionManager";
import useCosmeticsStore from "./CosmeticsProvider";
import { sendUserPresence } from "@utils/services/seventv/stvAPI";
import { getKickTalkDonators } from "@utils/services/kick/kickAPI";
import { DEFAULT_CHAT_HISTORY_LENGTH } from "@utils/constants";
import { createMentionRegex } from "@utils/regex";
import { clearChatroomEmoteCache } from "../utils/MessageParser";
import dayjs from "dayjs";
import { recordChatModeFeatureUsage } from "../telemetry/chatModeTelemetry";
import { createRoomViews, nextArrival, roomLimitError, roomWithKey, saveRoomPairs } from "./roomViews.js";
import { createTwitchSlice, startTwitch } from "./twitchSlice.js";
import { createRoomRates } from "../utils/chatRates.js";
import { isTwitchRoomId } from "../utils/splitPaneLayout.js";

// Only Kick rooms ever reach the Kick manager, realtime stages, 7TV and presence updates.
const isKickRoom = (room) => room != null && room.platform !== "twitch" && !isTwitchRoomId(room.id);

// A room is on screen when it is the main room or a split pane, or when it is the Twitch half of a
// combined pair whose Kick anchor is on screen.
const isRoomOnScreen = (state, roomId) => {
  const shown = (id) =>
    id != null &&
    (String(id) === String(state.currentChatroomId) ||
      (state.splitPaneChatrooms || []).some((splitId) => String(splitId) === String(id)));
  if (shown(roomId)) return true;
  return (state.pairs || []).some(
    (pair) => pair.combined && String(pair.twitchId) === String(roomId) && shown(pair.kickId),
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

// Persisted room list: runtime-only fields stay out, Twitch live status is refetched on launch.
const persistableRoom = (room) => {
  const { pinDetails, pollDetails, predictionDetails, chatters, ...rest } = room;
  if (room.platform !== "twitch") return rest;
  const { live, viewers, ...twitchRest } = rest;
  return twitchRest;
};

const saveChatrooms = (rooms) => {
  localStorage.setItem("chatrooms", JSON.stringify(rooms.map(persistableRoom)));
  localStorage.setItem("chatrooms_version", STORAGE_VERSION.toString());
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

const applyRealtimeMessage = (get, chatroomId, message, pending) => {
  const { addMessage, messages } = get();
  addMessage(chatroomId, message);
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

const cancelConfirmationTimeout = (message) => {
  const lifecycle = message?.[SEND_LIFECYCLE];
  if (lifecycle) {
    clearTimeout(lifecycle.timeoutId);
    lifecycle.timeoutId = undefined;
  }
};

const cancelConfirmationTimeouts = (roomMessages) => {
  for (const messages of Object.values(roomMessages)) messages.forEach(cancelConfirmationTimeout);
};

const confirmSend = (message) => {
  const lifecycle = message?.[SEND_LIFECYCLE];
  if (!lifecycle || lifecycle.confirmed) return;
  lifecycle.confirmed = true;
  cancelConfirmationTimeout(message);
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

// Applies a live push event and announces it only if it flipped the room from offline to live.
// Initial chatroom fetches call handleStreamStatus directly and never announce.
const applyLiveEvent = (get, chatroomId, event) => {
  const state = get();
  const previousRoom = state.chatrooms.find((room) => String(room.id) === String(chatroomId));
  const partnerLive = isPartnerLive(state, chatroomId);
  get().handleStreamStatus(chatroomId, event, true);
  announceWentLive({
    previousRoom,
    livestream: event?.livestream,
    announced: announcedLivestreams,
    partnerLive,
  }).catch((error) => console.error("[LiveNotification]: Failed to announce live stream:", error));
};

const markSendFailed = (get, chatroomId, tempId, failure) => {
  const row = get().messages[chatroomId]?.find(message => message.tempId === tempId);
  if (!row?.isOptimistic || row.state === MESSAGE_STATES.CONFIRMED) return false;
  get().updateMessageState(chatroomId, tempId, MESSAGE_STATES.FAILED, failure);
  return true;
};

// Fixed categories only: which window's store owns confirmation, and the room's realtime state there.
const REALTIME_ROOM_STATES = new Set(['connecting', 'connected', 'reconnecting', 'failed', 'disconnected']);
const composerWindow = () => {
  const page = typeof window === 'undefined' ? '' : (window.location?.pathname || '').split('/').pop();
  if (page === '' || page === 'index.html') return 'main';
  return page === 'replyThread.html' ? 'reply_thread' : 'other';
};

const recordConfirmationTimeout = (get, chatroomId, tempId, lifecycle) => {
  lifecycle.timeoutId = undefined;
  const row = get().messages[chatroomId]?.find(message => message.tempId === tempId);
  if (!row?.isOptimistic || row.state !== MESSAGE_STATES.OPTIMISTIC) return;
  const failure = getChatSendFailure({ code: 'SEND_TIMEOUT' });
  if (!markSendFailed(get, chatroomId, tempId, failure)) return;
  recordSendOutcome(lifecycle, 'unconfirmed', failure.code);
  const page = composerWindow();
  const apiOutcome = lifecycle.outcomes.has('api_accepted') ? 'accepted' : 'pending';
  if (page === 'reply_thread' && lifecycle.operation === 'reply') {
    // The detached entry point has no renderer tracer. Only the main-owned timeout span is emitted.
    try { window.app?.telemetry?.recordDetachedReplyTimeout?.({ chatroomId, apiOutcome })?.catch?.(() => {}); } catch {}
    return;
  }
  // The request operation may already be ended; its context still parents this timeout.
  const roomState = get().kickConnectionStates?.[String(chatroomId)]?.state;
  const msSinceApply = chatPipeline.msSinceApply(chatroomId);
  const span = startSpan(`chat.${lifecycle.operation}.confirmation_timeout`, {
    'chat.id': chatroomId,
    'message.temp_id': tempId,
    'message.operation_id': lifecycle.operationId,
    'message.delivery': 'unconfirmed',
    'app.window.page': page,
    'send.api_outcome': apiOutcome,
    'realtime.room_state': REALTIME_ROOM_STATES.has(roomState) ? roomState : 'none',
    ...(msSinceApply === null ? {} : { 'chat_pipeline.ms_since_apply': msSinceApply }),
  }, lifecycle.opSpan);
  endSendSpanError(span, failure);
};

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


// Deduplicate support-like events that may arrive via different paths
// (e.g., explicit Subscription events and ChatMessageEvent with type "celebration").
const __supportEventDedup = new Set();
const SUPPORT_DEDUPE_TTL_MS = 15 * 1000;
const addSupportDedup = (key) => {
  try {
    if (__supportEventDedup.has(key)) return false;
    __supportEventDedup.add(key);
    setTimeout(() => __supportEventDedup.delete(key), SUPPORT_DEDUPE_TTL_MS);
    return true;
  } catch {
    return true;
  }
};

// Deduper for cosmetic events lives outside state so spam doesn't trigger React renders
const cosmeticEventDeduper = new Map();

// Create unified subscription deduplication key for cross-event-type deduplication
// Normalize by username (preferred) so channel + celebration + subscription payloads align.
// We intentionally omit time buckets; SUPPORT_DEDUPE_TTL_MS bounds how long we keep entries.
const createSubscriptionDedupKey = (chatroomId, username, userId, _months, _timestamp) => {
  const normalizedUser = (() => {
    const base = username ?? userId;
    if (!base && userId != null) return `id:${userId}`;
    return (base ?? 'unknown').toString().trim().toLowerCase();
  })();

  return `subscription|${chatroomId}|${normalizedUser}`;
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

// Migration constants
const STORAGE_VERSION = 3;
// v2 repaired corrupted Kick data; v3 adds platform and namespaced keys to every room.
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

let stvPresenceUpdates = new Map();
let storeStvId = null;
const PRESENCE_UPDATE_INTERVAL = 30 * 1000;

// Global connection manager instance
let connectionManager = null;
let initializationInProgress = false;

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

// Load initial state from local storage
const getInitialState = () => {
  let savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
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
  
  const savedPersonalEmoteSets = JSON.parse(localStorage.getItem("stvPersonalEmoteSets")) || [];
  const chatrooms = savedChatrooms.map((room) => roomWithKey(persistableRoom(room)));
  if (currentVersion < STORAGE_VERSION) {
    saveChatrooms(chatrooms);
    console.log(`[Migration] Rooms migrated to version ${STORAGE_VERSION}`);
  }

  return {
    chatrooms,
    messages: {},
    kickConnectionStates: {},
    chatters: {},
    donators: [],
    personalEmoteSets: savedPersonalEmoteSets,
    recentPersonalUpdates: new Set(), // Track recent personal emote set updates to prevent duplicates
    recentChannelUpdates: new Set(), // Track recent channel emote set updates to prevent duplicates
    isChatroomPaused: {}, // Store for all Chatroom Pauses
    mentions: {}, // Store for all Mentions
    currentChatroomId: null, // Track the currently active chatroom
    currentUser: null, // Cache current user info for optimistic messages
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

const initialState = getInitialState();
const useChatStore = create((set, get) => ({
  ...initialState,
  ...createRoomViews(set, get, initialState.chatrooms),
  ...createTwitchSlice(set, get),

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



  // Handles Sending Presence Updates to 7TV for a chatroom
  sendPresenceUpdate: (stvId, userId) => {
    if (!stvId) {
      console.log("[7tv Presence]: No STV ID provided, skipping presence update");
      return null;
    }

    const authTokens = window.app.auth.getToken();
    if (!authTokens?.token || !authTokens?.session) {
      console.log("[7tv Presence]: No auth tokens available, skipping presence update");
      return null;
    }

    const currentTime = Date.now();

    if (stvPresenceUpdates.has(userId)) {
      const lastUpdateTime = stvPresenceUpdates.get(userId);
      if (currentTime - lastUpdateTime < PRESENCE_UPDATE_INTERVAL) {
        return null;
      }
    }

    stvPresenceUpdates.set(userId, currentTime);
    sendUserPresence(stvId, userId);
    return currentTime;
  },

  // Cache current user info for optimistic messages
  cacheCurrentUser: async () => {
    try {
      const currentUser = await window.app.kick.getSelfInfo();
      set((state) => ({ ...state, currentUser }));
      return currentUser;
    } catch (error) {
      console.error("[Chat Store]: Failed to cache user info:", error);
      return null;
    }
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

      // Set timeout to mark message as failed if not confirmed within 30 seconds
      lifecycle.timeoutId = setTimeout(() => {
        recordConfirmationTimeout(get, chatroomId, optimisticMessage.tempId, lifecycle);
      }, 30000);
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
      cancelConfirmationTimeout(optimisticMessage);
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
    
    let optimisticReply;
    try {
      const message = content.trim();
      console.info("Sending reply to chatroom:", chatroomId);

      // Use cached user info for instant optimistic reply, fallback to API call
      let currentUser = get().currentUser;
      if (!currentUser) {
        currentUser = await get().cacheCurrentUser();
      }
      if (!currentUser) throw { code: 'Unauthorized', showLoginMessage: true };

      // Create and immediately add optimistic reply (should be instant now!)
      optimisticReply = createOptimisticReply(chatroomId, message, currentUser, metadata);
      correlateOptimisticSend(optimisticReply, lifecycle);

      // Set timeout to mark reply as failed if not confirmed within 30 seconds
      lifecycle.timeoutId = setTimeout(() => {
        recordConfirmationTimeout(get, chatroomId, optimisticReply.tempId, lifecycle);
      }, 30000);
      get().addMessage(chatroomId, optimisticReply);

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
      cancelConfirmationTimeout(optimisticReply);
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

      const chatrooms = get().chatrooms.filter(isKickRoom);
      if (!chatrooms.length) {
        console.log("[ChatProvider] No chatrooms to initialize");
        return;
      }

      // Cleanup existing connection manager if it exists
      if (connectionManager) {
        connectionManager.cleanup();
      }

      // Create new connection manager
      connectionManager = new ConnectionManager();
      set({ kickConnectionStates: {} });
      if (!get().currentUser) get().cacheCurrentUser().catch(console.error);

    // Set up event handlers for the shared connections
    const eventHandlers = {
      // Main-owned realtime event handlers
      onKickMessage: (event) => {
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
      onKickChannel: (event) => {
        try {
          const { chatroomId } = event.detail;
          if (chatroomId) {
            void get().handleKickChannel(chatroomId, event.detail).catch(() => {
              console.error("[ChatProvider] Unable to process Kick channel publication");
            });
          }
        } catch (error) {
          console.error("[ChatProvider] Unable to process Kick channel event");
        }
      },
      onKickConnectionState: (event) => {
        try {
          get().handleKickConnection(event.detail);
        } catch (error) {
          console.error("[ChatProvider] Error handling kick connection:", error);
        }
      },
      // 7TV event handlers
      onStvMessage: (event) => {
        try {
          const { chatroomId, type, body } = event.detail;
          if (chatroomId) {
            get().handleStvMessage(chatroomId, event.detail);
          } else {
            // Global events (cosmetics, entitlements, personal emote-set updates) are handled once, not once per chatroom
            if (type === 'cosmetic.create' || type === 'entitlement.create' || type === 'entitlement.delete' ||
                (type === 'emote_set.update' && event.detail.isPersonalEmoteSet)) {
              get().handleStvMessage(null, event.detail);
            } else {
              // Broadcast to all chatrooms if no specific chatroom (for non-cosmetic events)
              // Track which event types arrive without chatroomId for monitoring
              const chatrooms = get().chatrooms.filter(isKickRoom);
              const span = window.app?.telemetry?.startSpan?.('seventv.broadcast_event_without_chatroomid');
              span?.setAttributes?.({
                'event.type': type,
                'chatroom.count': chatrooms?.length || 0,
                'event.body_preview': body?.id || body?.object_id || 'no-id'
              });

              chatrooms?.forEach?.(chatroom => {
                get().handleStvMessage(chatroom.id, event.detail);
              });

              span?.end?.();
            }
          }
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
          handlePinnedMessageCreated: get().handlePinnedMessageCreated,
          handlePinnedMessageDeleted: get().handlePinnedMessageDeleted,
          addInitialChatroomMessages: get().addInitialChatroomMessages,
          handleStreamStatus: get().handleStreamStatus,
          handleChatroomUpdated: get().handleChatroomUpdated,
          updateChannel7TVEmotes: get().setChatroomChannel7TVEmotes,
          setInitialChatroomInfo: get().setInitialChatroomInfo,
          setKickEmotes: (roomId, emotes) => {
            set((state) => ({
              chatrooms: state.chatrooms.map((room) => {
                if (!isKickRoom(room) || String(room.id) !== String(roomId)) return room;
                const names = new Set((room.channel7TVEmotes || [])
                  .flatMap((set) => set.emotes || []).map((emote) => emote.name));
                const filtered = Array.isArray(emotes) ? emotes.map((set) => ({
                  ...set,
                  emotes: (set.emotes || []).filter((emote) => !names.has(emote.name)),
                })) : emotes;
                return { ...room, emotes: filtered };
              }),
            }));
            saveChatrooms(get().chatrooms);
          },
          setUserChatroomInfo: (roomId, userChatroomInfo) => set((state) => ({
            chatrooms: state.chatrooms.map((room) => isKickRoom(room) && String(room.id) === String(roomId)
              ? { ...room, userChatroomInfo }
              : room),
          })),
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
  handleKickMessage: async (chatroomId, eventDetail) => {
    if (!get().chatrooms.some((room) => isKickRoom(room) && String(room.id) === String(chatroomId))) return;
    const eventName = eventDetail.event.split("\\").pop();
    let parsedEvent;
    try {
      parsedEvent = JSON.parse(eventDetail.data);
    } catch (error) {
      if (eventName === "ChatMessageEvent") chatPipeline.dispatched(chatroomId);
      throw error;
    }

    if (eventName === "ChatMessageEvent") {
      // Normalize celebration → subscription support message (Kick sometimes
      // emits subscription signals as ChatMessageEvent with type "celebration")
      try {
        if (parsedEvent?.type === "celebration") {
          const c = parsedEvent?.metadata?.celebration || parsedEvent?.celebration || {};
          const subtype = typeof c?.type === 'string' ? c.type : '';
          if (/^subscription_(started|renewed|resumed|gifted|upgraded)/.test(subtype)) {
            // Use unified deduplication key for cross-event-type deduplication
            const dedupKey = createSubscriptionDedupKey(
              chatroomId,
              parsedEvent?.sender?.username,
              parsedEvent?.sender?.id,
              parsedEvent?.sender?.months_subscribed || c?.total_months,
              new Date(parsedEvent?.created_at || Date.now()).getTime()
            );

            if (addSupportDedup(dedupKey)) {
              // Mark as PRIORITY event to prevent other subscription events from processing
              addSupportDedup(dedupKey + '|priority');

              const supportMessage = {
                id: parsedEvent?.id || crypto.randomUUID(),
                type: "subscription",
                chatroom_id: chatroomId,
                timestamp: parsedEvent?.created_at || new Date().toISOString(),
                sender: parsedEvent?.sender,
                metadata: {
                  username: parsedEvent?.sender?.username,
                  months: parsedEvent?.sender?.months_subscribed || c?.total_months, // Prefer months_subscribed from ChatMessageEvent
                  celebration_type: subtype,
                  user_id: parsedEvent?.sender?.id,
                  ...parsedEvent?.metadata,
                },
              };
              applyRealtimeMessage(get, chatroomId, supportMessage, false);
              if (supportMessage?.sender?.id) {
                window.app?.logs?.add?.({
                  chatroomId: chatroomId,
                  userId: supportMessage.sender.id,
                  message: supportMessage,
                });
              }
            }
            return; // suppress raw celebration chat line
          }
        }
      } catch (e) {
        console.warn('[ChatProvider] celebration mapping failed:', e?.message || e);
      }
      const messageId = parsedEvent?.id;
      const trackPending = !get().messages[chatroomId]?.some((row) => row.id === messageId);
      if (trackPending) chatPipeline.dispatched(chatroomId);
      const message = { ...parsedEvent, timestamp: new Date().toISOString(), arrival: nextArrival() };
      get().addChatter(chatroomId, message.sender);
      applyRealtimeMessage(get, chatroomId, message, trackPending);
      logChatMessage(chatroomId, message);
    } else if (eventName === "MessageDeletedEvent") {
      get().handleMessageDelete(chatroomId, parsedEvent.message.id);
    } else if (eventName === "UserBannedEvent") {
      await get().handleUserBanned(chatroomId, parsedEvent);
    } else if (eventName === "UserUnbannedEvent") {
      await get().handleUserUnbanned(chatroomId, parsedEvent);
    } else if (eventName === "SubscriptionEvent") {
      await get().handleSubscriptionEvent(chatroomId, parsedEvent);
    } else if (eventName === "ChannelSubscriptionEvent") {
      await get().handleChannelSubscriptionEvent(chatroomId, parsedEvent);
    } else if (eventName === "RewardRedeemedEvent") {
      await get().handleRewardRedeemedEvent(chatroomId, parsedEvent);
    } else if (eventName === "GiftedSubscriptionsEvent") {
      await get().handleGiftedSubscriptionsEvent(chatroomId, parsedEvent);
    } else if (eventName === "LuckyUsersWhoGotGiftSubscriptionsEvent") {
      await get().handleLuckyUsersGiftSubscriptionEvent(chatroomId, parsedEvent);
    } else if (eventName === "StreamHostedEvent") {
      await get().handleStreamHostedEvent(chatroomId, parsedEvent);
    } else if (eventName === "StreamHostEvent") {
      await get().handleStreamHostEvent(chatroomId, parsedEvent);
    } else if (eventName === "ChatMoveToSupportedChannelEvent") {
      await get().handleChatMoveToSupportedChannelEvent(chatroomId, parsedEvent);
    } else if (eventName === "GoalProgressUpdateEvent") {
      await get().handleGoalProgressUpdateEvent(chatroomId, parsedEvent);
    } else if (eventName === "KicksGifted") {
      await get().handleKicksGiftEvent(chatroomId, parsedEvent);
    }
  },

  handleKickChannel: async (chatroomId, eventDetail) => {
    if (!get().chatrooms.some((room) => isKickRoom(room) && String(room.id) === String(chatroomId))) return;
    const parsedEvent = JSON.parse(eventDetail.data);

    switch (eventDetail.event.split("\\").pop()) {
      case "LivestreamUpdated":
        applyLiveEvent(get, chatroomId, parsedEvent);
        break;
      case "ChatroomUpdatedEvent":
        get().handleChatroomUpdated(chatroomId, parsedEvent);
        break;
      case "StreamerIsLive": {
        applyLiveEvent(get, chatroomId, parsedEvent);
        if (!(await shouldDisplayChatEvent("streamStatus"))) break;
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
        if (!(await shouldDisplayChatEvent("streamStatus"))) break;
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

  handleKickConnection: (eventDetail) => {
    const { chatroomId, state, attempt, reason, code } = eventDetail;
    const key = String(chatroomId);
    if (!get().chatrooms.some((room) => isKickRoom(room) && String(room.id) === key)) return;
    const previous = get().kickConnectionStates[key];
    set((store) => ({
      kickConnectionStates: {
        ...store.kickConnectionStates,
        [key]: { state, attempt, ...(reason ? { reason } : {}), ...(code != null ? { code } : {}) },
      },
    }));
    // Routine notices live in the tab status indicator, including terminal failure.
    // Reconcile modes and livestream state only when the primary subscription is ready.
    if (state === "connected" && previous?.state !== "connected") {
      const activeRoom = connectionManager?.chatrooms.get(key);
      if (activeRoom) void connectionManager.fetchInitialChatroomInfo(activeRoom);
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

  handleStvMessage: (chatroomId, eventDetail) => {
    if (isTwitchRoomId(chatroomId)) return;
    const { type, body, isPersonalEmoteSet } = eventDetail;

    // Deduplicate cosmetic events (they spam from WebSocket)
    if (type === 'cosmetic.create' || type === 'entitlement.create' || type === 'entitlement.delete') {
      let dedupKey;

      if (type === 'cosmetic.create') {
        // cosmetic.create has raw 7TV structure: { object: { kind: "BADGE"|"PAINT", data: { id, ref_id, ... } } }
        const cosmeticData = body?.object?.data;
        const cosmeticKind = body?.object?.kind;
        const rawId = cosmeticData?.id;
        const refId = cosmeticData?.ref_id;
        const sentinelId = "00000000000000000000000000";

        // Extract unique ID, falling back to payload hash to prevent aggregated cosmetic collisions
        let dedupeId;
        if (rawId && rawId !== sentinelId) {
          dedupeId = rawId;
        } else if (refId) {
          dedupeId = refId;
        } else if (body?.id) {
          dedupeId = body.id;
        } else {
          // No ID available - hash the payload to create unique key (prevents aggregated payload collisions)
          const payloadSource = cosmeticData ?? body?.object ?? body ?? {};
          let payloadString = '{}';
          try {
            payloadString = JSON.stringify(payloadSource) ?? '{}';
          } catch {
            // fall through with default '{}'
          }
          const payloadHash = hashCode(payloadString);
          dedupeId = `h${payloadHash}`; // prefix with 'h' for 'hash'
        }

        dedupKey = `${type}_${cosmeticKind}_${dedupeId}`;
      } else {
        // entitlement.create/delete have structure: { object: { user: { id }, ref_id, kind } }
        const userId = body?.object?.user?.id || body?.user?.id;
        const refId = body?.object?.ref_id; // ref_id is the actual badge/paint/emote_set ID
        const eventId = body?.id;
        dedupKey = `${type}_${userId}_${refId || eventId}`;
      }

      const now = Date.now();

      // Check if we've already processed this exact event (dedupe for entire session)
      const lastSeen = cosmeticEventDeduper.get(dedupKey);
      if (lastSeen) {
        // Intentional: keep cosmetic dedupe entries for the full retention window to
        // ignore endpoint spam, accepting the temporary blackout when users quickly
        // toggle the same cosmetic for performance.
        return; // Skip duplicate
      }

      // Log non-duplicate events for debugging
      console.log("✅ processing", dedupKey, type);

      // Update timestamp for this event
      cosmeticEventDeduper.set(dedupKey, now);

      // Clean up old entries (older than 30 minutes) to prevent unbounded memory growth
      for (const [key, timestamp] of cosmeticEventDeduper.entries()) {
        if (now - timestamp > 1800000) {
          cosmeticEventDeduper.delete(key);
        }
      }
    }

    switch (type) {
      case "connection_established":
        break;
      case "emote_set.update":
        get().handleEmoteSetUpdate(chatroomId, body, isPersonalEmoteSet);
        break;
      case "cosmetic.create":
        useCosmeticsStore?.getState()?.addCosmetic(body);
        break;
      case "cosmetic.delete":
        useCosmeticsStore?.getState()?.removeCosmetic(body);
        break;
      case "entitlement.create": {
        const objectKind = body?.object?.kind;

        if (objectKind === "EMOTE_SET") {
          // Handle personal emote set entitlement grants
          get().handlePersonalEmoteSetEntitlement(body, "create");
        } else if (objectKind === "BADGE" || objectKind === "PAINT") {
          // Handle badge/paint cosmetic entitlements
          const username = body?.object?.user?.connections?.find((c) => c.platform === "KICK")?.username;
          const transformedUsername = username?.replaceAll("-", "_").toLowerCase();
          useCosmeticsStore?.getState()?.addUserStyle(transformedUsername, body);
        } else {
          // Log unhandled objectKind to telemetry
          const span = startSpan('seventv.unhandled_entitlement_create');
          span?.setAttributes?.({
            'entitlement.object_kind': objectKind || 'unknown',
            'entitlement.ref_id': body?.object?.ref_id || 'unknown'
          });
          span?.end?.();
        }
        break;
      }
      case "entitlement.delete": {
        const objectKind = body?.object?.kind;

        if (objectKind === "EMOTE_SET") {
          // Handle personal emote set entitlement revocations
          get().handlePersonalEmoteSetEntitlement(body, "delete");
        } else if (objectKind === "BADGE" || objectKind === "PAINT") {
          // Handle badge/paint cosmetic entitlement removals
          const username = body?.object?.user?.connections?.find((c) => c.platform === "KICK")?.username;
          const transformedUsername = username?.replaceAll("-", "_").toLowerCase();
          useCosmeticsStore?.getState()?.removeUserStyle(transformedUsername, body);
        } else {
          // Log unhandled objectKind to telemetry
          const span = startSpan('seventv.unhandled_entitlement_delete');
          span?.setAttributes?.({
            'entitlement.object_kind': objectKind || 'unknown',
            'entitlement.ref_id': body?.object?.ref_id || 'unknown'
          });
          span?.end?.();
        }
        break;
      }
      default:
        break;
    }
  },

  // [Notification Sounds & Mentions]
  handleNotification: async (chatroomId, message) => {
    // Kick account mentions and phrases do not apply to Twitch rows.
    if (isTwitchRoomId(chatroomId)) return;
    try {
      if (message.is_old && message.type !== "message") return;
      if (message.soundPlayed) return;

      const notificationSettings = await window.app.store.get("notifications");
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
          get().playNotificationSound(chatroomId, message, notificationSettings);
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
              get().playNotificationSound(chatroomId, message, notificationSettings);
            }
            get().addMention(chatroomId, message, "mention");
            return;
          }
        } catch (_) {
          // Non-fatal; continue to phrase highlights
        }
      }

      // Otherwise check for highlight phrases (if any configured)
      if (notificationSettings?.phrases?.length) {
        const hasHighlightPhrase = notificationSettings.phrases.some((phrase) =>
          message.content?.toLowerCase().includes(phrase.toLowerCase()),
        );

        if (hasHighlightPhrase) {
          if (notificationSettings?.sound) {
            get().playNotificationSound(chatroomId, message, notificationSettings);
          }
          get().addMention(chatroomId, message, "highlight");
        }
      }
    } catch (error) {
      console.error("[Notifications]: Error handling notification:", error);
    }
  },

  // Helper function to play notification sound
  playNotificationSound: async (chatroomId, message, settings) => {
    try {
      console.log("[Notifications]: Playing notification sound");

      await playNotificationAudio(settings);
      get().getUpdateSoundPlayed(chatroomId, message.id);
    } catch (error) {
      console.error("[Notifications]: Error playing notification sound:", error);
    }
  },

  addMessage: (chatroomId, message) => {
    // Twitch rows are owned by the Twitch slice, including their moderation and echo handling.
    if (isTwitchRoomId(chatroomId) || message?.platform === "twitch") return;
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

      if (messages.some((msg) => msg.id === newMessage.id)) {
        console.log(`[addMessage] Duplicate message ${newMessage.id}, skipping`);
        return state;
      }

      // Rows that did not get an arrival when received (optimistic, system, history) get one on insertion.
      newMessage.arrival = message?.arrival ?? nextArrival();

      // CheckIcon if this is a confirmation of an optimistic message (regular or reply)
      if (!newMessage.isOptimistic && (newMessage.type === "message" || newMessage.type === "reply")) {
        // Preserve current-send precedence; only fall back to an older delivery-uncertain row.
        let optimisticIndex = -1;
        for (let i = 0; i < messages.length; i += 1) {
          const msg = messages[i];
          if (!msg.isOptimistic || msg.content !== newMessage.content ||
            msg.sender?.id !== newMessage.sender?.id || msg.type !== newMessage.type) continue;
          if (msg.state === MESSAGE_STATES.OPTIMISTIC) {
            optimisticIndex = i;
            break;
          }
          if (optimisticIndex === -1 && msg.state === MESSAGE_STATES.FAILED && msg.failureCode === 'SEND_TIMEOUT') {
            optimisticIndex = i;
          }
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

          return {
            ...state,
            messages: {
              ...state.messages,
              [chatroomId]: updatedMessages,
            },
          };
        }
      }

      let updatedMessages = message?.is_old ? [newMessage, ...messages] : [...messages, newMessage];

      // Sort messages by timestamp to handle edge cases where messages arrive out of order
      // Only sort if we have a mix of optimistic and confirmed messages to avoid unnecessary work
      const hasOptimistic = updatedMessages.some(msg => msg.isOptimistic);
      const hasConfirmed = updatedMessages.some(msg => !msg.isOptimistic);

      if (hasOptimistic && hasConfirmed) {
        updatedMessages.sort((a, b) => {
          const timeA = new Date(a.created_at || a.timestamp).getTime();
          const timeB = new Date(b.created_at || b.timestamp).getTime();
          return timeA - timeB;
        });
      }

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


      return {
        messages: {
          ...state.messages,
          [chatroomId]: updatedMessages,
        },
      };
    });

    // Handle Playing Notification Sounds
    get().handleNotification(chatroomId, message);
  },

  addChatter: (chatroomId, chatter) => {
    set((state) => {
      const chatters = state.chatters[chatroomId] || [];

      // CheckIcon if chatter already exists
      if (chatters?.some((c) => c.id === chatter.id)) {
        return state;
      }

      return {
        chatters: {
          ...state.chatters,
          [chatroomId]: [...(state.chatters[chatroomId] || []), chatter],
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
    const twitchRoom = isTwitchRoomId(chatroomId);
    (get().messages[chatroomId] || []).forEach(cancelConfirmationTimeout);
    // Only Kick rooms exist in the realtime pipeline and the shared connection manager.
    if (!twitchRoom) {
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
        next.twitchStates = twitchStates;
        next.twitchBadges = twitchBadges;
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

    saveChatrooms(get().chatrooms);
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

  handleUserBanned: async (chatroomId, event) => {
    // Check if the appropriate moderation event type is enabled
    const settings = await window.app.store.get("chatrooms");
    const isTimeout = !event?.permanent;
    const settingKey = isTimeout ? 'timeouts' : 'bans';

    if (settings?.eventVisibility?.[settingKey] === false) {
      // Still update existing messages but don't show notification
      set((state) => {
        const messages = state.messages[chatroomId];
        if (!messages) return state;

        const updatedMessages = messages.map((message) => {
          if (message?.sender?.id === event?.user?.id) {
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
      return;
    }

    set((state) => {
      const messages = state.messages[chatroomId];
      if (!messages) return state;

      const updatedMessages = messages.map((message) => {
        if (message?.sender?.id === event?.user?.id) {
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

    // Add a moderation notification message
    const moderationMessage = {
      id: crypto.randomUUID(),
      type: "moderation",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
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

  handleUserUnbanned: async (chatroomId, event) => {
    // Check if ban events are enabled (unbans are part of ban events)
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.bans === false) {
      // Still update existing messages but don't show notification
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
      return;
    }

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
    set((state) => {
      const messages = state.messages[chatroomId];
      if (!messages) return state;

      const updatedMessages = messages.map((message) => {
        if (message.id === messageId) {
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

    // Update local storage
    const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
    const updatedChatrooms = savedChatrooms.map((room) => (room.id === chatroomId ? { ...room, pinDetails: null } : room));
    localStorage.setItem("chatrooms", JSON.stringify(updatedChatrooms));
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
        livestream: isLive && event?.livestream
          ? { ...currentChatroom.streamerData?.livestream, ...event.livestream }
          : null,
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
    if (connectionManager?.chatrooms.has(String(chatroomId))) {
      void connectionManager.kickRealtime.addChatroom(updatedChatroom);
    }

    // Update local storage with the updated chatroom
    const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
    const updatedChatrooms = savedChatrooms.map((room) => (String(room.id) === String(chatroomId) ? updatedChatroom : room));
    localStorage.setItem("chatrooms", JSON.stringify(updatedChatrooms));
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
              livestream: chatroomData?.livestream
                ? { ...room.streamerData?.livestream, ...chatroomData?.livestream }
                : null,
            },
          };
        }
        return room;
      }),
    }));

    const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
    const updatedChatrooms = savedChatrooms.map((room) => {
      if (safeChatroomIdMatch(room.id, chatroomId, 'setInitialChatroomInfo:storage')) {
        return {
          ...room,
          initialChatroomInfo: chatroomData,
          isStreamerLive: chatroomData?.livestream?.is_live,
          streamerData: {
            ...withRefreshedProfilePic(room.streamerData, chatroomData),
            livestream: chatroomData?.livestream
              ? { ...room.streamerData?.livestream, ...chatroomData?.livestream }
              : null,
          },
        };
      }
      return room;
    });
    localStorage.setItem("chatrooms", JSON.stringify(updatedChatrooms));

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
    if (isTwitchRoomId(chatroomId)) return;
    // The manager supplies oldest first. Stamp in that order, then prepend newest first.
    for (const message of data) message.arrival = nextArrival();
    for (let index = data.length - 1; index >= 0; index--) {
      const message = data[index];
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

  handleEmoteSetUpdate: (chatroomId, body, isPersonalEmoteSet) => {
    if (isTwitchRoomId(chatroomId)) return;
    const updateSpan = startSpan('seventv.emote_set_update', chatroomId == null ? {} : { 'chatroom.id': chatroomId });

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
      const { pulled = [], pushed = [], updated = [] } = body || {};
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

    // Handle channel-specific emote set updates
    const chatroom = get().chatrooms.find((room) => room.id === chatroomId);
    if (!chatroom) {
      updateSpan?.addEvent?.('chatroom_not_found');
      endSpanOk(updateSpan);
      return;
    }

    const channelEmoteSet = Array.isArray(chatroom.channel7TVEmotes)
      ? chatroom.channel7TVEmotes.find((set) => set.type === "channel")
      : null;

    if (!channelEmoteSet?.emotes) {
      updateSpan?.addEvent?.('no_channel_emotes');
      endSpanOk(updateSpan);
      return;
    }

    // Check for duplicate channel updates (same body content being processed multiple times)
    const updateKey = `channel_${body.id}_${chatroomId}_${JSON.stringify({ pulled, pushed, updated })}`;
    const recentChannelUpdates = get().recentChannelUpdates || new Set();

    if (recentChannelUpdates.has(updateKey)) {
      updateSpan?.addEvent?.('channel_update_already_processed');
      console.log(`[7TV Dedup] Skipping duplicate channel update for ${chatroomId}`);
      endSpanOk(updateSpan);
      return;
    }

    // Only apply aggressive deduplication if this emote set actually belongs to our chatrooms
    const setId = body.id;
    const allChatrooms = get().chatrooms || [];
    const setActuallyExists = allChatrooms.some(room =>
      room.channel7TVEmotes?.some(set => set.setInfo?.id === setId)
    );

    // Always get recentSimpleUpdates for state management
    const recentSimpleUpdates = get().recentSimpleChannelUpdates || new Set();

    if (setActuallyExists) {
      // Check for simpler deduplication based on emote set ID and timestamp (more aggressive)
      if (recentSimpleUpdates.has(`simple_${setId}`)) {
        updateSpan?.addEvent?.('channel_update_recently_processed');
        console.log(`[7TV Dedup] Skipping recently processed channel update for set ${setId}`);
        endSpanOk(updateSpan);
        return;
      }

      // Mark as recently processed (expires in 5 seconds)
      recentSimpleUpdates.add(`simple_${setId}`);
      setTimeout(() => {
        const currentState = get();
        const updates = currentState.recentSimpleChannelUpdates || new Set();
        updates.delete(`simple_${setId}`);
        set({ recentSimpleChannelUpdates: updates });
      }, 5000);
    }

    // Mark this update as processed
    recentChannelUpdates.add(updateKey);

    // Clean old update keys (keep only last 200)
    if (recentChannelUpdates.size > 200) {
      const updatesArray = Array.from(recentChannelUpdates);
      updatesArray.slice(0, updatesArray.length - 200).forEach(key => recentChannelUpdates.delete(key));
    }

    set({ recentChannelUpdates, recentSimpleChannelUpdates: recentSimpleUpdates });

    // This is a channel-specific emote set update
    let emotes = Array.isArray(channelEmoteSet?.emotes)
      ? [...channelEmoteSet.emotes]
      : [];

    // Track changes for update messages in chat
    const addedEmotes = [];
    const removedEmotes = [];
    const updatedEmotes = [];

    if (pulled.length > 0) {
      pulled.forEach((pulledItem) => {
        let emoteId = null;
        let emoteName = null;
        let emoteOwner = null;
        if (typeof pulledItem === "string") {
          emoteId = pulledItem;
        } else if (pulledItem && typeof pulledItem === "object" && pulledItem.old_value && pulledItem.old_value.id) {
          emoteId = pulledItem.old_value.id;
          emoteName = pulledItem.old_value.name || pulledItem.old_value.data?.name;
          emoteOwner = pulledItem.old_value.data?.owner;
        }

        if (emoteId) {
          if (!emoteName) {
            const emote = emotes.find((emote) => emote.id === emoteId);
            emoteName = emote?.name;
            emoteOwner = emote?.owner;
          }

          if (emoteName) {
            removedEmotes.push({ id: emoteId, name: emoteName, owner: emoteOwner });
          }

          emotes = emotes.filter((emote) => emote.id !== emoteId);
        }
      });
    }

    if (pushed.length > 0) {
      pushed.forEach((pushedItem) => {
        const { value } = pushedItem;
        const emoteName = value.name ? value.name : value.data?.name;

        if (emoteName) {
          addedEmotes.push({ id: value.id, name: emoteName, owner: value.data?.owner });
        }

        // Remove any existing emote with the same ID first
        emotes = emotes.filter((emote) => emote.id !== value.id);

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
          type: "channel",
        };

        emotes.push(transformedEmote);
      });
    }

    if (updated.length > 0) {
      updated.forEach((emote) => {
        const { old_value, value } = emote;
        if (!old_value?.id || !value?.id) return;

        const oldName = old_value.name || old_value.data?.name;
        const newName = value.name ? value.name : value.data?.name;

        if (oldName && newName && oldName !== newName) {
          updatedEmotes.push({
            id: old_value.id,
            oldName,
            newName,
            oldOwner: old_value.data?.owner,
            newOwner: value.data?.owner,
          });
        }

        // Update channel emote
        emotes = emotes.filter((e) => e.id !== old_value.id);

        emotes.push({
          id: value.id,
          actor_id: value.actor_id,
          flags: value.data?.flags || 0,
          name: newName,
          alias: value.data?.name !== value.name ? value?.data?.name : null,
          owner: value.data?.owner,
          file: value.data?.host.files?.[0] || value.data?.host.files?.[1],
          added_timestamp: value.timestamp || Date.now(),
          platform: "7tv",
          type: "channel",
        });
      });
    }

    emotes = [...emotes].sort((a, b) => a.name.localeCompare(b.name));


    // Send emote update data to frontend for custom handling
    if (addedEmotes.length > 0 || removedEmotes.length > 0 || updatedEmotes.length > 0) {
      try {
        // Record specific emote change metrics
        window.app?.telemetry?.recordSevenTVEmoteChanges?.(
          chatroomId,
          addedEmotes.length,
          removedEmotes.length,
          updatedEmotes.length,
          'channel'
        );

        updateSpan?.addEvent?.('emote_changes_detected', {
          'emotes.added': addedEmotes.length,
          'emotes.removed': removedEmotes.length,
          'emotes.updated': updatedEmotes.length,
          'set.type': 'channel'
        });
      } catch (error) {
        console.warn('[Telemetry] Failed to record emote changes:', error);
      }
      
      const setInfo = channelEmoteSet?.setInfo;

      if (body?.actor) {
        get().addMessage(chatroomId, {
          id: crypto.randomUUID(),
          type: "stvEmoteSetUpdate",
          timestamp: new Date().toISOString(),
          data: {
            setType: "channel",
            setName: setInfo?.name || "Channel",
            typeOfUpdate: addedEmotes.length > 0 ? "added" : removedEmotes.length > 0 ? "removed" : "updated",
            setId: body.id,
            authoredBy: body?.actor || null,
            added: addedEmotes,
            removed: removedEmotes,
            updated: updatedEmotes,
          },
        });
      }
    }

    // Update channel emotes

    let updatedChannel7TVEmotes;
    if (Array.isArray(chatroom.channel7TVEmotes)) {
      updatedChannel7TVEmotes = chatroom.channel7TVEmotes.map((set) => (set.type === "channel" ? { ...set, emotes } : set));
    } else if (chatroom.channel7TVEmotes && chatroom.channel7TVEmotes.emote_set) {
      updatedChannel7TVEmotes = {
        ...chatroom.channel7TVEmotes,
        emote_set: {
          ...chatroom.channel7TVEmotes.emote_set,
          emotes,
        },
      };
    } else {
      updatedChannel7TVEmotes = chatroom.channel7TVEmotes;
    }

    set((state) => ({
      chatrooms: state.chatrooms.map((room) =>
        room.id === chatroomId ? { ...room, channel7TVEmotes: updatedChannel7TVEmotes } : room,
      ),
    }));

    const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
    localStorage.setItem(
      "chatrooms",
      JSON.stringify(
        savedChatrooms.map((room) => (room.id === chatroomId ? { ...room, channel7TVEmotes: updatedChannel7TVEmotes } : room)),
      ),
    );

    // Clear emote cache to ensure new emotes are loaded from updated store
    clearChatroomEmoteCache(chatroomId);
    
    try {
      const processingDuration = performance.now() - startTime;
      // Record emote update metrics via IPC
      window.app?.telemetry?.recordSevenTVEmoteUpdate?.(
        chatroomId,
        pulled.length,
        pushed.length, 
        updated.length,
        processingDuration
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

    updateSpan?.addEvent?.('processing_personal_emote_update', {
      'emotes.pulled.count': pulled.length,
      'emotes.pushed.count': pushed.length,
      'emotes.updated.count': updated.length,
      'set.id': body.id
    });

    const personalEmoteSetsRaw = get().personalEmoteSets;
    const personalEmoteSets = Array.isArray(personalEmoteSetsRaw) ? personalEmoteSetsRaw : [];

    // Get the specific personal emote set being updated
    const personalSetBeingUpdated = personalEmoteSets.find((set) => body.id === set.setInfo?.id);

    if (!personalSetBeingUpdated) {
      updateSpan?.addEvent?.('personal_set_not_found', { 'set.id': body.id });
      endSpanOk(updateSpan);
      return;
    }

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

  refresh7TVEmotes: async (chatroomId) => {
    try {
      const chatroom = get().chatrooms.find((room) => room.id === chatroomId);
      if (!isKickRoom(chatroom) || chatroom?.last7TVSetUpdated > dayjs().subtract(30, "second").toISOString()) return;

      // System message starting refresh
      get().addMessage(chatroomId, {
        id: crypto.randomUUID(),
        type: "system",
        content: "Refreshing 7TV emotes...",
        timestamp: new Date().toISOString(),
      });

      // Fetch new emote sets
      const channel7TVEmotes = await window.app.stv.getChannelEmotes(chatroom.streamerData.user_id);

      // Update local storage and state
      if (channel7TVEmotes) {
        const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
        const updatedChatrooms = savedChatrooms.map((room) =>
          room.id === chatroomId ? { ...room, channel7TVEmotes, last7TVSetUpdated: dayjs().toISOString() } : room,
        );
        localStorage.setItem("chatrooms", JSON.stringify(updatedChatrooms));

        set((state) => ({
          chatrooms: state.chatrooms.map((room) => {
            if (room.id === chatroom.id) {
              return { ...room, channel7TVEmotes, last7TVSetUpdated: dayjs().toISOString() };
            }
            return room;
          }),
        }));

        // Clear emote cache to ensure refreshed emotes are loaded
        clearChatroomEmoteCache(chatroomId);

        // Send system message on success
        get().addMessage(chatroomId, {
          id: crypto.randomUUID(),
          type: "system",
          content: "7TV emotes refreshed successfully!",
          timestamp: new Date().toISOString(),
        });
      }
    } catch (error) {
      console.error("[7TV Refresh]: Error refreshing emotes:", error);
      // Send system message on error
      get().addMessage(chatroomId, {
        id: crypto.randomUUID(),
        type: "system",
        content: "Failed to refresh 7TV emotes. Please try again.",
        timestamp: new Date().toISOString(),
      });
    }
  },

  refreshKickEmotes: async (chatroomId) => {
    try {
      const chatroom = get().chatrooms.find((room) => room.id === chatroomId);
      if (!isKickRoom(chatroom) || chatroom?.lastKickEmoteRefresh > dayjs().subtract(30, "second").toISOString()) return;

      // System message starting Refresh
      get().addMessage(chatroomId, {
        id: crypto.randomUUID(),
        type: "system",
        content: "Refreshing Kick emotes...",
        timestamp: new Date().toISOString(),
      });

      // Fetch new emote sets
      const kickEmotes = await window.app.kick.getEmotes(chatroom.slug);

      // Update local storage and state
      if (kickEmotes) {
        set((state) => ({
          chatrooms: state.chatrooms.map((room) => {
            if (room.id === chatroom.id) {
              return { ...room, emotes: kickEmotes, lastKickEmoteRefresh: dayjs().toISOString() };
            }
            return room;
          }),
        }));

        // Send system message on success
        get().addMessage(chatroomId, {
          id: crypto.randomUUID(),
          type: "system",
          content: "Kick emotes refreshed successfully!",
          timestamp: new Date().toISOString(),
        });
      }
    } catch (error) {
      console.error("[Kick Refresh]: Error refreshing emotes:", error);
      // Send system message on error
      get().addMessage(chatroomId, {
        id: crypto.randomUUID(),
        type: "system",
        content: "Failed to refresh Kick emotes. Please try again.",
        timestamp: new Date().toISOString(),
      });
    }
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
    const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
    localStorage.setItem(
      "chatrooms",
      JSON.stringify(savedChatrooms.map((room) => (room.id === chatroomId ? { ...room, displayName: newDisplayName } : room))),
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
    const mentions = get().mentions;
    const allMentions = [];

    Object.keys(mentions).forEach((chatroomId) => {
      allMentions.push(...mentions[chatroomId]);
    });

    // Sort by timestamp, newest first
    return [...allMentions].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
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
      const messages = {
        ...state.messages,
        [chatroomId]: (state.messages[chatroomId] || []).map((message) => ({
          ...message,
          isRead: true,
        })),
      };
      // A combined pair shows its Twitch rows in the Kick anchor's pane, so reading one reads both.
      for (const pair of state.pairs || []) {
        if (pair.combined && String(pair.kickId) === String(chatroomId) && state.messages[pair.twitchId]) {
          messages[pair.twitchId] = state.messages[pair.twitchId].map((message) => ({ ...message, isRead: true }));
        }
      }
      return { messages };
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

  handleSubscriptionEvent: async (chatroomId, parsedEvent) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.subscriptions === false) {
      return;
    }

    // Use unified deduplication key
    const dedupKey = createSubscriptionDedupKey(
      chatroomId,
      parsedEvent?.username,
      null, // no userId in this event
      parsedEvent?.months,
      Date.now()
    );

    // Check if celebration already processed this with priority
    if (__supportEventDedup.has(dedupKey + '|priority')) {
      return; // Celebration already handled this better
    }

    if (!addSupportDedup(dedupKey)) return;

    const supportMessage = {
      id: parsedEvent?.id || crypto.randomUUID(),
      type: "subscription",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.username },
      metadata: {
        ...parsedEvent,
        username: parsedEvent?.username,
        months: parsedEvent?.months,
      },
    };

    get().addMessage(chatroomId, supportMessage);
    if (supportMessage?.sender) {
      get().addChatter(chatroomId, supportMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: supportMessage.sender.id,
        message: supportMessage,
      });
    }
  },

  handleChannelSubscriptionEvent: async (chatroomId, parsedEvent) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.subscriptions === false) {
      return;
    }

    // Use unified deduplication key
    const dedupKey = createSubscriptionDedupKey(
      chatroomId,
      parsedEvent?.username,
      parsedEvent?.user_ids?.[0],
      null, // no months in this event
      Date.now()
    );

    // Check if better events already processed this
    if (__supportEventDedup.has(dedupKey + '|priority') ||
        __supportEventDedup.has(dedupKey)) {
      return; // Better event already handled this
    }

    if (!addSupportDedup(dedupKey)) return;

    const supportMessage = {
      id: parsedEvent?.id || crypto.randomUUID(),
      type: "subscription",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.username },
      metadata: {
        ...parsedEvent,
        username: parsedEvent?.username,
        user_ids: parsedEvent?.user_ids,
        channel_id: parsedEvent?.channel_id,
      },
    };

    get().addMessage(chatroomId, supportMessage);
    if (supportMessage?.sender) {
      get().addChatter(chatroomId, supportMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: supportMessage.sender.id,
        message: supportMessage,
      });
    }
  },

  handleRewardRedeemedEvent: async (chatroomId, parsedEvent) => {
    // Check if reward events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.rewards === false) {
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
    if (supportMessage?.sender) {
      get().addChatter(chatroomId, supportMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: supportMessage.sender.id,
        message: supportMessage,
      });
    }
  },

  handleKicksGiftEvent: async (chatroomId, parsedEvent) => {
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.kickGifts === false) {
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
    if (supportMessage?.sender) {
      get().addChatter(chatroomId, supportMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: supportMessage.sender.id,
        message: supportMessage,
      });
    }
  },

  handleGiftedSubscriptionsEvent: async (chatroomId, parsedEvent) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.subscriptions === false) {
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
    if (supportMessage?.sender) {
      get().addChatter(chatroomId, supportMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: supportMessage.sender.id,
        message: supportMessage,
      });
    }
  },

  handleLuckyUsersGiftSubscriptionEvent: async (chatroomId, parsedEvent) => {
    // Check if subscription events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.subscriptions === false) {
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
    if (supportMessage?.sender) {
      get().addChatter(chatroomId, supportMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: supportMessage.sender.id,
        message: supportMessage,
      });
    }
  },

  // Host/Raid Event Handlers

  handleStreamHostedEvent: async (chatroomId, parsedEvent) => {
    // Check if host events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.hosts === false) {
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
    if (hostMessage?.sender) {
      get().addChatter(chatroomId, hostMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: hostMessage.sender.id,
        message: hostMessage,
      });
    }
  },

  handleStreamHostEvent: async (chatroomId, parsedEvent) => {
    // Check if host events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.hosts === false) {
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
    if (hostMessage?.sender) {
      get().addChatter(chatroomId, hostMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: hostMessage.sender.id,
        message: hostMessage,
      });
    }
  },

  handleChatMoveToSupportedChannelEvent: async (chatroomId, parsedEvent) => {
    // Check if raid events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.raids === false) {
      return;
    }

    const raidMessage = {
      id: crypto.randomUUID(),
      type: "raid",
      chatroom_id: chatroomId,
      timestamp: new Date().toISOString(),
      sender: { username: parsedEvent?.hosted?.username },
      metadata: {
        ...parsedEvent,
        type: 'raid',
        hosted_channel: parsedEvent?.hosted,
        current_channel: parsedEvent?.channel
      },
    };

    get().addMessage(chatroomId, raidMessage);
    if (raidMessage?.sender) {
      get().addChatter(chatroomId, raidMessage.sender);
      window.app?.logs?.add?.({
        chatroomId: chatroomId,
        userId: raidMessage.sender.id,
        message: raidMessage,
      });
    }
  },

  handleGoalProgressUpdateEvent: async (chatroomId, parsedEvent) => {
    // Check if goal progress events are enabled
    const settings = await window.app.store.get("chatrooms");
    if (settings?.eventVisibility?.goalProgress === false) {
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
        const clonedSet = { ...set };
        if (Array.isArray(set?.emotes)) {
          clonedSet.emotes = set.emotes.filter((emote) => {
            const name = emote?.name?.toLowerCase?.();
            if (!name) return true;
            if (seenNames.has(name)) {
              return false;
            }
            seenNames.add(name);
            return true;
          });
        } else {
          clonedSet.emotes = [];
        }
        return clonedSet;
      });

      const timestamp = dayjs().toISOString();

      set((state) => ({
        chatrooms: state.chatrooms.map((room) =>
          room.id === chatroomId ? { ...room, channel7TVEmotes: sanitizedSets, last7TVSetUpdated: timestamp } : room,
        ),
      }));

      const savedChatrooms = JSON.parse(localStorage.getItem("chatrooms")) || [];
      localStorage.setItem(
        "chatrooms",
        JSON.stringify(
          savedChatrooms.map((room) =>
            room.id === chatroomId
              ? { ...room, channel7TVEmotes: sanitizedSets, last7TVSetUpdated: timestamp }
              : room,
          ),
        ),
      );

      clearChatroomEmoteCache(chatroomId);
    } catch (error) {
      console.error("[ChatProvider] Failed to set channel 7TV emotes:", error);
    }
  },
}));

useChatStore.subscribe((state, previous) => {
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
  // Initialize connections when the store is created
  useChatStore.getState().initializeConnections();
  const stopTwitch = startTwitch(useChatStore);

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

  // Initialize presence updates when the store is created
  let presenceUpdatesInterval = null;

  const initializePresenceUpdates = () => {
    if (presenceUpdatesInterval) {
      clearInterval(presenceUpdatesInterval);
    }

    if (!storeStvId) {
      console.log("[7tv Presence]: No 7TV ID found, skipping presence update checks");
      setTimeout(() => {
        storeStvId = localStorage.getItem("stvId");
        const authTokens = window.app.auth.getToken();

        if (storeStvId && authTokens?.token && authTokens?.session) {
          initializePresenceUpdates();
        } else {
          console.log("[7tv Presence]: No STV ID or auth tokens found after delay");
        }
      }, 8 * 1000); // 8 seconds delay

      return;
    }

    // CheckIcon for auth tokens before starting presence updates
    const authTokens = window.app.auth.getToken();
    if (!authTokens?.token || !authTokens?.session) {
      console.log("[7tv Presence]: No auth tokens available, skipping presence update initialization");
      return;
    }

    // Send presence updates every 2 minutes
    console.log("[7tv Presence]: Initializing presence update checks");
    presenceUpdatesInterval = setInterval(
      () => {
        const store = useChatStore.getState();
        const chatrooms = store?.chatrooms?.filter(isKickRoom) ?? [];
        if (chatrooms.length === 0) return;

        // Process updates in small batches to avoid blocking
        const processBatch = (startIndex = 0) => {
          const batchSize = 3;
          const currentTime = new Date().toISOString();
          const updatedRooms = [];

          for (let i = startIndex; i < Math.min(startIndex + batchSize, chatrooms.length); i++) {
            const chatroom = chatrooms[i];
            const sentAt = store.sendPresenceUpdate(storeStvId, chatroom.streamerData.user_id);
            if (sentAt) {
              updatedRooms.push(
                `${chatroom.id}->${chatroom.streamerData.user_id}(${chatroom.streamerData?.user?.username || chatroom.username})@${currentTime}`,
              );
            }
          }

          // Continue with next batch if not finished
          if (startIndex + batchSize < chatrooms.length) {
            setTimeout(() => processBatch(startIndex + batchSize), 1);
          } else if (updatedRooms.length > 0) {
            // Log only after all batches complete (simplified logging)
            console.log(`[7tv Presence]: ${currentTime} sent presence updates for ${chatrooms.length} chatrooms`);
          }
        };

        setTimeout(() => processBatch(0), 0);
      },
      1 * 60 * 1000,
    );

    return () => {
      if (presenceUpdatesInterval) {
        console.log("[7tv Presence]: Clearing presence update checks");
        clearInterval(presenceUpdatesInterval);
      }
    };
  };

  initializePresenceUpdates();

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
    cancelConfirmationTimeouts(useChatStore.getState().messages);
    roomRates.stop();
    stopTwitch();
    pageLifecycle.stop();

    if (presenceUpdatesInterval) {
      clearInterval(presenceUpdatesInterval);
    }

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

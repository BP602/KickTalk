import KickRealtimeClient from "./kick/kickRealtimeClient.js";
import SharedStvWebSocket from "./seventv/sharedStvWebSocket.js";

import { context as otelContext, trace as otelTrace } from '@opentelemetry/api';

const tracer = otelTrace.getTracer('kicktalk-connection-manager', '1.0.0');
const ROOM_INFO_CONNECT_FRESH_WINDOW_MS = 2000;

// Legacy Kick rooms did not carry a platform. Native Kick room ids are numeric;
// a prefixed Twitch room must not reach realtime, optional stages or telemetry.
const isKickRoom = (room) => room != null && room.platform !== 'twitch' && Number.isSafeInteger(room.id);

function stageHttpStatus(error) {
  const candidate = error?.response?.status ?? error?.status ?? error?.data?.status?.code;
  return Number.isInteger(candidate) && candidate >= 100 && candidate <= 599 ? candidate : undefined;
}

function stageErrorType(error) {
  if (stageHttpStatus(error) !== undefined) return 'http_error';
  if (['ETIMEDOUT', 'ECONNABORTED'].includes(error?.code)) return 'timeout';
  return 'request_failed';
}

// Whether Chromium believed it was online; a load that fails while offline points at the network, not Kick.
function networkAttributes() {
  return typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
    ? { 'network.online': navigator.onLine } : {};
}

// Records one low-cardinality stage outcome; never copies error text or payloads.
function recordStageOutcome(span, stage, required, outcome) {
  const result = outcome.result;
  span.setAttribute(`room_load.stage.${stage}`, result);
  if (stage === 'initial_messages') {
    if (outcome.responseShape) span.setAttribute('room_load.history.response_shape', outcome.responseShape);
    if (Number.isInteger(outcome.messageCount)) span.setAttribute('room_load.history.message_count', outcome.messageCount);
    if (outcome.ingest) span.setAttribute('room_load.history.ingest', outcome.ingest);
  }
  if (result === 'failed') {
    const attributes = {
      'room_load.stage': stage,
      'room_load.stage_required': required,
      'error.type': outcome.failure.type,
    };
    const candidate = outcome.failure.status;
    const status = Number.isInteger(candidate) && candidate >= 100 && candidate <= 599 ? candidate : undefined;
    if (status !== undefined) attributes['http.response.status_code'] = status;
    span.addEvent('room_load_stage_failed', attributes);
  }
  return result;
}

async function waitForRendererTracer() {
  try {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined'
      || JSON.parse(localStorage.getItem('settings') || '{}')?.telemetry?.enabled !== true) return;
  } catch {
    return;
  }
  const startedAt = Date.now();
  while (!window.__KT_TRACER__ && Date.now() - startedAt < 1000) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

class ConnectionManager {
  constructor() {
    this.kickRealtime = new KickRealtimeClient();
    this.chatrooms = new Map();
    this.activeRoomLoads = new Map();
    this.activeEmoteLoads = new Map();
    this.roomLoadSpanContexts = new Map();
    this.stageRetryTimers = new Map();
    this.abandonedStageRetries = new Map();
    // A room's initial info is shared while in flight; its start time gates duplicate connect refreshes.
    this.chatroomInfoRequests = new Map();
    this.roomInfoStartedAt = new Map();
    this.startupRoomIds = new Set();
    // The network coming back retries pending and abandoned initial-load stages at once.
    this.onNetworkOnline = () => this.retryStagesNow();
    globalThis.window?.addEventListener?.('online', this.onNetworkOnline);
    this.handlerCleanups = [];
    this.closed = false;
    this.stvWebSocket = new SharedStvWebSocket();
    this.twitchStvRooms = new Map();
    this.initializationInProgress = false;
    this.emoteCache = new Map(); // Cache for global/common emotes
    this.globalStvEmotesCache = null; // Cache for global 7TV emotes
    this.channelStvEmoteCache = new Map(); // Cache for channel-specific 7TV emotes

    // Callbacks to avoid circular imports
    this.storeCallbacks = null;

    // Connection configuration
    this.config = {
      staggerDelay: 200, // min ms between room starts within one slot
      maxConcurrentRoomLoads: 3, // rolling room slots; a slow room never holds the others back
      maxConcurrentEmoteFetches: 5,
      // Backoff before each retry of failed optional initial-load stages; the list length caps attempts.
      stageRetryDelays: [5000, 15000, 45000, 120000, 300000],
    };
  }

  async initializeConnections(rooms, eventHandlers = {}, storeCallbacks = {}) {
    const chatrooms = rooms.filter(isKickRoom);
    const startedAt = Date.now();
    const events = [];
    let span;
    const addEarlyEvent = (name) => events.push({ name, time: Date.now() });
    const ensureSpan = () => {
      if (!span) {
        span = tracer.startSpan('connection_manager.initialize', {
          startTime: startedAt,
          attributes: {
            'chatroom.count': chatrooms.length,
            'connection.type': 'shared_pooled',
            'chatroom.concurrency': this.config.maxConcurrentRoomLoads
          }
        });
        for (const event of events) span.addEvent(event.name, {}, event.time);
      }
      return span;
    };

    if (this.initializationInProgress) {
      console.log("[ConnectionManager] Initialization already in progress");
      addEarlyEvent('initialization_already_in_progress');
      ensureSpan().end();
      return;
    }

    this.initializationInProgress = true;
    this.storeCallbacks = storeCallbacks;
    console.log(`[ConnectionManager] Starting optimized initialization for ${chatrooms.length} chatrooms`);
    
    addEarlyEvent('initialization_started');

    try {
      // Set up event handlers
      addEarlyEvent('setup_event_handlers_start');
      this.setupEventHandlers(eventHandlers);
      addEarlyEvent('setup_event_handlers_complete');

      if (!chatrooms.length) {
        this.startSharedConnections();
        return;
      }

      // Register every Kick room before starting optional 7TV work.
      for (const load of this.activeRoomLoads.values()) load.finishCancelled();
      this.cancelEmoteSpans();
      this.clearStageRetries();
      this.chatroomInfoRequests.clear();
      this.roomInfoStartedAt.clear();
      this.startupRoomIds = new Set(chatrooms.map((room) => String(room.id)));
      this.chatrooms = new Map(chatrooms.map((room) => [String(room.id), room]));
      this.pruneEmoteCaches();
      await this.kickRealtime.setRooms(chatrooms);
      if (this.closed) return;
      this.startSharedConnections();
      // Startup may reach this manager before the renderer registers its tracer.
      // Defer the root span, but retain its original start time and early events.
      await waitForRendererTracer();
      if (this.closed) return;
      ensureSpan();

      const prioritizedChatrooms = this.prioritizeChatrooms(chatrooms);
      const parentContext = otelTrace.setSpan(otelContext.active(), span);
      // Emotes need each room's initial 7TV registration and tracing context,
      // not its history or info. Run both queues without making either wait for the other to finish.
      const roomStarts = new Map(prioritizedChatrooms.map((room) => [room, Promise.withResolvers()]));

      span.addEvent('chatroom_batches_start');
      const roomLoading = this.initializeChatrooms(prioritizedChatrooms, parentContext,
        (room, started) => roomStarts.get(room).resolve(started))
        .then((totals) => {
          span.addEvent('chatroom_batches_complete');
          return totals;
        })
        .finally(() => {
          for (const { resolve } of roomStarts.values()) resolve(false);
        });

      span.addEvent('emote_fetching_start');
      const emoteLoading = this.batchFetchEmotes(prioritizedChatrooms, parentContext,
        (room) => roomStarts.get(room).promise)
        .then((totals) => {
          span.addEvent('emote_fetching_complete');
          return totals;
        });

      const [roomResult, emoteResult] = await Promise.allSettled([roomLoading, emoteLoading]);
      if (roomResult.status === 'rejected') throw roomResult.reason;
      if (emoteResult.status === 'rejected') throw emoteResult.reason;
      if (this.closed) return;
      const roomTotals = roomResult.value;
      const emoteTotals = emoteResult.value;

      console.log("[ConnectionManager] Initialization completed successfully");
      span.addEvent('initialization_completed');
      span.setAttributes({
        'chatroom.emote_failure_count': emoteTotals.failureCount,
        'chatroom.emote_cancelled_count': emoteTotals.cancelledCount,
        'chatroom.success_count': roomTotals.successCount,
        'chatroom.partial_count': roomTotals.partialCount,
        'chatroom.failure_count': roomTotals.failureCount,
        'chatroom.cancelled_count': roomTotals.cancelledCount
      });
      if (roomTotals.failureCount > 0) span.setStatus({ code: 2, message: 'chatroom_batches_failed' }); // ERROR
      else if (roomTotals.partialCount > 0) span.setStatus({ code: 2, message: 'chatroom_batches_partial' }); // ERROR
      else if (emoteTotals.failureCount > 0) span.setStatus({ code: 2, message: 'chatroom_emotes_partial' }); // ERROR
      else if (roomTotals.cancelledCount === 0 && emoteTotals.cancelledCount === 0) span.setStatus({ code: 1 }); // SUCCESS
    } catch (error) {
      console.error("[ConnectionManager] Error during initialization:", error);
      ensureSpan().recordException(error);
      span.setStatus({ code: 2, message: error.message }); // ERROR
      throw error;
    } finally {
      this.initializationInProgress = false;
      this.startupRoomIds.clear();
      ensureSpan().end();
    }
  }

  setupEventHandlers(handlers) {
    this.handlerCleanups.forEach((cleanup) => cleanup());
    this.handlerCleanups = [];
    const listen = (target, name, handler) => {
      if (!handler) return;
      target.addEventListener(name, handler);
      this.handlerCleanups.push(() => target.removeEventListener(name, handler));
    };
    listen(this.kickRealtime, "message", handlers.onKickMessage);
    listen(this.kickRealtime, "channel", handlers.onKickChannel);
    listen(this.kickRealtime, "connection-state", handlers.onKickConnectionState);
    listen(this.stvWebSocket, "message", handlers.onStvMessage);
    listen(this.stvWebSocket, "open", handlers.onStvOpen);
    listen(this.stvWebSocket, "connection", handlers.onStvConnection);
  }

  startSharedConnections() {
    // 7TV is optional: neither its readiness nor failure gates Kick receive.
    try {
      this.stvWebSocket.connect();
    } catch (error) {
      console.warn("[ConnectionManager] Unable to start 7TV connection:", error);
    }
  }

  // Loads rooms through a bounded set of rolling slots. Each slot takes the next
  // room in priority order as soon as its previous room settles, so one slow room
  // delays only its own slot. A slot never starts rooms closer than staggerDelay
  // apart, which caps the overall start rate at slots / staggerDelay.
  async initializeChatrooms(chatrooms, parentContext, onRoomStart) {
    const slotCount = Math.min(this.config.maxConcurrentRoomLoads, chatrooms.length);
    const span = tracer.startSpan('connection_manager.chatroom_batches', {
      attributes: {
        'chatroom.total_count': chatrooms.length,
        'chatroom.concurrency': this.config.maxConcurrentRoomLoads,
        'chatroom.stagger_delay_ms': this.config.staggerDelay
      }
    }, parentContext);

    console.log(`[ConnectionManager] Initializing ${chatrooms.length} chatrooms across ${slotCount} rolling slots`);
    span.addEvent('chatroom_batch_processing_start');

    try {
      span.addEvent('chatrooms_prioritized');
      span.setAttribute('chatroom.slot_count', slotCount);

      const totals = { successCount: 0, partialCount: 0, failureCount: 0, cancelledCount: 0 };
      // Visibility can change while startup is running, so each free slot picks the first
      // currently visible queued room and otherwise keeps the initial stable order.
      const pendingRooms = [...chatrooms];
      const takeNextRoom = () => {
        const visible = this.visibleRoomIds();
        const visibleIndex = pendingRooms.findIndex((room) => visible.has(String(room.id)));
        return pendingRooms.splice(visibleIndex === -1 ? 0 : visibleIndex, 1)[0];
      };

      const runSlot = async (slotIndex) => {
        const slotSpan = tracer.startSpan(`connection_manager.chatroom_slot_${slotIndex + 1}`, {
          attributes: { 'slot.index': slotIndex + 1, 'slot.total': slotCount }
        }, otelTrace.setSpan(otelContext.active(), span));
        const slot = { chatroomCount: 0, successCount: 0, partialCount: 0, failureCount: 0, cancelledCount: 0 };

        try {
          // Room spans take the slot span as parent.
          const roomParentContext = otelTrace.setSpan(otelContext.active(), slotSpan);
          while (pendingRooms.length) {
            const room = takeNextRoom();
            slot.chatroomCount++;
            if (!this.isActiveRoom(room)) {
              onRoomStart?.(room, false);
              slot.cancelledCount++;
              continue;
            }

            const startedAt = Date.now();
            const loading = this.addChatroom(room, roomParentContext);
            onRoomStart?.(room, true);
            const [result] = await Promise.allSettled([loading]);
            if (result.status === 'rejected' || result.value === 'failed') slot.failureCount++;
            else if (result.value === 'ready') slot.successCount++;
            else if (result.value === 'partial') slot.partialCount++;
            else if (result.value === 'cancelled') slot.cancelledCount++;

            // Pace the next start of this slot; time the room already took counts toward the delay.
            if (pendingRooms.length && !this.closed) {
              const remaining = this.config.staggerDelay - (Date.now() - startedAt);
              if (remaining > 0) {
                await this.delay(remaining);
                slotSpan.addEvent('stagger_delay_applied');
              }
            }
          }

          slotSpan.setAttributes({
            'slot.chatroom_count': slot.chatroomCount,
            'slot.success_count': slot.successCount,
            'slot.partial_count': slot.partialCount,
            'slot.failure_count': slot.failureCount,
            'slot.cancelled_count': slot.cancelledCount
          });
          if (slot.failureCount > 0) {
            slotSpan.addEvent('slot_had_failures', { failure_count: slot.failureCount });
            slotSpan.setStatus({ code: 2, message: 'chatroom_slot_failed' }); // ERROR
          } else if (slot.partialCount > 0) {
            slotSpan.addEvent('slot_had_partial_rooms', { partial_count: slot.partialCount });
            slotSpan.setStatus({ code: 2, message: 'chatroom_slot_partial' }); // ERROR
          } else if (slot.cancelledCount === 0) slotSpan.setStatus({ code: 1 }); // SUCCESS
        } catch (error) {
          slotSpan.recordException(error);
          slotSpan.setStatus({ code: 2, message: error.message }); // ERROR
          throw error;
        } finally {
          totals.successCount += slot.successCount;
          totals.partialCount += slot.partialCount;
          totals.failureCount += slot.failureCount;
          totals.cancelledCount += slot.cancelledCount;
          slotSpan.end();
        }
      };

      const slotResults = await Promise.allSettled(Array.from({ length: slotCount }, (_, index) => runSlot(index)));
      const rejected = slotResults.find((result) => result.status === 'rejected');
      if (rejected) throw rejected.reason;

      console.log("[ConnectionManager] All chatrooms initialized");
      span.addEvent('all_chatrooms_initialized');
      span.setAttributes({
        'chatroom.success_count': totals.successCount,
        'chatroom.partial_count': totals.partialCount,
        'chatroom.failure_count': totals.failureCount,
        'chatroom.cancelled_count': totals.cancelledCount
      });
      if (totals.failureCount > 0) span.setStatus({ code: 2, message: 'chatroom_batches_failed' }); // ERROR
      else if (totals.partialCount > 0) span.setStatus({ code: 2, message: 'chatroom_batches_partial' }); // ERROR
      else if (totals.cancelledCount === 0) span.setStatus({ code: 1 }); // SUCCESS
      return totals;
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: 2, message: error.message }); // ERROR
      throw error;
    } finally {
      span.end();
    }
  }

  async addChatroom(chatroom, parentContext) {
    if (this.closed || !isKickRoom(chatroom)) return;
    const previousRoom = this.chatrooms.get(String(chatroom.id));
    if (previousRoom && previousRoom !== chatroom) {
      this.activeRoomLoads.get(previousRoom)?.finishCancelled();
      this.cancelEmoteSpans(previousRoom);
    }
    this.chatrooms.set(String(chatroom.id), chatroom);
    if (previousRoom) this.pruneEmoteCaches();
    this.clearStageRetry(String(chatroom.id));
    const kickRegistration = this.kickRealtime.addChatroom(chatroom);

    // Register initial 7TV IDs before yielding; concurrent emote hydration may
    // replace them while Kick IPC is pending and must remain authoritative.
    const channelEmoteSet = Array.isArray(chatroom.channel7TVEmotes)
      ? chatroom.channel7TVEmotes.find(set => set.type === "channel")
      : null;
    const stvId = channelEmoteSet?.user?.id || "0";
    const stvEmoteSetId = channelEmoteSet?.setInfo?.id || "0";

    try {
      if (this.isActiveRoom(chatroom)) {
        this.stvWebSocket.addChatroom(
          chatroom.id,
          chatroom.streamerData.user_id,
          stvId,
          stvEmoteSetId
        );
      }
    } catch (error) {
      console.warn("[ConnectionManager] Unable to add 7TV room:", error);
    }

    const span = tracer.startSpan('connection_manager.add_chatroom', {
      attributes: {
        'chatroom.id': chatroom.id,
        'chatroom.username': chatroom.streamerData?.user?.username,
        'chatroom.slug': chatroom.streamerData?.slug,
        'chatroom.kick_channel_id': chatroom.streamerData.id,
        ...networkAttributes()
      }
    }, parentContext);
    const roomSpanContext = span.spanContext?.();
    if (roomSpanContext) this.roomLoadSpanContexts.set(String(chatroom.id), roomSpanContext);
    else this.roomLoadSpanContexts.delete(String(chatroom.id));
    const remainingStages = new Set(['realtime_registration', 'initial_messages', 'initial_chatroom_info', 'initial_user_info', 'initial_poll_info']);
    const load = {
      finished: false,
      finishCancelled: () => {
        if (load.finished) return;
        for (const stage of remainingStages) recordStageOutcome(span, stage, stage === 'realtime_registration', { result: 'cancelled' });
        span.setAttribute('room_load.outcome', 'cancelled');
        load.finished = true;
        span.end();
        if (this.activeRoomLoads.get(chatroom) === load) this.activeRoomLoads.delete(chatroom);
      },
    };
    this.activeRoomLoads.set(chatroom, load);
    const recordRoomStage = (stage, required, outcome) => {
      if (load.finished) return outcome.result;
      remainingStages.delete(stage);
      return recordStageOutcome(span, stage, required, outcome);
    };
    let registrationFailed = false;

    try {
      try {
        await kickRegistration;
        if (load.finished) return 'cancelled';
      } catch (error) {
        if (load.finished) return 'cancelled';
        registrationFailed = true;
        recordRoomStage('realtime_registration', true, { result: 'failed', failure: { type: stageErrorType(error), status: stageHttpStatus(error) } });
        span.setAttribute('room_load.outcome', 'failed');
        span.setStatus({ code: 2, message: 'realtime_registration_failed' }); // ERROR
        throw error;
      }
      if (!this.isActiveRoom(chatroom)) {
        recordRoomStage('realtime_registration', true, { result: 'cancelled' });
        span.setAttribute('room_load.outcome', 'cancelled');
        return 'cancelled';
      }
      const realtimeState = this.kickRealtime.getConnectionStatus().rooms[String(chatroom.id)]?.state;
      let realtimeFailed = realtimeState === 'failed';
      recordRoomStage('realtime_registration', true, realtimeFailed
        ? { result: 'failed', failure: { type: 'request_failed' } } : { result: 'succeeded' });
      span.addEvent('kick_realtime_room_registered');

      span.setAttributes({
        '7tv.user_id': stvId,
        '7tv.emote_set_id': stvEmoteSetId,
        '7tv.channel_emote_set_found': !!channelEmoteSet
      });

      let failedStages = 0;
      let cancelledStages = 0;
      const failedOptionalStages = new Set();
      const recordOptionalStage = (stage, outcome) => {
        const result = recordRoomStage(stage, false, outcome);
        if (result === 'failed') {
          failedStages += 1;
          failedOptionalStages.add(stage);
        }
        if (result === 'cancelled') cancelledStages += 1;
        return result;
      };
      // History, room info and user/poll data are independent once realtime registration
      // has settled; run them together so one slow or failed stage cannot delay the others.
      const historyStage = (async () => {
        if (!load.finished) span.addEvent('initial_messages_fetch_start');
        const outcome = await this.fetchInitialMessages(chatroom);
        const result = recordOptionalStage('initial_messages', outcome);
        if (result === 'succeeded' && !load.finished) span.addEvent('initial_messages_fetch_complete');
      })();
      const infoStage = (async () => {
        if (!load.finished) span.addEvent('chatroom_info_fetch_start');
        const outcome = await this.fetchInitialChatroomInfo(chatroom);
        const result = recordOptionalStage('initial_chatroom_info', outcome);
        if (result === 'succeeded' && !load.finished) span.addEvent('chatroom_info_fetch_complete');
      })();
      const userAndPollStage = (async () => {
        for (const [stage, outcome] of await this.fetchInitialUserAndPollInfo(chatroom)) {
          recordOptionalStage(stage, outcome);
        }
      })();
      await Promise.all([historyStage, infoStage, userAndPollStage]);
      if (load.finished) return 'cancelled';

      if (this.isActiveRoom(chatroom) && !realtimeFailed
        && this.kickRealtime.getConnectionStatus().rooms[String(chatroom.id)]?.state === 'failed') {
        realtimeFailed = true;
        recordRoomStage('realtime_registration', true, { result: 'failed', failure: { type: 'request_failed' } });
      }
      const outcome = realtimeFailed ? 'failed' : cancelledStages > 0 ? 'cancelled' : failedStages > 0 ? 'partial' : 'ready';
      span.setAttributes({
        'room_load.outcome': outcome,
        'room_load.failed_stage_count': failedStages,
      });
      if (failedOptionalStages.size > 0) this.scheduleStageRetry(chatroom, failedOptionalStages);
      console.log(`[ConnectionManager] Added chatroom ${chatroom.id} (${chatroom.streamerData?.user?.username})`);
      span.addEvent('chatroom_added_successfully');
      if (realtimeFailed) span.setStatus({ code: 2, message: 'realtime_registration_failed' }); // ERROR
      else if (failedStages > 0) span.setStatus({ code: 2, message: 'room_load_partial' }); // ERROR
      else if (outcome === 'ready') span.setStatus({ code: 1 }); // SUCCESS
      return outcome;
    } catch (error) {
      if (load.finished) return 'cancelled';
      if (registrationFailed) throw error;
      console.error(`[ConnectionManager] Error adding chatroom ${chatroom.id}:`, error);
      span.recordException(error);
      span.setStatus({ code: 2, message: error.message }); // ERROR
      return undefined;
    } finally {
      if (!load.finished) {
        if (this.isActiveRoom(chatroom)) {
          const realtimeState = this.kickRealtime.getConnectionStatus().rooms[String(chatroom.id)]?.state;
          if (realtimeState) span.setAttribute('room_load.realtime_state', realtimeState);
        }
        load.finished = true;
        span.end();
        if (this.activeRoomLoads.get(chatroom) === load) this.activeRoomLoads.delete(chatroom);
      }
      this.startupRoomIds.delete(String(chatroom.id));
    }
  }

  async removeChatroom(chatroomId) {
    if (typeof chatroomId === 'string' && chatroomId.startsWith('twitch:')) return;
    this.activeRoomLoads.get(this.chatrooms.get(String(chatroomId)))?.finishCancelled();
    if (this.chatrooms.has(String(chatroomId))) this.cancelEmoteSpans(this.chatrooms.get(String(chatroomId)));
    this.chatrooms.delete(String(chatroomId));
    this.pruneEmoteCaches();
    this.clearStageRetry(String(chatroomId));
    this.roomLoadSpanContexts.delete(String(chatroomId));
    this.chatroomInfoRequests.delete(String(chatroomId));
    this.roomInfoStartedAt.delete(String(chatroomId));
    this.startupRoomIds.delete(String(chatroomId));
    const update = this.kickRealtime.removeChatroom(chatroomId);
    this.stvWebSocket.removeChatroom(chatroomId);
    await update;
    console.log(`[ConnectionManager] Removed chatroom ${chatroomId}`);
  }

  async batchFetchEmotes(chatrooms, parentContext, waitForRoomStart) {
    const span = tracer.startSpan('connection_manager.batch_emote_fetch', {
      attributes: {
        'emote.chatroom_count': chatrooms.length,
        'emote.batch_size': this.config.maxConcurrentEmoteFetches,
        'emote.delay_ms': 100
      }
    }, parentContext);
    const emoteParentContext = otelTrace.setSpan(otelContext.active(), span);
    const totals = { successCount: 0, failureCount: 0, cancelledCount: 0 };
    let stvEmoteScope;

    console.log("[ConnectionManager] Starting batch emote fetching...");
    span.addEvent('batch_emote_fetch_started');

    try {
      // Fetch global 7TV emotes first (cached)
      span.addEvent('global_7tv_emotes_fetch_start');
      await this.fetchGlobalStvEmotes(emoteParentContext);
      span.addEvent('global_7tv_emotes_fetch_complete');

      // Chunk rooms, not running promises, so each batch bounds the number of provider requests.
      span.addEvent('channel_emotes_batch_preparation_start');
      const emoteBatches = this.chunkArray(chatrooms, this.config.maxConcurrentEmoteFetches);
      span.setAttribute('emote.batch_count', emoteBatches.length);
      span.addEvent('channel_emotes_batch_preparation_complete');
      stvEmoteScope = window.app.kick.initialLoad.begin7tvGlobalEmoteScope?.();

      for (let i = 0; i < emoteBatches.length; i++) {
        const batch = emoteBatches[i];
        
        const batchSpan = tracer.startSpan(`connection_manager.emote_batch_${i + 1}`, {
          attributes: {
            'emote.batch.index': i + 1,
            'emote.batch.total': emoteBatches.length,
            'emote.batch.promise_count': batch.length
          }
        }, emoteParentContext);

        try {
          const results = await Promise.allSettled(batch.map(async (room) => {
            if (waitForRoomStart && !(await waitForRoomStart(room))) return { result: 'cancelled' };
            return this.loadRoomEmotes(room, emoteParentContext, stvEmoteScope);
          }));
          
          const successCount = results.filter(r => r.status === 'fulfilled' && r.value.result === 'succeeded').length;
          const failureCount = results.filter(r => r.status === 'rejected' || r.value.result === 'failed').length;
          const cancelledCount = results.filter(r => r.status === 'fulfilled' && r.value.result === 'cancelled').length;
          totals.successCount += successCount;
          totals.failureCount += failureCount;
          totals.cancelledCount += cancelledCount;
          
          batchSpan.setAttributes({
            'emote.batch.success_count': successCount,
            'emote.batch.failure_count': failureCount,
            'emote.batch.cancelled_count': cancelledCount
          });

          if (failureCount > 0) {
            batchSpan.addEvent('emote_batch_had_failures', { failure_count: failureCount });
          }

          // Add delay between batches (except for the last one)
          if (i < emoteBatches.length - 1 && !this.closed) {
            await this.delay(100);
            batchSpan.addEvent('emote_batch_delay_applied');
          }

          if (failureCount > 0) batchSpan.setStatus({ code: 2, message: 'emote_batch_failed' });
          else if (cancelledCount === 0) batchSpan.setStatus({ code: 1 }); // SUCCESS
        } catch (error) {
          batchSpan.recordException(error);
          batchSpan.setStatus({ code: 2, message: error.message }); // ERROR
          throw error;
        } finally {
          batchSpan.end();
        }
      }

      console.log("[ConnectionManager] Batch emote fetching completed");
      span.addEvent('batch_emote_fetch_completed');
      span.setAttributes({
        'emote.success_count': totals.successCount,
        'emote.failure_count': totals.failureCount,
        'emote.cancelled_count': totals.cancelledCount
      });
      if (totals.failureCount > 0) span.setStatus({ code: 2, message: 'emote_fetch_failed' });
      else if (totals.cancelledCount === 0) span.setStatus({ code: 1 }); // SUCCESS
      return totals;
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: 2, message: error.message }); // ERROR
      throw error;
    } finally {
      if (stvEmoteScope !== undefined) window.app.kick.initialLoad.end7tvGlobalEmoteScope?.(stvEmoteScope);
      span.end();
    }
  }

  async fetchGlobalStvEmotes(parentContext) {
    const span = tracer.startSpan('connection_manager.fetch_global_7tv_emotes', {
      attributes: {
        'emote.type': 'global',
        'emote.provider': '7tv',
        'cache.available': !!this.globalStvEmotesCache
      }
    }, parentContext);

    if (this.globalStvEmotesCache) {
      console.log("[ConnectionManager] Using cached global 7TV emotes");
      span.addEvent('cache_hit');
      span.setStatus({ code: 1 }); // SUCCESS
      span.end();
      return this.globalStvEmotesCache;
    }

    try {
      // Fetch global 7TV emotes (implementation would depend on your existing API)
      // This is a placeholder - you'd implement the actual API call
      console.log("[ConnectionManager] Fetching global 7TV emotes...");
      span.addEvent('api_fetch_start');
      
      // const globalEmotes = await window.app.seventv.getGlobalEmotes();
      // this.globalStvEmotesCache = globalEmotes;
      
      console.log("[ConnectionManager] Global 7TV emotes cached");
      span.addEvent('cache_stored');
      span.setStatus({ code: 1 }); // SUCCESS
    } catch (error) {
      console.error("[ConnectionManager] Error fetching global 7TV emotes:", error);
      span.recordException(error);
      span.setStatus({ code: 2, message: error.message }); // ERROR
    } finally {
      span.end();
    }
  }

  registerEmoteSpan(chatroom, span, stage) {
    let entries = this.activeEmoteLoads.get(chatroom);
    if (!entries) {
      entries = new Set();
      this.activeEmoteLoads.set(chatroom, entries);
    }
    const entry = {
      finished: false,
      cancelled: false,
      record: (outcome) => {
        if (!entry.finished) recordStageOutcome(span, stage, false, outcome);
      },
      end: () => {
        if (entry.finished) return;
        entry.finished = true;
        span.end();
        entries.delete(entry);
        if (!entries.size) this.activeEmoteLoads.delete(chatroom);
      },
      finishCancelled: () => {
        if (entry.finished) return;
        entry.cancelled = true;
        entry.record({ result: 'cancelled' });
        entry.end();
      },
    };
    entries.add(entry);
    return entry;
  }

  cancelEmoteSpans(chatroom) {
    const groups = chatroom ? [this.activeEmoteLoads.get(chatroom)] : this.activeEmoteLoads.values();
    for (const entries of groups) {
      if (entries) for (const entry of entries) entry.finishCancelled();
    }
  }

  // Emote caches are owned by the active rooms that use them: every active room
  // with the same slug (Kick) or user id (7TV) shares the key. Drop entries left
  // without an owner so closed rooms do not stay cached.
  pruneEmoteCaches() {
    const activeSlugs = new Set();
    const activeUserIds = new Set();
    for (const room of this.chatrooms.values()) {
      activeSlugs.add(`${room.streamerData?.slug}`);
      const userId = room.streamerData?.user_id;
      if (userId) activeUserIds.add(`${userId}`);
    }
    for (const key of this.emoteCache.keys()) {
      if (!activeSlugs.has(key)) this.emoteCache.delete(key);
    }
    for (const key of this.channelStvEmoteCache.keys()) {
      if (!activeUserIds.has(key)) this.channelStvEmoteCache.delete(key);
    }
  }

  async fetchChatroomEmotes(chatroom, parentContext) {
    return (await this.loadRoomEmotes(chatroom, parentContext)).value;
  }

  // A room's emotes load once; a failed load (Kick or 7TV) joins the room's stage retry.
  async loadRoomEmotes(chatroom, parentContext, stvEmoteScope) {
    const outcome = await this.fetchChatroomEmotesOutcome(chatroom, parentContext, stvEmoteScope);
    if (outcome.result === 'failed') this.scheduleStageRetry(chatroom, ['initial_emotes']);
    return outcome;
  }

  async fetchChatroomEmotesOutcome(chatroom, parentContext, stvEmoteScope) {
    if (!this.isActiveRoom(chatroom)) return { value: null, result: 'cancelled' };
    const cacheKey = `${chatroom.streamerData?.slug}`;
    const retainedContext = this.roomLoadSpanContexts.get(String(chatroom.id));
    
    const span = tracer.startSpan('connection_manager.fetch_chatroom_emotes', {
      attributes: {
        'emote.type': 'channel',
        'emote.provider': 'kick',
        'chatroom.id': chatroom.id,
        'chatroom.slug': chatroom.streamerData?.slug,
        'chatroom.username': chatroom.streamerData?.user?.username,
        'cache.key': cacheKey,
        'cache.available': this.emoteCache.has(cacheKey)
      },
      ...(retainedContext ? { links: [{ context: retainedContext }] } : {})
    }, parentContext);
    const load = this.registerEmoteSpan(chatroom, span, 'initial_emotes');
    const channelParentContext = otelTrace.setSpan(otelContext.active(), span);

    if (this.emoteCache.has(cacheKey)) {
      console.log(`[ConnectionManager] Using cached emotes for ${chatroom.streamerData?.user?.username}`);
      span.addEvent('cache_hit');
      load.record({ result: 'succeeded' });
      span.setStatus({ code: 1 }); // SUCCESS
      load.end();

      const cachedEmotes = this.emoteCache.get(cacheKey);
      const channelOutcome = await this.fetchChannel7TVEmotesOutcome(chatroom, channelParentContext, stvEmoteScope);
      if (this.isActiveRoom(chatroom)) {
        this.storeCallbacks?.setKickEmotes?.(chatroom.id, cachedEmotes);
      }
      return { value: cachedEmotes, result: channelOutcome.result, failure: channelOutcome.failure };
    }

    try {
      console.log(`[ConnectionManager] Fetching emotes for ${chatroom.streamerData?.user?.username}`);
      span.addEvent('api_fetch_start');

      // Kick and 7TV emote sets are independent; fetch both together and let the
      // 7TV read apply when it arrives, even if the Kick read fails.
      const channelPromise = this.fetchChannel7TVEmotesOutcome(chatroom, channelParentContext, stvEmoteScope);
      channelPromise.catch(() => {});
      const settled = await window.app.kick.initialLoad.channelEmotes(chatroom.streamerData?.slug);
      if (!this.isActiveRoom(chatroom)) {
        load.record({ result: 'cancelled' });
        return { value: null, result: 'cancelled' };
      }
      if (!settled.ok) {
        const { type, status } = settled.failure;
        console.error(`[ConnectionManager] Error fetching emotes for ${chatroom.streamerData?.user?.username}:`, {
          type, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
        });
        // Drop the cached 7TV list so the retry fetches it again instead of
        // replaying a list a live update may have superseded.
        this.channelStvEmoteCache.delete(`${chatroom.streamerData.user_id}`);
        load.record({ result: 'failed', failure: settled.failure });
        span.setStatus({ code: 2, message: 'initial_emotes_failed' });
        return { value: null, result: 'failed', failure: settled.failure };
      }
      const kickEmotes = settled.value;
      span.addEvent('api_fetch_complete');

      // Cache the result
      this.emoteCache.set(cacheKey, kickEmotes);
      span.addEvent('cache_stored');
      
      span.setAttributes({
        'emote.count': Array.isArray(kickEmotes) ? kickEmotes.length : 0
      });
      load.record({ result: 'succeeded' });

      const channelOutcome = await channelPromise;
      if (this.isActiveRoom(chatroom)) {
        this.storeCallbacks?.setKickEmotes?.(chatroom.id, kickEmotes);
      }
      if (!load.finished) span.setStatus({ code: 1 }); // SUCCESS

      return { value: kickEmotes, result: channelOutcome.result, failure: channelOutcome.failure };
    } catch (error) {
      if (load.finished) return { value: null, result: 'cancelled' };
      console.error(`[ConnectionManager] Error fetching emotes for ${chatroom.streamerData?.user?.username}:`, error);
      const result = this.isActiveRoom(chatroom) ? 'failed' : 'cancelled';
      load.record({ result, failure: { type: 'request_failed' } });
      span.recordException(error);
      span.setStatus({ code: 2, message: error.message }); // ERROR
      return { value: null, result, failure: { type: 'request_failed' } };
    } finally {
      load.end();
    }
  }

  async fetchChannel7TVEmotes(chatroom, parentContext) {
    return (await this.fetchChannel7TVEmotesOutcome(chatroom, parentContext)).value;
  }

  async fetchChannel7TVEmotesOutcome(chatroom, parentContext, stvEmoteScope) {
    if (!this.isActiveRoom(chatroom) || !chatroom?.streamerData?.user_id) {
      return { value: null, result: 'cancelled' };
    }

    const cacheKey = `${chatroom.streamerData.user_id}`;

    const span = tracer.startSpan('connection_manager.fetch_channel_7tv_emotes', {
      attributes: {
        'emote.type': 'channel',
        'emote.provider': '7tv',
        'chatroom.id': chatroom.id,
        'chatroom.slug': chatroom.streamerData?.slug,
        'chatroom.username': chatroom.streamerData?.user?.username,
        'cache.key': cacheKey,
        'cache.available': this.channelStvEmoteCache.has(cacheKey)
      }
    }, parentContext);
    const load = this.registerEmoteSpan(chatroom, span, 'initial_emotes_7tv');

    const useCached = this.channelStvEmoteCache.has(cacheKey);
    if (useCached) {
      span.addEvent('cache_hit');
      const cached = this.channelStvEmoteCache.get(cacheKey) || [];
      this.storeCallbacks?.updateChannel7TVEmotes?.(chatroom.id, cached);
      this.syncSharedStvChatroom(chatroom, cached);
      load.record({ result: 'succeeded' });
      if (!load.finished) span.setStatus({ code: 1 });
      load.end();
      return { value: cached, result: load.cancelled ? 'cancelled' : 'succeeded' };
    }

    try {
      span.addEvent('api_fetch_start');
      const settled = await window.app.kick.initialLoad.channel7tvEmotes(chatroom.streamerData.user_id, stvEmoteScope);
      if (!this.isActiveRoom(chatroom)) {
        load.record({ result: 'cancelled' });
        return { value: null, result: 'cancelled' };
      }
      if (!settled.ok) {
        const { type, status } = settled.failure;
        console.error(`[ConnectionManager] Error fetching 7TV emotes for ${chatroom.streamerData?.user?.username}:`, {
          type, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
        });
        load.record({ result: 'failed', failure: settled.failure });
        span.setStatus({ code: 2, message: 'initial_emotes_7tv_failed' });
        if (!settled.value) return { value: null, result: 'failed', failure: settled.failure };
      }
      const channel7TVEmotes = settled.value;
      span.addEvent('api_fetch_complete');

      if (settled.ok) {
        this.channelStvEmoteCache.set(cacheKey, channel7TVEmotes);
        span.addEvent('cache_stored');
      }
      // A failed read still carries the global emotes; they help an empty room but must not replace saved ones.
      if (settled.ok || (channel7TVEmotes.length && !chatroom.channel7TVEmotes?.length)) {
        this.storeCallbacks?.updateChannel7TVEmotes?.(chatroom.id, channel7TVEmotes);
        this.syncSharedStvChatroom(chatroom, channel7TVEmotes);
        span.setAttributes({
          'emote.count': Array.isArray(channel7TVEmotes)
            ? channel7TVEmotes.reduce((count, set) => count + (Array.isArray(set?.emotes) ? set.emotes.length : 0), 0)
            : 0,
        });
      }

      if (settled.ok && !load.finished) {
        load.record({ result: 'succeeded' });
        span.setStatus({ code: 1 });
      }
      return {
        value: channel7TVEmotes,
        result: load.cancelled ? 'cancelled' : settled.ok ? 'succeeded' : 'failed',
        ...(settled.ok ? {} : { failure: settled.failure }),
      };
    } catch (error) {
      if (load.finished) return { value: null, result: 'cancelled' };
      console.error(`[ConnectionManager] Error fetching 7TV emotes for ${chatroom.streamerData?.user?.username}:`, error);
      const result = this.isActiveRoom(chatroom) ? 'failed' : 'cancelled';
      load.record({ result, failure: { type: 'request_failed' } });
      span.recordException(error);
      span.setStatus({ code: 2, message: error.message });
      return { value: null, result, failure: { type: 'request_failed' } };
    } finally {
      load.end();
    }
  }

  syncTwitchStvRooms(rooms) {
    for (const [id, room] of rooms) {
      const current = this.twitchStvRooms.get(id);
      if (current?.setId === room.setId) continue;
      this.stvWebSocket.updateChatroom(id, room.broadcasterId, "0", room.setId, "twitch");
    }
    for (const id of this.twitchStvRooms.keys()) {
      if (!rooms.has(id)) this.stvWebSocket.removeChatroom(id);
    }
    this.twitchStvRooms = rooms;
  }

  syncSharedStvChatroom(chatroom, channel7TVEmotes) {
    if (!this.isActiveRoom(chatroom) || !Array.isArray(channel7TVEmotes)) {
      return;
    }

    const channelSet = channel7TVEmotes.find((set) => set?.type === 'channel');
    const stvId = channelSet?.user?.id || '0';
    const stvEmoteSetId = channelSet?.setInfo?.id || '0';

    // console.log(`[ConnectionManager] Syncing 7TV chatroom ${chatroom.id} with emote set ID: ${stvEmoteSetId}`);

    this.stvWebSocket.updateChatroom(
      chatroom.id,
      chatroom.streamerData?.user_id,
      stvId,
      stvEmoteSetId,
    );
  }

  visibleRoomIds() {
    const ids = this.storeCallbacks?.getVisibleRoomIds?.();
    return new Set(Array.from(ids || [], (id) => String(id)));
  }

  prioritizeChatrooms(chatrooms) {
    const visible = this.visibleRoomIds();
    const priority = (room) => {
      if (visible.has(String(room.id))) return 0;
      return room.isStreamerLive ? 1 : 2;
    };
    return chatrooms.sort((a, b) => priority(a) - priority(b));
  }

  chunkArray(array, size) {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
      chunks.push(array.slice(i, i + size));
    }
    return chunks;
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Status methods
  getConnectionStatus() {
    return {
      kick: this.kickRealtime.getConnectionStatus(),
      stv: {
        state: this.stvWebSocket.getConnectionState(),
        chatrooms: this.stvWebSocket.getChatroomCount(),
        events: this.stvWebSocket.getSubscribedEventCount(),
      },
      emoteCache: {
        size: this.emoteCache.size,
        globalCached: !!this.globalStvEmotesCache,
      },
    };
  }

  // Fetch initial messages for a chatroom
  async fetchInitialMessages(chatroom) {
    if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
    let phase = 'request';
    try {
      const settled = await window.app.kick.initialLoad.messages(chatroom.streamerData.id);
      if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
      if (!settled.ok) {
        const { type, status } = settled.failure;
        console.error(`[ConnectionManager] Error fetching initial messages for chatroom ${chatroom.id}:`, {
          type, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
        });
        return { result: 'failed', failure: settled.failure };
      }
      const response = settled.value;
      phase = 'ingest';

      if (!response?.data?.data) {
        console.log(`[ConnectionManager] No initial messages data for chatroom ${chatroom.id}`);
        return { result: 'succeeded', responseShape: 'missing_data', ingest: 'not_attempted' };
      }

      const data = response.data.data;

      // Use callbacks to avoid circular imports
      if (this.storeCallbacks) {
        // Handle initial pinned message
        if (data?.pinned_message) {
          this.storeCallbacks.handlePinnedMessageCreated?.(chatroom.id, data.pinned_message);
        } else {
          this.storeCallbacks.handlePinnedMessageDeleted?.(chatroom.id);
        }

        // Add initial messages to the chatroom
        if (data?.messages) {
          this.storeCallbacks.addInitialChatroomMessages?.(chatroom.id, data.messages.reverse());
          console.log(`[ConnectionManager] Loaded ${data.messages.length} initial messages for chatroom ${chatroom.id}`);
        }
      }
      return {
        result: 'succeeded',
        responseShape: Array.isArray(data.messages) ? 'messages_array' : 'missing_messages',
        ...(Array.isArray(data.messages) ? { messageCount: data.messages.length } : {}),
        ingest: typeof this.storeCallbacks?.addInitialChatroomMessages === 'function' && Array.isArray(data.messages)
          ? 'applied' : 'not_attempted',
      };
    } catch (error) {
      console.error(`[ConnectionManager] Error fetching initial messages for chatroom ${chatroom.id}:`, error);
      return this.isActiveRoom(chatroom)
        ? { result: 'failed', failure: { type: phase === 'ingest' ? 'ingest_failed' : 'request_failed' } }
        : { result: 'cancelled' };
    }
  }

  // The connect refresh catches mode/live changes between the last info read and the
  // subscription becoming ready. Skip it only while the info read has not begun yet
  // (startup owns the room and will fetch it), or when the read started just before
  // connect. A drop drops the pending read and its start time, so a reconnect after
  // one always fetches again.
  refreshRoomInfoOnConnect(chatroom) {
    if (!this.isActiveRoom(chatroom)) return;
    const key = String(chatroom.id);
    if (this.startupRoomIds.has(key)) return;
    const startedAt = this.roomInfoStartedAt.get(key);
    if (startedAt !== undefined && Date.now() - startedAt < ROOM_INFO_CONNECT_FRESH_WINDOW_MS) return;
    return this.fetchInitialChatroomInfo(chatroom);
  }

  noteRealtimeDisconnected(chatroomId) {
    if (chatroomId == null) return;
    const key = String(chatroomId);
    const pending = this.chatroomInfoRequests.get(key);
    if (pending) pending.dropped = true;
    this.roomInfoStartedAt.delete(key);
  }

  // Fetch initial chatroom info (including livestream status). Concurrent callers for
  // the same room share one in-flight request.
  async fetchInitialChatroomInfo(chatroom) {
    if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
    const key = String(chatroom.id);
    const pending = this.chatroomInfoRequests.get(key);
    // A read from before a drop may miss what changed meanwhile: start a new one instead of joining it.
    if (pending?.chatroom === chatroom && !pending.dropped) return pending.promise;
    this.roomInfoStartedAt.set(key, Date.now());
    // The room leaves startup ownership once its read begins; the fresh window
    // above then handles a connect refresh racing this same read.
    this.startupRoomIds.delete(key);
    const request = { chatroom, dropped: false };
    request.promise = this.fetchInitialChatroomInfoUnshared(chatroom, request).finally(() => {
      if (this.chatroomInfoRequests.get(key) === request) this.chatroomInfoRequests.delete(key);
    });
    this.chatroomInfoRequests.set(key, request);
    return request.promise;
  }

  async fetchInitialChatroomInfoUnshared(chatroom, request) {
    if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
    try {
      const settled = await window.app.kick.initialLoad.chatroomInfo(chatroom.streamerData.slug);
      if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
      // A newer read replaced this one; its answer wins even if it arrived first.
      if (this.chatroomInfoRequests.get(String(chatroom.id)) !== request) return { result: 'cancelled' };
      if (!settled.ok) {
        const { type, status } = settled.failure;
        console.error(`[ConnectionManager] Error fetching initial chatroom info for chatroom ${chatroom.id}:`, {
          type, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
        });
        return { result: 'failed', failure: settled.failure };
      }
      const chatroomData = settled.value;

      if (!chatroomData) {
        return { result: 'succeeded' };
      }

      // Use callbacks to avoid circular imports
      if (this.storeCallbacks) {
        this.storeCallbacks.setInitialChatroomInfo?.(chatroom.id, chatroomData);
        if (chatroomData?.chatroom) {
          this.storeCallbacks.handleChatroomUpdated?.(chatroom.id, chatroomData.chatroom);
        }
        const isLive = chatroomData?.livestream?.is_live || false;
        this.storeCallbacks.handleStreamStatus?.(chatroom.id, chatroomData, isLive);
      }
      return { result: 'succeeded' };
    } catch (error) {
      console.error(`[ConnectionManager] Error fetching initial chatroom info for chatroom ${chatroom.id}:`, error);
      return this.isActiveRoom(chatroom) ? { result: 'failed', failure: { type: 'request_failed' } } : { result: 'cancelled' };
    }
  }

  isActiveRoom(chatroom) {
    return !this.closed && isKickRoom(chatroom) && this.chatrooms.get(String(chatroom.id)) === chatroom;
  }

  async fetchInitialUserAndPollInfo(chatroom) {
    const stages = ['initial_user_info', 'initial_poll_info'];
    if (!this.isActiveRoom(chatroom)) return stages.map((stage) => [stage, { result: 'cancelled' }]);
    const results = await Promise.all([
      (async () => {
        const settled = await window.app.kick.initialLoad.selfChatroomInfo(chatroom.streamerData.slug);
        if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
        if (!settled.ok) return { result: 'failed', failure: settled.failure };
        if (settled.value?.data) {
          this.storeCallbacks?.setUserChatroomInfo?.(chatroom.id, settled.value.data);
        }
        return { result: 'succeeded' };
      })(),
      (async () => {
        const settled = await window.app.kick.initialLoad.pollInfo(chatroom.streamerData.slug);
        if (!this.isActiveRoom(chatroom)) return { result: 'cancelled' };
        if (!settled.ok) return { result: 'failed', failure: settled.failure };
        const response = settled.value;
        if (response?.data?.status?.code === 404) {
          this.storeCallbacks?.handlePollDelete?.(chatroom.id);
        } else if (response?.data?.status?.code === 200) {
          this.storeCallbacks?.handlePollUpdate?.(chatroom.id, response.data.data?.poll);
        }
        return { result: 'succeeded' };
      })(),
    ].map(async (request) => {
      try {
        return await request;
      } catch {
        return this.isActiveRoom(chatroom)
          ? { result: 'failed', failure: { type: 'request_failed' } } : { result: 'cancelled' };
      }
    }));
    return stages.map((stage, index) => [stage, results[index]]);
  }

  // Initial-load stages run once per room load; retry the failed ones so a transient
  // failure does not leave the room without history, chat-mode info or emotes until restart.
  // A stage that fails while a retry of the same room load is pending joins that retry. Abandoned stages wait for
  // the `online` event, or join the next retry of the same room load.
  scheduleStageRetry(chatroom, stages, attempt = 0) {
    if (!this.isActiveRoom(chatroom)) return;
    const key = String(chatroom.id);
    const pending = this.stageRetryTimers.get(key);
    if (pending?.chatroom === chatroom) {
      for (const stage of stages) pending.stages.add(stage);
      return;
    }
    const retrying = new Set(stages);
    const abandoned = this.abandonedStageRetries.get(key);
    if (abandoned?.chatroom === chatroom) for (const stage of abandoned.stages) retrying.add(stage);
    this.clearStageRetry(key);
    const delay = this.config.stageRetryDelays[attempt];
    if (delay === undefined) {
      console.warn(`[ConnectionManager] Giving up on initial load stages for chatroom ${chatroom.id}:`, [...stages]);
      this.abandonedStageRetries.set(key, { chatroom, stages: retrying });
      const retainedContext = this.roomLoadSpanContexts.get(key);
      const span = tracer.startSpan('connection_manager.room_load_retry_exhausted', {
        attributes: {
          'chatroom.id': chatroom.id,
          'chatroom.slug': chatroom.streamerData?.slug,
          'room_load.failed_stages': [...stages],
          'room_load.retry_attempts': attempt,
          ...networkAttributes(),
        },
        ...(retainedContext ? { links: [{ context: retainedContext }] } : {}),
      });
      span.setStatus({ code: 2, message: 'room_load_retry_exhausted' }); // ERROR
      span.end();
      return;
    }
    const retry = { chatroom, stages: retrying };
    retry.timer = setTimeout(() => {
      this.stageRetryTimers.delete(key);
      void this.retryStages(chatroom, retry.stages, attempt);
    }, delay);
    this.stageRetryTimers.set(key, retry);
  }

  clearStageRetry(key) {
    clearTimeout(this.stageRetryTimers.get(key)?.timer);
    this.stageRetryTimers.delete(key);
    this.abandonedStageRetries.delete(key);
  }

  clearStageRetries() {
    for (const key of [...this.stageRetryTimers.keys(), ...this.abandonedStageRetries.keys()]) this.clearStageRetry(key);
  }

  // Attempt -1 restarts the backoff, so a retry that fails again waits the first delay.
  retryStagesNow() {
    const retries = [...this.stageRetryTimers.values(), ...this.abandonedStageRetries.values()];
    this.clearStageRetries();
    for (const { chatroom, stages } of retries) void this.retryStages(chatroom, stages, -1);
  }

  async retryStages(chatroom, stages, attempt) {
    if (!this.isActiveRoom(chatroom)) return;
    const retainedContext = this.roomLoadSpanContexts.get(String(chatroom.id));
    const span = tracer.startSpan('connection_manager.retry_room_stages', {
      attributes: {
        'chatroom.id': chatroom.id,
        'chatroom.slug': chatroom.streamerData?.slug,
        'room_load.retry_attempt': attempt + 1,
        ...networkAttributes(),
      },
      ...(retainedContext ? { links: [{ context: retainedContext }] } : {}),
    });
    const remaining = new Set();
    try {
      const results = [];
      if (stages.has('initial_messages')) results.push(['initial_messages', await this.fetchInitialMessages(chatroom)]);
      if (stages.has('initial_chatroom_info')) results.push(['initial_chatroom_info', await this.fetchInitialChatroomInfo(chatroom)]);
      if (stages.has('initial_user_info') || stages.has('initial_poll_info')) {
        for (const entry of await this.fetchInitialUserAndPollInfo(chatroom)) {
          if (stages.has(entry[0])) results.push(entry);
        }
      }
      if (stages.has('initial_emotes')) {
        const { result, failure } = await this.fetchChatroomEmotesOutcome(chatroom, otelTrace.setSpan(otelContext.active(), span));
        results.push(['initial_emotes', { result, failure }]);
      }
      for (const [stage, outcome] of results) {
        if (recordStageOutcome(span, stage, false, outcome) === 'failed') remaining.add(stage);
      }
      span.setAttribute('room_load.failed_stage_count', remaining.size);
      if (remaining.size > 0) span.setStatus({ code: 2, message: 'room_load_retry_partial' }); // ERROR
      else if (this.isActiveRoom(chatroom)) span.setStatus({ code: 1 }); // SUCCESS
    } finally {
      span.end();
    }
    if (remaining.size > 0) this.scheduleStageRetry(chatroom, remaining, attempt + 1);
  }

  // Cleanup method
  cleanup() {
    console.log("[ConnectionManager] Cleaning up connections...");
    for (const load of this.activeRoomLoads.values()) load.finishCancelled();
    this.clearStageRetries();
    globalThis.window?.removeEventListener?.('online', this.onNetworkOnline);
    this.cancelEmoteSpans();
    this.closed = true;
    this.chatrooms.clear();
    this.roomLoadSpanContexts.clear();
    this.chatroomInfoRequests.clear();
    this.roomInfoStartedAt.clear();
    this.startupRoomIds.clear();
    this.handlerCleanups.forEach((cleanup) => cleanup());
    this.handlerCleanups = [];
    this.kickRealtime.close();
    this.stvWebSocket.close();
    this.twitchStvRooms.clear();
    this.emoteCache.clear();
    this.channelStvEmoteCache.clear();
    this.storeCallbacks = null;
    this.globalStvEmotesCache = null;
    this.initializationInProgress = false;
  }
}

export default ConnectionManager;

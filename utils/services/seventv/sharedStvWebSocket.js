// This shared websocket class optimizes 7TV connections by using a single WebSocket for all chatrooms
// Original websocket class originally made by https://github.com/Fiszh and edited by ftk789 and Drkness

// Constants for ID validation
const INVALID_7TV_NULL_ID = "00000000000000000000000000"; // Known 7TV null ID pattern

// OpenTelemetry instrumentation
let tracer;
try {
  const { trace } = require('@opentelemetry/api');
  tracer = trace.getTracer('kicktalk-shared-7tv-websocket', '1.0.0');
} catch (e) {
  // Fallback if OpenTelemetry not available
  tracer = {
    startSpan: (name, options) => ({ 
      end: () => {}, 
      setStatus: () => {}, 
      recordException: () => {},
      addEvent: () => {},
      setAttribute: () => {},
      setAttributes: () => {}
    })
  };
}

class SharedStvWebSocket extends EventTarget {
  constructor() {
    super();
    this.startDelay = 1000;
    this.maxRetrySteps = 5;
    this.reconnectAttempts = 0;
    this.chat = null;
    this.shouldReconnect = true;
    this.connectionState = 'disconnected'; // disconnected, connecting, connected
    this.chatrooms = new Map(); // Map of chatroomId -> channel data
    this.subscribedEvents = new Set(); // Track subscribed events
    this.userEventSubscribed = false; // Track global user events
    this.connectionSpan = null; // Track current connection span
    this.recoveryAttempts = 0; // Actual scheduled shared-socket retries, independent of the backoff step.
  }

  addChatroom(chatroomId, channelKickID, stvId = "0", stvEmoteSetId = "0") {
    this.chatrooms.set(chatroomId, {
      channelKickID: String(channelKickID),
      stvId,
      stvEmoteSetId,
    });

    // If we're already connected, subscribe to this chatroom's events
    if (this.connectionState === 'connected') {
      this.subscribeToChatroomEvents(chatroomId);
    }
  }

  removeChatroom(chatroomId) {
    const chatroomData = this.chatrooms.get(chatroomId);
    if (chatroomData && this.connectionState === 'connected') {
      this.unsubscribeFromChatroomEvents(chatroomId);
    }
    this.chatrooms.delete(chatroomId);

    // If no more chatrooms, close the connection
    if (this.chatrooms.size === 0) {
      this.close();
    }
  }

  updateChatroom(chatroomId, channelKickID, stvId = "0", stvEmoteSetId = "0") {
    const existingData = this.chatrooms.get(chatroomId);

    if (process.env.NODE_ENV === 'development') {
      console.log(`[Shared7TV]: updateChatroom called for ${chatroomId} with emote set ID: ${stvEmoteSetId}`);
    }

    if (!existingData) {
      // If chatroom doesn't exist, just add it
      if (process.env.NODE_ENV === 'development') {
        console.log(`[Shared7TV]: No existing data found, adding new chatroom ${chatroomId}`);
      }
      this.addChatroom(chatroomId, channelKickID, stvId, stvEmoteSetId);
      return;
    }

    // Check if emote set ID has changed
    const oldStvEmoteSetId = existingData.stvEmoteSetId;
    const hasEmoteSetChanged = oldStvEmoteSetId !== stvEmoteSetId;

    if (process.env.NODE_ENV === 'development') {
      console.log(`[Shared7TV]: Chatroom ${chatroomId} emote set ID change: ${oldStvEmoteSetId} → ${stvEmoteSetId} (changed: ${hasEmoteSetChanged})`);
    }

    // Update chatroom data
    this.chatrooms.set(chatroomId, {
      channelKickID: String(channelKickID),
      stvId,
      stvEmoteSetId,
    });

    if (this.connectionState === 'connected' && hasEmoteSetChanged) {
      // Unsubscribe from old emote set events if we had a valid one
      if (oldStvEmoteSetId && oldStvEmoteSetId !== "0" && oldStvEmoteSetId !== INVALID_7TV_NULL_ID) {
        const oldEventKey = `emote_set.*:${oldStvEmoteSetId}`;
        if (this.subscribedEvents.has(oldEventKey)) {
          console.log(`[Shared7TV]: Unsubscribing from old emote set events for chatroom ${chatroomId}: ${oldStvEmoteSetId}`);
          // Send unsubscribe message
          const unsubscribeMessage = {
            op: 36, // UNSUBSCRIBE
            t: Date.now(),
            d: {
              type: "emote_set.*",
              condition: { object_id: oldStvEmoteSetId },
            },
          };
          if (this.chat && this.chat.readyState === WebSocket.OPEN) {
            this.chat.send(JSON.stringify(unsubscribeMessage));
          }
          this.subscribedEvents.delete(oldEventKey);
        }
      }

      // Subscribe to new emote set events
      console.log(`[Shared7TV]: Subscribing to new emote set events for chatroom ${chatroomId}`);
      this.subscribeToChatroomEvents(chatroomId);
    }
  }

  connect() {
    if (!this.shouldReconnect) {
      console.log(`[Shared7TV]: Not connecting to WebSocket - reconnect disabled`);
      return;
    }

    if (this.connectionState === 'connecting' || this.connectionState === 'connected') {
      console.log("[Shared7TV]: Already connecting/connected");
      return;
    }

    // Start OpenTelemetry span for 7TV WebSocket connection
    this.connectionSpan = tracer.startSpan('seventv_websocket_connection', {
      attributes: {
        'websocket.url': 'wss://events.7tv.io/v3',
        'websocket.protocol': '7tv-events',
        'websocket.type': 'pooled_shared',
        'connection.chatroom_count': this.chatrooms.size,
        'connection.attempt': this.reconnectAttempts + 1,
        'connection.max_attempts': this.maxRetrySteps,
        'seventv.app': 'kicktalk',
        'seventv.version': '420.69'
      }
    });

    this.connectionState = 'connecting';
    console.log(`[Shared7TV]: Connecting to WebSocket for ${this.chatrooms.size} chatrooms (attempt ${this.reconnectAttempts + 1})`);
    
    this.connectionSpan.addEvent('websocket_connection_started', {
      chatroom_count: this.chatrooms.size,
      connection_state: 'connecting'
    });

    this.chat = new WebSocket("wss://events.7tv.io/v3?app=kicktalk&version=420.69");

    this.chat.onerror = (event) => {
      console.log(`[Shared7TV]: WebSocket error:`, event);
      this.connectionState = 'disconnected';
      this.publishConnectionHealth();
      this.handleConnectionError();

      // Complete the connection span with error
      if (this.connectionSpan) {
        this.connectionSpan.addEvent('websocket_connection_error', {
          error_type: event.type || 'Unknown WebSocket error',
          connection_state: 'disconnected'
        });
        this.connectionSpan.setAttributes({
          'connection.success': false,
          'connection.error': event.type || 'Unknown error',
          'connection.state': 'disconnected'
        });
        this.connectionSpan.recordException(new Error(`7TV WebSocket error: ${event.type || 'Unknown'}`));
        this.connectionSpan.setStatus({ code: 2, message: event.type || 'WebSocket error' }); // ERROR
        this.connectionSpan.end();
        this.connectionSpan = null;
      }

      // Telemetry: record connection error + reconnection intent for all chatrooms
      try {
        for (const [chatroomId] of this.chatrooms) {
          window.app?.telemetry?.recordConnectionError?.(chatroomId, 'stv_ws_error');
          window.app?.telemetry?.recordReconnection?.(chatroomId, 'stv_ws_error');
        }
      } catch (_) {}
    };

    this.chat.onclose = (event) => {
      console.log(`[Shared7TV]: WebSocket closed. Code: ${event.code}`);
      this.connectionState = 'disconnected';
      this.publishConnectionHealth();
      this.subscribedEvents.clear();
      this.userEventSubscribed = false;

      // Complete the connection span if still active
      if (this.connectionSpan) {
        this.connectionSpan.addEvent('websocket_connection_closed', {
          close_code: event.code,
          close_reason: 'socket_close',
          was_clean: event.wasClean,
          connection_state: 'disconnected'
        });
        this.connectionSpan.setAttributes({
          'connection.success': false,
          'connection.close_code': event.code,
          'connection.close_reason': 'socket_close',
          'connection.was_clean': event.wasClean,
          'connection.state': 'disconnected'
        });
        this.connectionSpan.setStatus({ code: 2, message: 'socket_close' }); // ERROR
        this.connectionSpan.end();
        this.connectionSpan = null;
      }

      // Telemetry: record reconnection intent for all chatrooms
      try {
        for (const [chatroomId] of this.chatrooms) {
          if (this.shouldReconnect) {
            window.app?.telemetry?.recordReconnection?.(chatroomId, 'stv_ws_close');
          }
        }
      } catch (_) {}
      
      // Don't reconnect if we're getting persistent Invalid Payload errors
      if (event.code === 1008 && event.reason === "Invalid Payload") {
        console.log(`[Shared7TV]: Invalid Payload error - checking for valid 7TV data before reconnecting`);
        const hasValidData = Array.from(this.chatrooms.values()).some(data =>
          data.stvId && data.stvId !== "0" && data.stvId !== INVALID_7TV_NULL_ID
        );
        if (!hasValidData) {
          console.log(`[Shared7TV]: No valid 7TV data found - stopping reconnection attempts`);
          this.publishRecovery('stopped', { code: event.code, reason: 'invalid_payload', attempt: this.recoveryAttempts });
          this.recoveryAttempts = 0;
          return;
        }
      }
      
      this.handleReconnection();
    };

    this.chat.onopen = async () => {
      console.log(`[Shared7TV]: Connection opened successfully`);
      this.connectionState = 'connected';
      this.publishConnectionHealth();
      if (this.recoveryAttempts > 0) this.publishRecovery('recovered', { attempt: this.recoveryAttempts });
      this.recoveryAttempts = 0;
      this.reconnectAttempts = 0;

      // Complete the connection span successfully
      if (this.connectionSpan) {
        this.connectionSpan.addEvent('websocket_connection_opened', {
          connection_state: 'connected',
          chatroom_count: this.chatrooms.size
        });
        this.connectionSpan.setAttributes({
          'connection.success': true,
          'connection.state': 'connected'
        });
        this.connectionSpan.setStatus({ code: 1 }); // SUCCESS
        this.connectionSpan.end();
        this.connectionSpan = null;
      }


      await this.delay(1000);

      // Subscribe to events for all chatrooms
      console.log(`[Shared7TV]: Starting subscription to events for ${this.chatrooms.size} chatrooms`);
      await this.subscribeToAllEvents();
      console.log(`[Shared7TV]: Completed subscription setup. Subscribed events: ${this.subscribedEvents.size}`);

      // Setup message handler
      this.setupMessageHandler();

      // Dispatch connection event
      this.dispatchEvent(
        new CustomEvent("connection", {
          detail: {
            type: "system",
            content: "connection-success",
            chatrooms: Array.from(this.chatrooms.keys()),
          },
        }),
      );
    };
  }

  handleConnectionError() {
    this.reconnectAttempts++;
    console.log(`[Shared7TV]: Connection error. Attempt ${this.reconnectAttempts}`);
  }

  handleReconnection() {
    if (!this.shouldReconnect) {
      console.log(`[Shared7TV]: Reconnection disabled`);
      return;
    }

    // exponential backoff: start * 2^(step-1)
    // cap at maxRetrySteps, so after step 5 it stays at start * 2^(maxRetrySteps-1)
    const step = Math.min(this.reconnectAttempts, this.maxRetrySteps);
    const delay = this.startDelay * Math.pow(2, step - 1);

    console.log(`[Shared7TV]: Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts + 1})`);
    this.recoveryAttempts += 1;
    this.publishRecovery('retry_scheduled', { attempt: this.recoveryAttempts, delayMs: delay });

    setTimeout(() => {
      this.connect();
    }, delay);
  }

  async subscribeToAllEvents() {
    // Subscribe to user events (only once for all chatrooms)
    await this.subscribeToUserEvents();

    // Subscribe to events for each chatroom
    for (const [chatroomId] of this.chatrooms) {
      await this.subscribeToChatroomEvents(chatroomId);
    }
  }

  async subscribeToChatroomEvents(chatroomId) {
    const chatroomData = this.chatrooms.get(chatroomId);
    if (!chatroomData) {
      console.log(`[Shared7TV]: Chatroom ${chatroomId} not found`);
      return;
    }

    const { channelKickID, stvEmoteSetId } = chatroomData;

    // Validate IDs for specific subscriptions
    const hasValidChannelKickID = channelKickID && channelKickID !== "0" && typeof channelKickID === "string";
    const hasValidEmoteSetId = stvEmoteSetId && stvEmoteSetId !== "0" && stvEmoteSetId !== INVALID_7TV_NULL_ID;
    
    // Subscribe to cosmetic and entitlement events if we have a valid Kick channel ID
    if (hasValidChannelKickID) {
      await this.subscribeToCosmeticEvents(chatroomId, channelKickID);
      await this.subscribeToEntitlementEvents(chatroomId, channelKickID);
    } else {
      console.log(`[Shared7TV]: No valid Kick channel ID for chatroom ${chatroomId} (channelKickID: ${channelKickID}) - skipping cosmetic/entitlement subscriptions`);
    }

    // Subscribe to emote set events only if we have valid emote set ID
    if (hasValidEmoteSetId) {
      await this.subscribeToEmoteSetEvents(chatroomId, stvEmoteSetId);
    } else {
      console.log(`[Shared7TV]: No valid emote set ID for chatroom ${chatroomId} (setId: ${stvEmoteSetId}) - skipping emote set subscription`);
    }
  }

  unsubscribeFromChatroomEvents(chatroomId) {
    // Note: 7TV doesn't have explicit unsubscribe, so we just remove tracking
    // The events will be filtered out in the message handler
    console.log(`[Shared7TV]: Unsubscribing events for chatroom ${chatroomId}`);
  }

  /**
   * Subscribe to user events (global, only once)
   */
  async subscribeToUserEvents() {
    if (this.userEventSubscribed || !this.chat || this.chat.readyState !== WebSocket.OPEN) {
      return;
    }

    // Find any chatroom with a valid 7TV user ID
    const chatroomWithStvId = Array.from(this.chatrooms.values()).find(data => 
      data.stvId && data.stvId !== "0" && data.stvId !== INVALID_7TV_NULL_ID
    );
    if (!chatroomWithStvId) {
      console.log(`[Shared7TV]: No valid 7TV user ID found for user events (skipping subscription)`);
      return;
    }

    const eventKey = `user.*:${chatroomWithStvId.stvId}`;
    if (this.subscribedEvents.has(eventKey)) {
      return;
    }

    const subscribeUserMessage = {
      op: 35,
      t: Date.now(),
      d: {
        type: "user.*",
        condition: { object_id: chatroomWithStvId.stvId },
      },
    };

    this.chat.send(JSON.stringify(subscribeUserMessage));
    this.subscribedEvents.add(eventKey);
    this.userEventSubscribed = true;
    console.log(`[Shared7TV]: Subscribed to user.* events with stvId: ${chatroomWithStvId.stvId}`);
  }

  /**
   * Subscribe to cosmetic events for a specific chatroom
   */
  async subscribeToCosmeticEvents(chatroomId, channelKickID) {
    if (!this.chat || this.chat.readyState !== WebSocket.OPEN) {
      console.log(`[Shared7TV]: Cannot subscribe to cosmetic events - WebSocket not ready`);
      return;
    }

    const eventKey = `cosmetic.*:${channelKickID}`;
    if (this.subscribedEvents.has(eventKey)) {
      return;
    }

    const subscribeAllCosmetics = {
      op: 35,
      t: Date.now(),
      d: {
        type: "cosmetic.*",
        condition: { platform: "KICK", ctx: "channel", id: channelKickID },
      },
    };

    this.chat.send(JSON.stringify(subscribeAllCosmetics));
    this.subscribedEvents.add(eventKey);
    console.log(`[Shared7TV]: Subscribed to cosmetic.* events for chatroom ${chatroomId}`);
  }

  /**
   * Subscribe to entitlement events for a specific chatroom
   */
  async subscribeToEntitlementEvents(chatroomId, channelKickID) {
    if (!this.chat || this.chat.readyState !== WebSocket.OPEN) {
      console.log(`[Shared7TV]: Cannot subscribe to entitlement events - WebSocket not ready`);
      return;
    }

    const eventKey = `entitlement.*:${channelKickID}`;
    if (this.subscribedEvents.has(eventKey)) {
      return;
    }

    const subscribeAllEntitlements = {
      op: 35,
      t: Date.now(),
      d: {
        type: "entitlement.*",
        condition: { platform: "KICK", ctx: "channel", id: channelKickID },
      },
    };

    this.chat.send(JSON.stringify(subscribeAllEntitlements));
    this.subscribedEvents.add(eventKey);
    console.log(`[Shared7TV]: Subscribed to entitlement.* events for chatroom ${chatroomId}`);

    this.dispatchEvent(
      new CustomEvent("open", {
        detail: {
          body: "SUBSCRIBED",
          type: "entitlement.*",
          chatroomId,
        },
      }),
    );
  }

  /**
   * Subscribe to emote set events for a specific chatroom
   */
  async subscribeToEmoteSetEvents(chatroomId, stvEmoteSetId) {
    if (!this.chat || this.chat.readyState !== WebSocket.OPEN) {
      console.log(`[Shared7TV]: Cannot subscribe to emote set events - WebSocket not ready`);
      return;
    }

    // Validate emote set ID
    if (!stvEmoteSetId || stvEmoteSetId === "0" || stvEmoteSetId === INVALID_7TV_NULL_ID) {
      console.log(`[Shared7TV]: Invalid emote set ID "${stvEmoteSetId}" for chatroom ${chatroomId} (skipping subscription)`);
      return;
    }

    const eventKey = `emote_set.*:${stvEmoteSetId}`;
    if (this.subscribedEvents.has(eventKey)) {
      return;
    }

    const subscribeAllEmoteSets = {
      op: 35,
      t: Date.now(),
      d: {
        type: "emote_set.*",
        condition: { object_id: stvEmoteSetId },
      },
    };

    this.chat.send(JSON.stringify(subscribeAllEmoteSets));
    this.subscribedEvents.add(eventKey);
    console.log(`[Shared7TV]: Subscribed to emote_set.* events for chatroom ${chatroomId} with setId: ${stvEmoteSetId}`);
  }

  setupMessageHandler() {
    this.chat.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);

        // Debug: Log raw WebSocket messages (controlled by VITE_DEBUG_7TV_WS flag)
        if (import.meta.env.VITE_DEBUG_7TV_WS === 'true') {
          console.log("[Shared7TV][Debug] Raw WebSocket message:", { op: msg?.op, type: msg?.d?.type, hasBody: !!msg?.d?.body });
        }

        if (!msg?.d?.body) return;

        const { body, type } = msg.d;

        // Debug: Log all incoming events (controlled by VITE_DEBUG_7TV_WS flag)
        if (import.meta.env.VITE_DEBUG_7TV_WS === 'true') {
          console.log("[Shared7TV][Debug] Received event:", { type, bodyPreview: body?.id || body?.object_id || 'no-id' });
        }

        const route = this.resolveEventRoute(type, body);
        const chatroomId = route === null ? null : route.chatroomId;

        // Debug: Log the routing result (controlled by VITE_DEBUG_7TV_WS flag)
        if (import.meta.env.VITE_DEBUG_7TV_WS === 'true') {
          console.log("[Shared7TV][Debug] Event routing result:", { type, chatroomId });
        }

        switch (type) {
          case "user.update":
            this.dispatchEvent(
              new CustomEvent("message", {
                detail: {
                  body,
                  type: "user.update",
                  chatroomId,
                },
              }),
            );
            break;

          case "emote_set.update":
            if (route?.result) this.publishStvRouteAnomaly(route, body.kind);
            // Dispatch once - Zustand global state handles propagation to all rooms
            this.dispatchEvent(
              new CustomEvent("message", {
                detail: {
                  body,
                  type: "emote_set.update",
                  chatroomId,
                  isPersonalEmoteSet: chatroomId === null, // null = personal, specific ID = channel
                },
              }),
            );
            break;

          case "cosmetic.create":
          case "cosmetic.delete":
            this.dispatchEvent(
              new CustomEvent("message", {
                detail: {
                  body,
                  type: type,
                  chatroomId,
                },
              }),
            );
            break;

          case "entitlement.create":
          case "entitlement.delete":
            // Dispatch all entitlement events (kind: 5 = EMOTE_SET, kind: 10 = general entitlements, etc.)
            // ChatProvider will filter by body.object.kind (BADGE, PAINT, EMOTE_SET)
            this.dispatchEvent(
              new CustomEvent("message", {
                detail: {
                  body,
                  type: type, // Use the actual event type (create or delete)
                  chatroomId,
                },
              }),
            );
            break;

          default: {
            // Log unhandled event types to telemetry
            const unhandledSpan = tracer.startSpan('seventv.unhandled_event_type');
            unhandledSpan.setAttributes({
              'event.type': type,
              'event.body_preview': body?.id || body?.object_id || 'no-id',
              'chatroom.id': chatroomId || 'null'
            });
            unhandledSpan.end();
            break;
          }
        }
      } catch (error) {
        console.log("[Shared7TV] Error parsing message:", error);
      }
    };
  }

  resolveEventRoute(type, body) {
    // Try to identify which chatroom this event belongs to
    // This is a best-effort approach since 7TV events don't always include channel context

    // Validate type parameter
    if (typeof type !== 'string' || !type) {
      console.warn("[Shared7TV] resolveEventRoute called with invalid type:", { type, body });
      return null;
    }

    // For user events, broadcast to all chatrooms
    if (type.startsWith("user.")) {
      return null; // null means broadcast to all chatrooms
    }

    // For emote_set events, find chatroom by emote set ID
    if (type.startsWith("emote_set.")) {
      const incomingSetId = body?.id || body?.object_id || body?.emote_set_id || null;
      const emoteSetKind = body?.kind;
      const isUpdate = type === "emote_set.update";

      if (!incomingSetId) {
        console.log("[Shared7TV][Debug] emote_set event missing expected set identifier", { type, body });
        return isUpdate ? { chatroomId: null, result: 'missing_identifier', matchCount: 0 } : null;
      }

      // Check if this is a personal emote set (kind: 3 = PERSONAL)
      // Note: 7TV uses integer discriminants over WebSocket despite Rust enum having no explicit values
      if (emoteSetKind === 3) {
        if (process.env.NODE_ENV === 'development') {
          console.log("[Shared7TV][Debug] Personal emote set update detected", { incomingSetId, kind: emoteSetKind });
        }
        // Personal emote sets: return null (global), Zustand will propagate to all subscribers
        return null;
      }

      // Reduced debug logging for performance
      if (process.env.NODE_ENV === 'development') {
        console.log("[Shared7TV][Debug] Matching emote_set event", { incomingSetId, chatroomCount: this.chatrooms.size, kind: emoteSetKind });
        console.log("[Shared7TV][Debug] Full emote_set event payload:", { type, body });
      }

      let firstChatroomId;
      let matchCount = 0;
      for (const [chatroomId, data] of this.chatrooms) {
        if (data.stvEmoteSetId !== incomingSetId) continue;
        if (matchCount === 0) {
          console.log("[Shared7TV][Debug] Matched emote_set event to chatroom", { chatroomId, incomingSetId });
          if (!isUpdate) return { chatroomId };
          firstChatroomId = chatroomId;
        }
        matchCount++;
      }

      if (matchCount > 1) return { chatroomId: firstChatroomId, result: 'ambiguous_match', matchCount };
      if (matchCount === 1) return { chatroomId: firstChatroomId };

      // Only log unmatched events in development to reduce noise
      if (process.env.NODE_ENV === 'development') {
        console.log("[Shared7TV][Debug] No chatroom match for emote_set event", { incomingSetId, kind: emoteSetKind });
        // Debug: Show all stored emote set IDs
        const storedEmoteSetIds = Array.from(this.chatrooms.entries()).map(([chatroomId, data]) =>
          ({ chatroomId, stvEmoteSetId: data.stvEmoteSetId })
        );
        console.log("[Shared7TV][Debug] Current chatroom emote set IDs:", storedEmoteSetIds);
      }
      return isUpdate ? { chatroomId: null, result: 'unmatched_set', matchCount: 0 } : null;
    }

    // For cosmetic and entitlement events, they should include channel context
    // but if not, we'll broadcast to all chatrooms
    return null;
  }

  publishStvRouteAnomaly({ result, matchCount }, kind) {
    try {
      const setKind = kind === 3 ? 'personal'
        : Number.isInteger(kind) ? 'non_personal'
        : kind == null ? 'unspecified' : 'unknown';
      const action = result === 'ambiguous_match' ? 'dispatch_first_room' : 'dispatch_as_personal';
      window.app?.telemetry?.recordStvRouteAnomaly?.({ result, setKind, matchCount, action })?.catch?.(() => {});
    } catch {
      // Optional diagnostics must not interrupt delivery.
    }
  }

  delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  close() {
    console.log(`[Shared7TV]: Closing shared connection`);
    if (this.recoveryAttempts > 0 || (this.chat && this.chat.readyState !== WebSocket.CLOSED)) {
      this.publishRecovery('stopped', {
        attempt: this.recoveryAttempts, reason: this.chatrooms.size === 0 ? 'no_rooms' : 'manual_close',
      });
    }
    this.recoveryAttempts = 0;
    this.shouldReconnect = false;
    this.connectionState = 'disconnected';
    this.publishConnectionHealth();

    if (this.chat) {
      try {
        if (this.chat.readyState === WebSocket.OPEN || this.chat.readyState === WebSocket.CONNECTING) {
          console.log(`[Shared7TV]: WebSocket state: ${this.chat.readyState}, closing...`);
          this.chat.close();
        }
        this.chat = null;
        this.subscribedEvents.clear();
        this.userEventSubscribed = false;
        console.log(`[Shared7TV]: Shared connection closed`);
      } catch (error) {
        console.error(`[Shared7TV]: Error during closing of connection:`, error);
      }
    } else {
      console.log(`[Shared7TV]: No active connection to close`);
    }
  }

  // One event per shared recovery transition, never per room; reporting must not affect reconnect behavior.
  publishRecovery(state, details) {
    try {
      window.app?.telemetry?.recordTransportEvent?.({ transport: '7tv', state, ...details })?.catch?.(() => {});
    } catch {
      // Telemetry is optional and may be unavailable during renderer teardown.
    }
  }

  // One physical socket serves every chatroom, so health is reported once per socket.
  publishConnectionHealth() {
    try {
      window.app?.telemetry?.recordSevenTVConnectionHealth?.(
        this.chatrooms.size,
        this.connectionState === 'connected' ? 1 : 0,
        this.connectionState,
      );
    } catch (_) {}
  }

  // Get connection status
  getConnectionState() {
    return this.connectionState;
  }

  // Get number of subscribed events
  getSubscribedEventCount() {
    return this.subscribedEvents.size;
  }

  // Get number of chatrooms
  getChatroomCount() {
    return this.chatrooms.size;
  }
}

export default SharedStvWebSocket;

// KickTalk metrics implementation
const { metrics } = require('@opentelemetry/api');
const { SLOMonitor } = require('./slo-monitoring');
const { ErrorMonitor } = require('./error-monitoring');
const { RetryUtils } = require('./retry-utils');
const { UserAnalytics, USER_ACTION_TYPES } = require('./user-analytics');
const { performanceBudgetMonitor } = require('./performance-budget');

const { isTelemetryConsented } = require('./consent');

// Observable callbacks observe nothing while consent is off, so runtime opt-out stops new values from exporting
const whenConsented = (callback) => (observableResult) => {
  if (isTelemetryConsented()) callback(observableResult);
};

// Unknown values (never reported by the renderer or GPU source) are skipped rather than exported as zero
const observeIfKnown = (observableResult, value, attributes) => {
  if (value !== null) observableResult.observe(value, attributes);
};

const MIB = 1024 * 1024;

// Ensure a meter exists (provider is configured in instrumentation.js)
const pkg = require('../../package.json');
const meter = metrics.getMeter('kicktalk', pkg.version);

const websocketReconnections = meter.createCounter('kicktalk_websocket_reconnections_total', {
  description: 'Total number of renderer 7TV reconnection notifications',
  unit: '1'
});

const connectionErrors = meter.createCounter('kicktalk_connection_errors_total', {
  description: 'Total number of renderer 7TV connection error notifications',
  unit: '1'
});

// Message Metrics
const messagesSent = meter.createCounter('kicktalk_messages_sent_total', {
  description: 'Total number of messages sent by user',
  unit: '1'
});

const messagesReceived = meter.createCounter('kicktalk_messages_received_total', {
  description: 'Total number of messages received from chat',
  unit: '1'
});

const messageSendDuration = meter.createHistogram('kicktalk_message_send_duration_seconds', {
  description: 'Time taken to send a message',
  unit: 's'
});

// API Metrics
const apiRequestDuration = meter.createHistogram('kicktalk_api_request_duration_seconds', {
  description: 'Time taken for API requests',
  unit: 's'
});

const apiRequests = meter.createCounter('kicktalk_api_requests_total', {
  description: 'Total number of API requests',
  unit: '1'
});

// Resource Metrics (using observableGauges for real-time values)
const memoryUsage = meter.createObservableGauge('kicktalk_memory_usage_bytes', {
  description: 'Application memory usage in bytes',
  unit: 'By'
});

const openHandles = meter.createObservableGauge('kicktalk_open_handles_total', {
  description: 'Number of open file/socket handles',
  unit: '1'
});

const rendererMemoryUsage = meter.createObservableGauge('kicktalk_renderer_memory_usage_bytes', {
  description: 'Renderer process memory usage in bytes',
  unit: 'By'
});

const domNodeCount = meter.createObservableGauge('kicktalk_dom_node_count', {
  description: 'Number of DOM nodes in the renderer process',
  unit: '1'
});

// Process-role CPU and memory, sampled by performance-sampler.js
const processCpuSeconds = meter.createCounter('kicktalk_process_cpu_seconds_total', {
  description: 'CPU seconds used by KickTalk processes, summed per process role since telemetry opt-in',
  unit: 's'
});

const processCpuUtilization = meter.createObservableGauge('kicktalk_process_cpu_utilization_percent', {
  description: 'CPU percent summed over process instances in the role at the last sample (100 = one full core)',
  unit: '%'
});

const processWorkingSet = meter.createObservableGauge('kicktalk_process_memory_working_set_bytes', {
  description: 'Resident working set summed over process instances in the role (RSS-equivalent, not JS heap)',
  unit: 'By'
});

const processInstances = meter.createObservableGauge('kicktalk_process_instances', {
  description: 'Live process instances per role; drops on child exit and rises again on restart',
  unit: '1'
});

// NVIDIA source (nvidia-smi/NVML). Unavailable values are omitted, never exported as zero.
const gpuUtilization = meter.createObservableGauge('kicktalk_gpu_utilization_percent', {
  description: 'NVIDIA GPU utilization percent; scope=device is whole GPU, scope=app_gpu_process is app GPU process SM activity',
  unit: '%'
});

const gpuMemoryUsed = meter.createObservableGauge('kicktalk_gpu_memory_used_bytes', {
  description: 'NVIDIA GPU memory in use; scope=device is whole GPU, scope=app_gpu_process is the app GPU process',
  unit: 'By'
});

const gpuMemoryTotal = meter.createObservableGauge('kicktalk_gpu_memory_total_bytes', {
  description: 'NVIDIA device memory capacity (scope=device)',
  unit: 'By'
});

const gpuSourceUp = meter.createObservableGauge('kicktalk_gpu_source_up', {
  description: 'GPU source availability: 1 when measured, 0 when omitted (reason label explains the omission)',
  unit: '1'
});

const windowState = meter.createObservableGauge('kicktalk_window_state', {
  description: 'Main window state; the state label matching the current state is 1, the others 0',
  unit: '1'
});

// Renderer workload and responsiveness, reported by the renderer health reporter
const rendererImageElements = meter.createObservableGauge('kicktalk_renderer_image_elements', {
  description: 'Image elements in the renderer DOM at the last renderer snapshot',
  unit: '1'
});

const rendererChatrooms = meter.createObservableGauge('kicktalk_renderer_chatrooms', {
  description: 'Open chatroom tabs at the last renderer snapshot',
  unit: '1'
});

const rendererSplitPanes = meter.createObservableGauge('kicktalk_renderer_split_panes', {
  description: 'Visible split chat panes at the last renderer snapshot',
  unit: '1'
});

const rendererLongTasks = meter.createCounter('kicktalk_renderer_long_tasks_total', {
  description: 'Renderer main-thread tasks longer than 50 ms (PerformanceObserver longtask)',
  unit: '1'
});

const rendererLongTaskSeconds = meter.createCounter('kicktalk_renderer_long_task_seconds_total', {
  description: 'Total renderer main-thread time spent in long tasks',
  unit: 's'
});

const rendererScrollResponse = meter.createHistogram('kicktalk_renderer_scroll_response_seconds', {
  description: 'Scroll event to next animation frame (JS responsiveness, not presented frame time)',
  unit: 's'
});

const rendererEventDuration = meter.createHistogram('kicktalk_renderer_event_duration_seconds', {
  description: 'Event Timing input durations (threshold 16 ms); not a scroll-frame measurement',
  unit: 's'
});

// Renderer snapshot values: null until a snapshot reports them, so unavailable is never exported as zero
const currentRendererSnapshot = {
  jsHeapUsedSize: null,
  jsHeapTotalSize: null,
  domNodes: null,
  imageElements: null,
  chatrooms: null,
  splitPanes: null,
};

const openWindows = meter.createUpDownCounter('kicktalk_open_windows', {
  description: 'Number of open windows',
  unit: '1'
});

const upStatus = meter.createObservableGauge('kicktalk_up', {
  description: 'Application status (1=up, 0=down)',
  unit: '1'
});

const gcDuration = meter.createHistogram('kicktalk_gc_duration_seconds', {
  description: 'Garbage collection duration',
  unit: 's'
});

// 7TV Metrics
const seventvConnections = meter.createObservableGauge('kicktalk_seventv_connections_total', {
  description: 'Number of active 7TV connections',
  unit: '1'
});

const seventvWebSocketsCreated = meter.createCounter('kicktalk_seventv_websockets_created_total', {
  description: 'Total number of 7TV WebSocket connections created',
  unit: '1'
});

const seventvEmoteUpdates = meter.createCounter('kicktalk_seventv_emote_updates_total', {
  description: 'Total number of 7TV emote updates processed',
  unit: '1'
});

const seventvEmoteUpdateDuration = meter.createHistogram('kicktalk_seventv_emote_update_duration_seconds', {
  description: 'Time taken to process 7TV emote updates',
  unit: 's'
});

const seventvEmoteChanges = meter.createCounter('kicktalk_seventv_emote_changes_total', {
  description: 'Total number of individual emote changes (added/removed/updated)',
  unit: '1'
});

// Chatroom Navigation Metrics
const chatroomSwitches = meter.createCounter('kicktalk_chatroom_switches_total', {
  description: 'Total number of chatroom switches',
  unit: '1'
});

const chatroomSwitchDuration = meter.createHistogram('kicktalk_chatroom_switch_duration_seconds', {
  description: 'Time taken to switch between chatrooms',
  unit: 's'
});

// 7TV connection tracking
let currentSevenTVConnections = 0;

seventvConnections.addCallback(whenConsented((observableResult) => {
  observableResult.observe(currentSevenTVConnections);
}));

// Callback for resource metrics
memoryUsage.addCallback(whenConsented((observableResult) => {
  const memUsage = process.memoryUsage();
  observableResult.observe(memUsage.heapUsed, {
    type: 'heap_used'
  });
  observableResult.observe(memUsage.heapTotal, {
    type: 'heap_total'
  });
  observableResult.observe(memUsage.rss, {
    type: 'rss'
  });
  observableResult.observe(memUsage.external, {
    type: 'external'
  });
  
  // SLO monitoring for memory usage
  SLOMonitor.checkResourceUsage('memory', memUsage.heapUsed, {
    process: 'main',
    type: 'heap_used'
  });
}));

// Handle count approximation using process._getActiveHandles (Node.js specific)
openHandles.addCallback(whenConsented((observableResult) => {
  try {
    // This is a Node.js internal API, use with caution
    const handles = process._getActiveHandles ? process._getActiveHandles().length : 0;
    const requests = process._getActiveRequests ? process._getActiveRequests().length : 0;
    
    observableResult.observe(handles + requests, {
      type: 'total'
    });
  } catch (_error) {
    // Fallback if internal APIs are not available
    observableResult.observe(0);
  }
}));

// Application uptime status
upStatus.addCallback(whenConsented((observableResult) => {
  // Application is up if this callback is running
  observableResult.observe(1);
}));

// Renderer memory usage callback
rendererMemoryUsage.addCallback(whenConsented((observableResult) => {
  observeIfKnown(observableResult, currentRendererSnapshot.jsHeapUsedSize, { type: 'js_heap_used' });
  observeIfKnown(observableResult, currentRendererSnapshot.jsHeapTotalSize, { type: 'js_heap_total' });
}));

// DOM node count callback
domNodeCount.addCallback(whenConsented((observableResult) => {
  observeIfKnown(observableResult, currentRendererSnapshot.domNodes);
}));

rendererImageElements.addCallback(whenConsented((observableResult) => {
  observeIfKnown(observableResult, currentRendererSnapshot.imageElements);
}));

rendererChatrooms.addCallback(whenConsented((observableResult) => {
  observeIfKnown(observableResult, currentRendererSnapshot.chatrooms);
}));

rendererSplitPanes.addCallback(whenConsented((observableResult) => {
  observeIfKnown(observableResult, currentRendererSnapshot.splitPanes);
}));


// Performance sampler sink: the sampler drives these values and the callbacks export them while consent is on
let gcObserver = null;
let processTotals = null;
let gpuSnapshot = null;
let currentWindowState = null;
const WINDOW_STATES = ['visible_focused', 'visible_unfocused', 'minimized', 'hidden', 'closed'];

// GC duration is recorded only while the performance sampler runs (consent on); disconnected on stop
const startGcObserver = () => {
  if (gcObserver) return;
  try {
    const { PerformanceObserver } = require('perf_hooks');
    gcObserver = new PerformanceObserver((list) => {
      if (!isTelemetryConsented()) return;
      for (const entry of list.getEntries()) {
        if (entry.entryType === 'gc') {
          gcDuration.record(entry.duration / 1000, { kind: entry.detail?.kind || 'unknown' });
        }
      }
    });
    gcObserver.observe({ entryTypes: ['gc'] });
  } catch (error) {
    gcObserver = null;
    console.warn('GC monitoring unavailable:', error.message);
  }
};

const clearRendererSnapshot = () => {
  for (const key of Object.keys(currentRendererSnapshot)) currentRendererSnapshot[key] = null;
};

const MAX_RENDERER_COUNT = 1e9;
const MAX_EVENT_SAMPLES = 50;
const MAX_EVENT_MS = 60000;
const nonNegativeCount = (value) => (Number.isFinite(value) && value >= 0 ? Math.min(Math.floor(value), MAX_RENDERER_COUNT) : null);
const finiteOrZero = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);

// Renderer payloads are untrusted input: keep only finite, bounded numbers and cap the event sample list
const sanitizeRendererSnapshot = (input) => {
  const source = input && typeof input === 'object' ? input : {};
  const longTasks = source.longTasks && typeof source.longTasks === 'object' ? source.longTasks : {};
  const events = Array.isArray(source.eventDurationsMs) ? source.eventDurationsMs.slice(0, MAX_EVENT_SAMPLES) : [];
  const scrolls = Array.isArray(source.scrollResponseMs) ? source.scrollResponseMs.slice(0, MAX_EVENT_SAMPLES) : [];
  return {
    jsHeapUsedBytes: nonNegativeCount(source.jsHeapUsedBytes),
    jsHeapTotalBytes: nonNegativeCount(source.jsHeapTotalBytes),
    domNodes: nonNegativeCount(source.domNodes),
    imageElements: nonNegativeCount(source.imageElements),
    chatrooms: nonNegativeCount(source.chatrooms),
    splitPanes: nonNegativeCount(source.splitPanes),
    longTaskCount: nonNegativeCount(longTasks.count) ?? 0,
    longTaskMs: finiteOrZero(longTasks.totalMs),
    eventDurationsMs: events.filter((ms) => Number.isFinite(ms) && ms >= 0 && ms <= MAX_EVENT_MS),
    scrollResponseMs: scrolls.filter((ms) => Number.isFinite(ms) && ms >= 0 && ms <= MAX_EVENT_MS),
  };
};

processCpuUtilization.addCallback(whenConsented((observableResult) => {
  for (const [role, total] of Object.entries(processTotals ?? {})) {
    if (total.cpuSamples > 0) observableResult.observe(total.cpuPercent, { process_role: role });
  }
}));

processWorkingSet.addCallback(whenConsented((observableResult) => {
  for (const [role, total] of Object.entries(processTotals ?? {})) {
    if (total.instances > 0) observableResult.observe(total.workingSetBytes, { process_role: role });
  }
}));

processInstances.addCallback(whenConsented((observableResult) => {
  for (const [role, total] of Object.entries(processTotals ?? {})) {
    observableResult.observe(total.instances, { process_role: role });
  }
}));

gpuUtilization.addCallback(whenConsented((observableResult) => {
  if (!gpuSnapshot?.available) return;
  if (Number.isFinite(gpuSnapshot.device.utilizationPercent)) observableResult.observe(gpuSnapshot.device.utilizationPercent, { scope: 'device' });
  if (Number.isFinite(gpuSnapshot.app?.smPercent)) observableResult.observe(gpuSnapshot.app.smPercent, { scope: 'app_gpu_process' });
}));

gpuMemoryUsed.addCallback(whenConsented((observableResult) => {
  if (!gpuSnapshot?.available) return;
  if (Number.isFinite(gpuSnapshot.device.memoryUsedMiB)) observableResult.observe(gpuSnapshot.device.memoryUsedMiB * MIB, { scope: 'device' });
  if (Number.isFinite(gpuSnapshot.app?.memoryMiB)) observableResult.observe(gpuSnapshot.app.memoryMiB * MIB, { scope: 'app_gpu_process' });
}));

gpuMemoryTotal.addCallback(whenConsented((observableResult) => {
  if (!gpuSnapshot?.available) return;
  if (Number.isFinite(gpuSnapshot.device.memoryTotalMiB)) observableResult.observe(gpuSnapshot.device.memoryTotalMiB * MIB, { scope: 'device' });
}));

gpuSourceUp.addCallback(whenConsented((observableResult) => {
  if (!gpuSnapshot) return;
  if (gpuSnapshot.available) observableResult.observe(1, { source: gpuSnapshot.source });
  else observableResult.observe(0, { source: gpuSnapshot.source, reason: gpuSnapshot.reason });
}));

windowState.addCallback(whenConsented((observableResult) => {
  if (!currentWindowState) return;
  for (const state of WINDOW_STATES) observableResult.observe(state === currentWindowState ? 1 : 0, { state });
}));

const performanceSink = {
  onStart() {
    startGcObserver();
  },
  onStop() {
    gcObserver?.disconnect();
    gcObserver = null;
    processTotals = null;
    gpuSnapshot = null;
    currentWindowState = null;
    clearRendererSnapshot();
  },
  addProcessCpuSeconds(role, seconds) {
    if (isTelemetryConsented()) processCpuSeconds.add(seconds, { process_role: role });
  },
  setProcessSnapshot(totals) {
    processTotals = totals;
  },
  setGpuSnapshot(snapshot) {
    gpuSnapshot = snapshot;
  },
  setWindowState(state) {
    currentWindowState = state;
  },
};

// Metrics helper functions
// Note: Exporter and endpoints are now configured via environment (see instrumentation.js):
//   - OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
//   - OTEL_EXPORTER_OTLP_HEADERS (e.g., Authorization=Basic base64(InstanceID:APITOKEN))
//   - OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES, etc.
const MetricsHelper = {
  recordReconnection(chatroomId, reason = 'unknown') {
    websocketReconnections.add(1, {
      transport: 'seventv',
      chatroom_id: chatroomId,
      reason
    });
  },

  recordConnectionError(errorType, chatroomId = null) {
    const attributes = { transport: 'seventv', error_type: errorType };
    if (chatroomId) attributes.chatroom_id = chatroomId;
    
    connectionErrors.add(1, attributes);
  },

  // Message metrics
  recordMessageSent(chatroomId, messageType = 'regular', streamerName = null) {
    const attributes = {
      chatroom_id: chatroomId,
      message_type: messageType
    };
    if (streamerName) attributes.streamer_name = streamerName;
    
    messagesSent.add(1, attributes);
  },

  recordMessageReceived(chatroomId, messageType = 'regular', senderId = null, streamerName = null) {
    const attributes = {
      chatroom_id: chatroomId,
      message_type: messageType
    };
    if (senderId) attributes.sender_id = senderId;
    if (streamerName) attributes.streamer_name = streamerName;
    
    messagesReceived.add(1, attributes);
  },

  recordMessageSendDuration(duration, chatroomId, success = true) {
    messageSendDuration.record(duration, {
      chatroom_id: chatroomId,
      success: success.toString()
    });
    
    // SLO monitoring for message send performance
    SLOMonitor.recordLatency('MESSAGE_SEND_DURATION', duration, {
      chatroom_id: chatroomId
    });
    
    SLOMonitor.recordOperationResult('MESSAGE_SEND_DURATION', success, duration, {
      chatroom_id: chatroomId
    });
  },

  // API metrics
  recordAPIRequest(endpoint, method, statusCode, duration) {
    apiRequests.add(1, {
      endpoint,
      method,
      status_code: statusCode.toString()
    });

    apiRequestDuration.record(duration, {
      endpoint,
      method,
      status_code: statusCode.toString()
    });
  },

  // Utility function to time operations
  startTimer() {
    return process.hrtime.bigint();
  },

  endTimer(startTime) {
    const endTime = process.hrtime.bigint();
    return Number(endTime - startTime) / 1e9; // Convert nanoseconds to seconds
  },

  recordGCDuration(duration, kind) {
    gcDuration.record(duration, {
      kind
    });
  },

  recordRendererSnapshot(snapshot) {
    if (!isTelemetryConsented()) return;
    const sample = sanitizeRendererSnapshot(snapshot);
    currentRendererSnapshot.jsHeapUsedSize = sample.jsHeapUsedBytes;
    currentRendererSnapshot.jsHeapTotalSize = sample.jsHeapTotalBytes;
    currentRendererSnapshot.domNodes = sample.domNodes;
    currentRendererSnapshot.imageElements = sample.imageElements;
    currentRendererSnapshot.chatrooms = sample.chatrooms;
    currentRendererSnapshot.splitPanes = sample.splitPanes;
    if (sample.longTaskCount > 0) rendererLongTasks.add(sample.longTaskCount);
    if (sample.longTaskMs > 0) rendererLongTaskSeconds.add(sample.longTaskMs / 1000);
    for (const ms of sample.eventDurationsMs) rendererEventDuration.record(ms / 1000);
    for (const ms of sample.scrollResponseMs) rendererScrollResponse.record(ms / 1000);
  },

  incrementOpenWindows() {
    openWindows.add(1);
  },

  decrementOpenWindows() {
    openWindows.add(-1);
  },

  // 7TV specific metrics
  recordSevenTVConnectionHealth(chatroomsCount, connectionsCount, state) {
    currentSevenTVConnections = connectionsCount || 0;
    console.log(`[Metrics] 7TV Connection Health: ${connectionsCount} connections, ${chatroomsCount} chatrooms, state: ${state}`);
  },

  recordSevenTVWebSocketCreated(chatroomId, stvId, emoteSets) {
    const attributes = {
      chatroom_id: chatroomId
    };
    if (stvId) attributes.seventv_user_id = stvId;
    if (emoteSets) attributes.emote_sets = emoteSets;
    
    seventvWebSocketsCreated.add(1, attributes);
    console.log(`[Metrics] 7TV WebSocket created for chatroom: ${chatroomId}`);
  },

  recordSevenTVEmoteUpdate(chatroomId, pulled, pushed, updated, duration) {
    const attributes = {
      chatroom_id: chatroomId,
      pulled: pulled || 0,
      pushed: pushed || 0, 
      updated: updated || 0
    };
    
    seventvEmoteUpdates.add(1, attributes);
    
    if (duration && duration > 0) {
      seventvEmoteUpdateDuration.record(duration / 1000, attributes); // Convert ms to seconds
    }
    
    console.log(`[Metrics] 7TV Emote update: ${chatroomId} - pulled:${pulled}, pushed:${pushed}, updated:${updated}, duration:${duration}ms`);
  },

  recordSevenTVEmoteChanges(chatroomId, added, removed, updated, setType) {
    const baseAttributes = {
      chatroom_id: chatroomId,
      set_type: setType || 'channel'
    };
    
    if (added > 0) {
      seventvEmoteChanges.add(added, { ...baseAttributes, change_type: 'added' });
    }
    if (removed > 0) {
      seventvEmoteChanges.add(removed, { ...baseAttributes, change_type: 'removed' });
    }
    if (updated > 0) {
      seventvEmoteChanges.add(updated, { ...baseAttributes, change_type: 'updated' });
    }
    
    console.log(`[Metrics] 7TV Emote changes: ${chatroomId} (${setType}) - added:${added}, removed:${removed}, updated:${updated}`);
  },

  // Chatroom navigation metrics
  recordChatroomSwitch(fromChatroomId, toChatroomId, duration) {
    const attributes = {
      from_chatroom: fromChatroomId || 'none',
      to_chatroom: toChatroomId || 'none',
      switch_type: toChatroomId === 'mentions' ? 'mentions' : 'chatroom'
    };
    
    chatroomSwitches.add(1, attributes);
    
    if (duration && duration > 0) {
      const durationSeconds = duration / 1000;
      chatroomSwitchDuration.record(durationSeconds, attributes);
      
      // SLO monitoring for chatroom switch performance
      SLOMonitor.recordLatency('CHATROOM_SWITCH_DURATION', durationSeconds, attributes);
      SLOMonitor.recordOperationResult('CHATROOM_SWITCH_DURATION', true, durationSeconds, attributes);
    }
    
    console.log(`[Metrics] Chatroom switch: ${fromChatroomId || 'none'} → ${toChatroomId || 'none'}, duration: ${duration}ms`);
  },

  // Performance monitoring methods
  recordStartupDuration(phase, duration, attributes = {}) {
    const durationSeconds = duration / 1000;
    
    // Record to existing histogram
    apiRequestDuration.record(durationSeconds, {
      operation: 'startup',
      phase,
      ...attributes
    });
    
    // SLO monitoring for startup performance
    SLOMonitor.recordLatency('APP_STARTUP_DURATION', durationSeconds, {
      phase,
      ...attributes
    });
    
    console.log(`[Metrics] Startup ${phase}: ${duration}ms`);
  },

  recordMessageParsingDuration(duration, messageLength, cacheHit = false, attributes = {}) {
    const durationSeconds = duration / 1000;
    
    // SLO monitoring for message parsing performance
    SLOMonitor.recordLatency('MESSAGE_PARSER_DURATION', durationSeconds, {
      message_length: messageLength,
      cache_hit: cacheHit,
      ...attributes
    });
  },

  recordEmoteSearchDuration(duration, query, resultCount, attributes = {}) {
    const durationSeconds = duration / 1000;
    
    // SLO monitoring for emote search performance  
    SLOMonitor.recordLatency('EMOTE_SEARCH_DURATION', durationSeconds, {
      query_length: query?.length || 0,
      result_count: resultCount,
      ...attributes
    });
  },

  recordWebSocketConnectionDuration(duration, chatroomId, success = true, attributes = {}) {
    const durationSeconds = duration / 1000;
    
    // SLO monitoring for WebSocket connections
    SLOMonitor.recordLatency('WEBSOCKET_CONNECTION_TIME', durationSeconds, {
      chatroom_id: chatroomId,
      ...attributes
    });
    
    SLOMonitor.recordOperationResult('WEBSOCKET_CONNECTION_TIME', success, durationSeconds, {
      chatroom_id: chatroomId,
      ...attributes
    });
  },

  // SLO helper methods
  getSLOTarget(operation) {
    return SLOMonitor.getSLOTarget(operation);
  },

  getAllSLOTargets() {
    return SLOMonitor.getAllSLOTargets();
  },

  updatePerformanceBudget(operation, usedPercent) {
    SLOMonitor.updatePerformanceBudget(operation, usedPercent);
  },

  // Error monitoring methods
  recordError(error, context = {}) {
    return ErrorMonitor.recordError(error, context);
  },

  recordErrorRecovery(errorId, recoveryAction, success, duration = 0) {
    ErrorMonitor.recordRecovery(errorId, recoveryAction, success, duration);
  },

  async executeWithRetry(operation, options = {}) {
    return await RetryUtils.retry(operation, {
      component: 'metrics_helper',
      ...options
    });
  },

  async executeNetworkRequestWithRetry(requestFn, options = {}) {
    return await RetryUtils.retryNetworkRequest(requestFn, options);
  },

  async executeWebSocketWithRetry(connectFn, options = {}) {
    return await RetryUtils.retryWebSocketConnection(connectFn, options);
  },

  async executeSevenTVWithRetry(operationFn, options = {}) {
    return await RetryUtils.retrySevenTVOperation(operationFn, options);
  },

  getCircuitBreaker(name, options = {}) {
    return ErrorMonitor.getCircuitBreaker(name, options);
  },

  getErrorStatistics() {
    return ErrorMonitor.getErrorStatistics();
  },

  resetErrorStatistics() {
    ErrorMonitor.resetStatistics();
  },

  // User analytics methods
  startUserSession(sessionId, userId = null) {
    return UserAnalytics.startSession(sessionId, userId);
  },

  endUserSession(sessionId) {
    return UserAnalytics.endSession(sessionId);
  },

  recordUserAction(sessionId, actionType, context = {}) {
    return UserAnalytics.recordUserAction(sessionId, actionType, context);
  },

  recordFeatureUsage(sessionId, featureName, action, context = {}) {
    return UserAnalytics.recordFeatureUsage(sessionId, featureName, action, context);
  },

  recordChatEngagement(sessionId, engagementSeconds) {
    return UserAnalytics.recordChatEngagement(sessionId, engagementSeconds);
  },

  recordConnectionQuality(sessionId, quality, eventType) {
    return UserAnalytics.recordConnectionQuality(sessionId, quality, eventType);
  },

  getUserAnalyticsData() {
    return UserAnalytics.getAnalyticsData();
  },

  // Performance budget methods
  monitorUIInteraction(interactionType, executionTime, context = {}) {
    return performanceBudgetMonitor.monitorUIInteraction(interactionType, executionTime, context);
  },

  monitorComponentRender(componentName, renderTime, context = {}) {
    return performanceBudgetMonitor.monitorComponentRender(componentName, renderTime, context);
  },

  monitorWebSocketLatency(latency, context = {}) {
    return performanceBudgetMonitor.monitorWebSocketLatency(latency, context);
  },

  monitorMemoryUsage(memoryMB, context = {}) {
    return performanceBudgetMonitor.monitorMemoryUsage(memoryMB, context);
  },

  monitorCPUUsage(cpuPercent, context = {}) {
    return performanceBudgetMonitor.monitorCPUUsage(cpuPercent, context);
  },

  monitorBundleSize(bundleName, sizeKB) {
    return performanceBudgetMonitor.monitorBundleSize(bundleName, sizeKB);
  },

  getPerformanceData() {
    return performanceBudgetMonitor.getPerformanceData();
  },

  // Action type constants for consistency
  getUserActionTypes() {
    return USER_ACTION_TYPES;
  },

  // Memory management methods
  cleanupOldSessions(maxAgeMs = 24 * 60 * 60 * 1000) {
    return UserAnalytics.cleanupOldSessions(maxAgeMs);
  },

  forceCleanupSessions() {
    return UserAnalytics.forceCleanup();
  },

  getAnalyticsMemoryStats() {
    return UserAnalytics.getMemoryStats();
  }
};

module.exports = {
  meter,
  metrics: {
    websocketReconnections,
    connectionErrors,
    messagesSent,
    messagesReceived,
    messageSendDuration,
    apiRequestDuration,
    apiRequests,
    memoryUsage,
    openHandles,
    gcDuration,
    rendererMemoryUsage,
    domNodeCount,
    openWindows,
    upStatus,
    seventvConnections,
    seventvWebSocketsCreated,
    seventvEmoteUpdates,
    seventvEmoteUpdateDuration,
    seventvEmoteChanges,
    chatroomSwitches,
    chatroomSwitchDuration
  },
  MetricsHelper,
  performanceSink,
  sanitizeRendererSnapshot
};
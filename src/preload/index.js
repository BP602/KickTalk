import { contextBridge, ipcRenderer, shell, session } from "electron";
import { electronAPI } from "@electron-toolkit/preload";
import {
  sendMessageToChannel,
  sendReplyToChannel,
  getChannelInfo,
  getChannelChatroomInfo,
  getKickEmotes,
  getSelfInfo,
  getUserChatroomInfo,
  getSelfChatroomInfo,
  getSilencedUsers,
  getClipInfo,
  getInitialChatroomMessages,
  getInitialPollInfo,
  getSubmitPollVote,
  getDeletePoll,
  getLatestPrediction,
  getChannelPoints,
  getSubmitPredictionVote,
  getLivestreamViewers,

  // Mod Actions
  getBanUser,
  getUnbanUser,
  getTimeoutUser,
  getDeleteMessage,

  // User Actions
  getSilenceUser,
  getUnsilenceUser,

  // Pin
  getPinMessage,
  getUnpinMessage,

  getUpdateTitle,
  getClearChatroom,
} from "../../utils/services/kick/kickAPI";
import { createGlobalEmoteLoader, getUserStvProfile, getChannelEmotes, getChannelEmotesResult } from "../../utils/services/seventv/stvAPI";
import { refreshPublicEmotes, revalidatePublicEmotes } from "../../utils/services/emoteRevalidation";

import { CHAT_ERROR_CODES } from "../../utils/constants";
import Store from "electron-store";
import { createTwitchBridge } from "./twitch.js";

// Never send error messages/stacks or transport payloads through this operational boundary.
const runtimeErrorTypes = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError']);
// Initial emote batches open one scope so 7TV's global set is read once; manual refreshes stay unscoped and fresh.
const stvGlobalEmoteScopes = new Map();
let nextStvGlobalEmoteScope = 0;
const revalidateEmotes = { loadEmotes: revalidatePublicEmotes };
const refreshEmotes = { loadEmotes: refreshPublicEmotes };
// Only the main preload reports runtime events; main verifies the sending frame.
const reportRuntimeEvent = (event) => {
  try {
    return ipcRenderer.invoke('telemetry:runtime-event', event).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
};
// `hmr` comes only from a dev-server renderer (see renderer telemetry/runtimeFailures.js); main validates the numbers.
const reportRuntimeFailure = (source, errorName, hmr) => reportRuntimeEvent({
  kind: 'failure', source, errorType: runtimeErrorTypes.has(errorName) ? errorName : 'Error',
  ...(hmr ? { hmrUpdates: hmr.updates, hmrMsSinceUpdate: hmr.msSinceUpdate } : {}),
});

try {
  const authStore = new Store({
    fileExtension: "env",
  });

// Get Silenced users and save the in local storage
// Resolves true when the list was saved or there is nothing to fetch, false when it should be retried.
const saveSilencedUsers = async (sessionCookie, kickSession) => {
  try {
    if (!sessionCookie || !kickSession) {
      console.log("[Silenced Users]: No session tokens available, skipping fetch");
      return true;
    }

    const response = await getSilencedUsers(sessionCookie, kickSession);
    if (response.status === 200) {
      const silencedUsers = response.data;
      localStorage.setItem("silencedUsers", JSON.stringify(silencedUsers));
      console.log("[Silenced Users]: Successfully loaded and saved to storage");
      return true;
    }
    return false;
  } catch (error) {
    console.error("[Silenced Users]: Error fetching silenced users:", error);
    // A refusal won't change on retry; timeouts, rate limits, 5xx and network errors may.
    const status = error?.response?.status;
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
  }
};

// Backoff for startup loads that fail transiently (e.g. reload right after waking with the network down).
const LOAD_RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
// Runs task() on a backoff and immediately on window `online` until it resolves true.
const createLoadRetry = (task) => {
  let timer = null;
  let attempt = 0;
  let active = false;
  let running = false;
  const stop = () => {
    active = false;
    clearTimeout(timer);
    timer = null;
    if (typeof window !== "undefined") window.removeEventListener?.("online", run);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(run, LOAD_RETRY_MS[Math.min(attempt++, LOAD_RETRY_MS.length - 1)]);
  };
  async function run() {
    if (!active || running) return;
    running = true;
    clearTimeout(timer);
    let done = false;
    try {
      done = await task();
    } catch (error) {
      console.error("[Preload]: Retry failed:", error);
    }
    running = false;
    if (!active) return;
    if (done) stop();
    else arm();
  }
  return {
    start() {
      if (active) return;
      active = true;
      if (typeof window !== "undefined") window.addEventListener?.("online", run);
      arm();
    },
  };
};
const readSavedSession = () => ({
  token: authStore.get("SESSION_TOKEN"),
  session: authStore.get("KICK_SESSION"),
});

let authSession = readSavedSession();
const matchesSession = ({ token, session }) => token === authSession.token && session === authSession.session;
const sessionStillSaved = () =>
  authStore.get("SESSION_TOKEN") === authSession.token && authStore.get("KICK_SESSION") === authSession.session;
let validationRevision = 0;
const isCurrentValidation = (revision) => revision === validationRevision && sessionStillSaved();

let kickAccountId = null;
const kickAccountIdListeners = new Set();
// A stored 7TV ID is not a validated presence identity.
let presenceIdentity = null;
const presenceIdentityListeners = new Set();
const personalEmoteSetsListeners = new Set();
let hasPublishedPersonalEmoteSets = false;
// 'valid' | 'unavailable' (transient, retried) | 'definitive' (no tokens, no identity, 401/403)
let validationOutcome = "definitive";
let pendingStvProfile = null;

const notifyAuthListener = (listener, value) => {
  try { listener(value); } catch (error) { console.error("[Session Validation]: Listener threw:", error); }
};
const setKickAccountId = (id) => {
  if (id === kickAccountId) return;
  kickAccountId = id;
  kickAccountIdListeners.forEach((listener) => notifyAuthListener(listener, id));
};
const setPresenceIdentity = (identity) => {
  if (identity?.stvId === presenceIdentity?.stvId && identity?.kickAccountId === presenceIdentity?.kickAccountId) return;
  presenceIdentity = identity;
  presenceIdentityListeners.forEach((listener) => notifyAuthListener(listener, identity));
};

const PERSONAL_SETS_KEY = "stvPersonalEmoteSets";
const PERSONAL_SETS_ACCOUNT_KEY = "stvPersonalEmoteSetsKickAccountId";
let unpersistedPersonalSets = null;
const readOwnedPersonalSets = () =>
  kickAccountId && localStorage.getItem(PERSONAL_SETS_ACCOUNT_KEY) === kickAccountId
    ? localStorage.getItem(PERSONAL_SETS_KEY) : null;
const readCurrentPersonalSets = () => {
  const saved = readOwnedPersonalSets();
  // Prefer fresh in-memory sets after a quota failure, until the renderer writes newer realtime edits.
  if (unpersistedPersonalSets?.saved === saved) return unpersistedPersonalSets.sets;
  unpersistedPersonalSets = null;
  return saved;
};
const parsePersonalSets = (json) => {
  if (!json) return [];
  if (Array.isArray(json)) return json;
  try {
    const sets = JSON.parse(json);
    return Array.isArray(sets) ? sets : [];
  } catch {
    return [];
  }
};
const publishPersonalEmoteSets = (sets) => {
  if (!sets.length && !hasPublishedPersonalEmoteSets) return;
  hasPublishedPersonalEmoteSets = sets.length > 0;
  personalEmoteSetsListeners.forEach((listener) => notifyAuthListener(listener, sets));
};
const clearSavedStvProfile = () => {
  localStorage.removeItem("stvId");
  localStorage.removeItem(PERSONAL_SETS_KEY);
  localStorage.removeItem(PERSONAL_SETS_ACCOUNT_KEY);
};
const saveStvProfile = (accountId, stvId, sets) => {
  const saved = readOwnedPersonalSets();
  // A failed replacement leaves an existing snapshot intact only if both identities still match.
  const replacesOwnedProfile = saved !== null && localStorage.getItem("stvId") === stvId;
  try {
    localStorage.setItem(PERSONAL_SETS_KEY, JSON.stringify(sets));
    if (!replacesOwnedProfile) {
      localStorage.setItem("stvId", stvId);
      localStorage.setItem(PERSONAL_SETS_ACCOUNT_KEY, accountId);
    }
    unpersistedPersonalSets = null;
  } catch (error) {
    if (error?.name !== "QuotaExceededError") throw error;
    if (!replacesOwnedProfile) clearSavedStvProfile();
    unpersistedPersonalSets = { saved: replacesOwnedProfile ? saved : null, sets };
  }
};
const clearValidatedIdentity = (clearSavedProfile) => {
  unpersistedPersonalSets = null;
  setKickAccountId(null);
  setPresenceIdentity(null);
  if (clearSavedProfile) clearSavedStvProfile();
  publishPersonalEmoteSets([]);
};

// Apply only realtime changes made since the request started, on sets the fresh profile still grants.
const mergeLivePersonalEdits = (fetched, before, latest) => {
  const priorById = new Map(parsePersonalSets(before).map((set) => [set.setInfo?.id, set]));
  const liveById = new Map(parsePersonalSets(latest).map((set) => [set.setInfo?.id, set]));
  return fetched.map((set) => {
    const id = set.setInfo.id;
    const prior = priorById.get(id);
    const live = liveById.get(id);
    if (!prior || !live) return set;

    const oldEmotes = new Map(prior.emotes.map((emote) => [emote.id, emote]));
    const liveEmotes = new Map(live.emotes.map((emote) => [emote.id, emote]));
    const edits = new Map();
    for (const [emoteId, emote] of liveEmotes) {
      if (JSON.stringify(emote) !== JSON.stringify(oldEmotes.get(emoteId))) edits.set(emoteId, emote);
    }
    for (const emoteId of oldEmotes.keys()) {
      if (!liveEmotes.has(emoteId)) edits.set(emoteId, null);
    }
    if (!edits.size) return set;
    const emotes = set.emotes.filter((emote) => !edits.has(emote.id));
    for (const emote of edits.values()) if (emote) emotes.push(emote);
    emotes.sort((a, b) => a.name.localeCompare(b.name));
    return { ...set, setInfo: { ...set.setInfo, emote_count: emotes.length }, emotes };
  });
};

// Keep the initial baseline through retries so realtime edits during backoff also survive.
const loadStvProfile = async ({ accountId, revision, before, previousStvId }) => {
  if (!isCurrentValidation(revision)) return true;
  let stvData;
  try {
    stvData = await getUserStvProfile(accountId);
  } catch {
    // A rejected 7TV request is also a profile failure, not a Kick validation failure.
  }
  if (!isCurrentValidation(revision)) return true;

  // Undefined is a failed read; null is an explicit no-profile result.
  if (stvData === undefined) return false;
  if (stvData === null) {
    unpersistedPersonalSets = null;
    clearSavedStvProfile();
    setPresenceIdentity(null);
    publishPersonalEmoteSets([]);
    return true;
  }

  let sets = stvData.emoteSets.filter((set) => set.type === "personal");
  const latest = readCurrentPersonalSets();
  if (previousStvId === stvData.user_id && before !== latest) {
    sets = mergeLivePersonalEdits(sets, before, latest);
  }
  saveStvProfile(accountId, stvData.user_id, sets);
  setPresenceIdentity({ stvId: stvData.user_id, kickAccountId: accountId });
  publishPersonalEmoteSets(sets);
  return true;
};

// Validate Session Token by Fetching User Data
const validateSessionToken = async () => {
  const revision = ++validationRevision;
  pendingStvProfile = null;
  validationOutcome = "definitive";
  const savedSession = readSavedSession();
  if (!matchesSession(savedSession)) {
    authSession = savedSession;
    pendingSelfRead = null;
    clearValidatedIdentity(false);
  }
  if (!authSession.token || !authSession.session) {
    console.log("[Session Validation]: No session tokens available");
    authStore.clear();
    clearValidatedIdentity(true);
    void reportRuntimeEvent({ kind: 'auth', outcome: authSession.token || authSession.session ? 'incomplete' : 'anonymous' });
    return false;
  }

  try {
    // Get Kick ID and Username
    const { data } = await readSelfInfo();
    if (!isCurrentValidation(revision)) return false;

    if (!data?.id) {
      console.warn("[Session Validation]: No user data received");
      authStore.clear();
      clearValidatedIdentity(true);
      void reportRuntimeEvent({ kind: 'auth', outcome: 'missing_identity' });

      return false;
    }

    const kickId = localStorage.getItem("kickId");
    const kickUsername = localStorage.getItem("kickUsername");

    if (data?.streamer_channel?.user_id) {
      if (!kickId || kickId !== data?.streamer_channel?.user_id) {
        localStorage.setItem("kickId", data.streamer_channel.user_id);
      }

      if (!kickUsername || kickUsername?.toLowerCase() !== data?.streamer_channel?.slug?.toLowerCase()) {
        localStorage.setItem("kickUsername", data.streamer_channel.slug);
      }
    }

    const accountId = String(data.id);
    const accountChanged = accountId !== kickAccountId;
    if (accountChanged) {
      unpersistedPersonalSets = null;
      setPresenceIdentity(null);
    }
    setKickAccountId(accountId);
    validationOutcome = "valid";

    if (localStorage.getItem(PERSONAL_SETS_ACCOUNT_KEY) !== accountId) {
      clearSavedStvProfile();
      if (!unpersistedPersonalSets) publishPersonalEmoteSets([]);
    } else if (accountChanged) {
      publishPersonalEmoteSets(parsePersonalSets(readOwnedPersonalSets()));
    }
    const profile = {
      accountId,
      revision,
      before: readCurrentPersonalSets(),
      previousStvId: presenceIdentity?.stvId ?? localStorage.getItem("stvId"),
    };
    const loaded = await loadStvProfile(profile);
    if (!isCurrentValidation(revision)) return false;
    if (!loaded) pendingStvProfile = profile;
    console.log("[Session Validation]: Session validated successfully");
    void reportRuntimeEvent({ kind: 'auth', outcome: 'valid' });
    return true;
  } catch (error) {
    if (!isCurrentValidation(revision)) return false;
    console.error("Error validating session token:", error);
    const status = error?.response?.status;
    const denied = status === 401 || status === 403;
    validationOutcome = denied ? "definitive" : "unavailable";
    clearValidatedIdentity(denied);
    const failureType = Number.isInteger(status) && status >= 100 && status <= 599
      ? 'http_error' : ['ETIMEDOUT', 'ECONNABORTED'].includes(error?.code) ? 'timeout' : 'request_failed';
    void reportRuntimeEvent({
      kind: 'auth', outcome: status === 401 || status === 403 ? 'denied' : 'unavailable', failureType,
      ...(failureType === 'http_error' ? { status } : {}),
    });
    return false;
  }
};

// Enhanced token management
const tokenManager = {
  async isValidToken() {
    const valid = await validateSessionToken();
    ensurePreloadRetry();
    return valid;
  },

  getToken: readSavedSession,

  clearTokens() {
    validationRevision++;
    pendingStvProfile = null;
    validationOutcome = "definitive";
    authStore.delete("SESSION_TOKEN");
    authStore.delete("KICK_SESSION");
    pendingSelfRead = null;
    clearValidatedIdentity(true);
  },
};

// Session validation and the chat window both ask who is signed in at launch; overlapping callers share one request.
// Nothing is kept once it settles, so later calls always ask Kick again.
let pendingSelfRead = null;
const readSelfInfo = () => {
  if (!pendingSelfRead) {
    const read = getSelfInfo(authSession.token, authSession.session).finally(() => {
      if (pendingSelfRead === read) pendingSelfRead = null;
    });
    pendingSelfRead = read;
  }
  return pendingSelfRead;
};

// Check Auth for API calls that require it
const withAuth = async (func) => {
  if (!authSession.token || !authSession.session) {
    console.warn("Unauthorized: No token or session found");
    return null;
  }

  return func(authSession.token, authSession.session);
};

const kickModerationWithAuth = async (send) => {
  let status;
  try {
    status = await withAuth(send);
  } catch (error) {
    status = error?.response?.status;
  }
  if (status === null || status === 401) return { ok: false, reason: "signed_out" };
  if (Number.isInteger(status) && status >= 200 && status < 300) return { ok: true };
  if (status === 403) return { ok: false, reason: "forbidden" };
  if (status >= 400 && status < 500 && status !== 408) return { ok: false, reason: "rejected" };
  return { ok: false, reason: "uncertain" };
};

const sanitizeAxiosResponse = (response) => {
  if (!response) return null;
  const { data, status } = response;
  return {
    status: typeof status === "number" ? status : null,
    data: data ?? null,
  };
};

// Error properties are not preserved by contextBridge. Send only allowlisted
// codes and an actual HTTP status, never Axios errors with headers or credentials.
const sendChatWithAuth = async (send) => {
  if (!authSession.token || !authSession.session) {
    return { sendError: { code: "Unauthorized" } };
  }
  try {
    const response = await send(authSession.token, authSession.session);
    // The local cooldown guard can decline a send without throwing.
    if (!response) return { sendError: { code: "CHAT_RATE_LIMIT_ERROR" } };
    return sanitizeAxiosResponse(response);
  } catch (error) {
    const httpStatus = error?.response?.status;
    const status = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
      ? httpStatus : undefined;
    const failureStatus = status ?? error?.response?.data?.status?.code;
    const candidate = error?.response?.data?.status?.message || error?.code;
    let code = "UNKNOWN_SEND_ERROR";
    if (typeof candidate === "string" && Object.hasOwn(CHAT_ERROR_CODES, candidate)) code = candidate;
    if (failureStatus === 401) code = "Unauthorized";
    if (failureStatus === 429) code = "CHAT_RATE_LIMIT_ERROR";
    if (["SEND_TIMEOUT", "ETIMEDOUT", "ECONNABORTED"].includes(candidate)) code = "SEND_TIMEOUT";
    return { sendError: { code, ...(status === undefined ? {} : { status }) } };
  }
};

// Classify before contextBridge strips custom Error properties.
const initialLoadResult = async (load) => {
  try {
    return { ok: true, value: await load() };
  } catch (error) {
    const status = error?.response?.status;
    const failure = Number.isInteger(status) && status >= 100 && status <= 599
      ? { type: "http_error", status }
      : ["ETIMEDOUT", "ECONNABORTED"].includes(error?.code)
        ? { type: "timeout" } : { type: "request_failed" };
    return { ok: false, failure };
  }
};

// Simple readiness bridge for the renderer (contextIsolation-safe)
let __preloadReady = false;
let __preloadWaiters = [];
const __runPreloadCallback = (cb) => {
  try {
    const result = cb();
    if (result && typeof result.then === 'function') {
      result.catch((err) => {
        console.error('[Preload:onReady] Callback rejected:', err);
        void reportRuntimeFailure('preload_rejection', err?.name);
      });
    }
  } catch (err) {
    console.error('[Preload:onReady] Callback threw:', err);
    void reportRuntimeFailure('preload_exception', err?.name);
  }
};
const __signalPreloadReady = () => {
  __preloadReady = true;
  try {
    __preloadWaiters.forEach(__runPreloadCallback);
  } finally {
    __preloadWaiters = [];
  }
};

let preloadRetry = null;
let silencedPending = false;

const ensurePreloadRetry = () => {
  // Definitive auth failures do not retry. Profile and mute failures retry independently.
  if (validationOutcome !== "unavailable" && pendingStvProfile === null && !silencedPending) return;
  preloadRetry ??= createLoadRetry(async () => {
    if (validationOutcome === "unavailable") {
      await validateSessionToken();
      if (validationOutcome === "unavailable") return false;
      if (validationOutcome !== "valid") return true;
      silencedPending = true;
    } else if (pendingStvProfile) {
      const profile = pendingStvProfile;
      if ((await loadStvProfile(profile)) && pendingStvProfile === profile) pendingStvProfile = null;
    }
    if (silencedPending) {
      silencedPending = !(await saveSilencedUsers(authSession.token, authSession.session));
    }
    return validationOutcome !== "unavailable" && pendingStvProfile === null && !silencedPending;
  });
  preloadRetry.start();
};

// Initialize with error handling
const initializePreload = async () => {
  try {
    console.log("[Preload]: Starting initialization...");

    // Validate session
    const isValidSession = await validateSessionToken();

    if (isValidSession) {
      silencedPending = !(await saveSilencedUsers(authSession.token, authSession.session));
    } else {
      console.log("[Preload]: Session invalid, skipping user-specific data");
    }

    ensurePreloadRetry();

    // Sync settings from main store into localStorage for renderer-only modules
    try {
      const settings = await ipcRenderer.invoke("store:get", { key: undefined });
      if (settings && typeof settings === 'object') {
        localStorage.setItem('settings', JSON.stringify(settings));
        console.log("[Preload]: Synchronized settings to localStorage");
      }
    } catch (e) {
      console.warn("[Preload]: Failed to sync settings to localStorage:", e?.message || e);
      void reportRuntimeFailure('preload_settings', e?.name);
    }

    console.log("[Preload]: Initialization complete");
  } catch (error) {
    console.error("[Preload]: Initialization failed:", error);
    void reportRuntimeFailure('preload_initialize', error?.name);
  } finally {
    // Always signal readiness to the renderer (success or failure)
    __signalPreloadReady();
  }
};

// Run initialization
initializePreload();

if (process.contextIsolated) {
  try {
    // Expose preload readiness API to renderer safely
    contextBridge.exposeInMainWorld("preload", {
      isReady: () => __preloadReady,
      onReady: (cb) => {
        try {
          if (typeof cb !== "function") return () => {};
          if (__preloadReady) {
            __runPreloadCallback(cb);
            return () => {};
          }
          __preloadWaiters.push(cb);
          // Return unsubscribe
          return () => {
            __preloadWaiters = __preloadWaiters.filter((fn) => fn !== cb);
          };
        } catch {
          return () => {};
        }
      },
    });

    // Telemetry bridge with IPC relay for CORS bypass
    contextBridge.exposeInMainWorld("telemetry", {
      getOtelConfig: () => ipcRenderer.invoke("otel:get-config"),
      getHealth: () => ipcRenderer.invoke('telemetry:get-health'),
      onHealthChange: (callback) => {
        if (typeof callback !== 'function') return () => {};
        const listener = (_event, snapshot) => callback(snapshot);
        ipcRenderer.on('telemetry:health-changed', listener);
        return () => ipcRenderer.removeListener('telemetry:health-changed', listener);
      },
      runDiagnostic: () => ipcRenderer.invoke('telemetry:run-diagnostic'),
      createProblemReport: (symptom) => ipcRenderer.invoke('telemetry:problem-report', { symptom: typeof symptom === 'string' ? symptom : '' }),
      reportRendererState: (state) => ipcRenderer.invoke('telemetry:renderer-state', {
        enabled: state?.enabled === true,
        ready: state?.ready === true,
        reason: state?.reason
      }),
      reportExportFailure: () => ipcRenderer.invoke('telemetry:renderer-export-failed'),
      // Only categories and a public room ID cross IPC, never the source URL or browser event.
      reportAssetFailure: ({ role, host, fallback, chatroomId, variant, reason }) =>
        ipcRenderer.invoke('telemetry:asset-load-failed', { role, host, fallback, chatroomId, variant, reason }).catch(() => false),
      // Relay OTLP JSON ExportTraceServiceRequest via IPC to bypass CORS
      exportTracesJson: (payload) => {
        try {
          if (!payload || typeof payload !== 'object') {
            return Promise.resolve({ ok: false, reason: 'invalid_json' });
          }
          // Minimal ExportTraceServiceRequest shape guard
          try {
            const rs = payload?.resourceSpans;
            if (!Array.isArray(rs) || rs.length === 0) {
              return Promise.resolve({ ok: false, reason: 'invalid_otlp_shape' });
            }
          } catch {}
          return ipcRenderer.invoke('otel:trace-export-json', payload);
        } catch {
          return Promise.resolve({ ok: false, reason: 'export_error' });
        }
      },
      // Read trace from Grafana Cloud Tempo via IPC
      readTrace: (traceId) => {
        try {
          if (typeof traceId !== 'string' || !/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) {
            return Promise.resolve({ success: false, reason: 'invalid_trace_id' });
          }
          return ipcRenderer.invoke('telemetry:readTrace', traceId);
        } catch {
          return Promise.resolve({ success: false, reason: 'receiver_unavailable' });
        }
      }
    });

    contextBridge.exposeInMainWorld("app", {
      minimize: () => ipcRenderer.send("minimize"),
      maximize: () => ipcRenderer.send("maximize"),
      close: () => ipcRenderer.send("close"),
      logout: () => ipcRenderer.invoke("logout"),
      getAppInfo: () => ipcRenderer.invoke("get-app-info"),
      alwaysOnTop: () => ipcRenderer.invoke("alwaysOnTop"),

      notificationSounds: {
        getAvailable: () => ipcRenderer.invoke("notificationSounds:getAvailable"),
        getSoundUrl: (soundFile) => ipcRenderer.invoke("notificationSounds:getSoundUrl", { soundFile }),
        openFolder: () => ipcRenderer.invoke("notificationSounds:openFolder"),
      },

      // Native "went live" notification. Main validates and sanitizes the payload.
      liveNotification: {
        show: ({ chatroomId, streamerName, streamTitle }) =>
          ipcRenderer.invoke("liveNotification:show", { chatroomId, streamerName, streamTitle }),
      },

      // Main asks the renderer to select a room (e.g. after a notification click).
      navigation: {
        onSelectChatroom: (callback) => {
          const listener = (_event, { chatroomId }) => callback(String(chatroomId));
          ipcRenderer.on("chatroom:select", listener);
          return () => ipcRenderer.removeListener("chatroom:select", listener);
        },
      },

      authDialog: {
        open: (data) => ipcRenderer.invoke("authDialog:open", { data }),
        auth: (data) => ipcRenderer.invoke("authDialog:auth", { data }),
        close: () => ipcRenderer.invoke("authDialog:close"),
      },

      userDialog: {
        open: (data) => ipcRenderer.invoke("userDialog:open", { data }),
        close: () => ipcRenderer.send("userDialog:close"),
        move: (x, y) => ipcRenderer.send("userDialog:move", { x, y }),
        pin: (pinState) => ipcRenderer.invoke("userDialog:pin", pinState),
        onData: (callback) => {
          const handler = (_, data) => {
            callback(data);
          };

          ipcRenderer.on("userDialog:data", handler);
          return () => ipcRenderer.removeListener("userDialog:data", handler);
        },
        // Main clears the hidden card between users; the next data waits for it.
        onReset: (callback) => {
          const handler = () => callback();
          ipcRenderer.on("userDialog:reset", handler);
          return () => ipcRenderer.removeListener("userDialog:reset", handler);
        },
        // The card has committed its data to the DOM and may be shown.
        rendered: (renderToken) => ipcRenderer.send("userDialog:rendered", { renderToken }),
        // Opener of a Twitch card: updates rows or local mute state, scoped to the current card session.
        update: (sessionId, logs, muted) => ipcRenderer.send("userDialog:update", { sessionId, logs, muted }),
        onTwitchMuteRequest: (callback) => {
          const handler = (_, request) => callback(request);
          ipcRenderer.on("userDialog:twitchMuteRequest", handler);
          return () => ipcRenderer.removeListener("userDialog:twitchMuteRequest", handler);
        },
        twitchMuteResult: (sessionId, requestId, ok) =>
          ipcRenderer.send("userDialog:twitchMuteResult", { sessionId, requestId, ok }),
        // Opener of a Twitch card: the dialog asked to time out, ban or unban the sender; answer `{ ok, reason? }`.
        onTwitchModerateRequest: (callback) => {
          const handler = (_, request) => callback(request);
          ipcRenderer.on("userDialog:twitchModerateRequest", handler);
          return () => ipcRenderer.removeListener("userDialog:twitchModerateRequest", handler);
        },
        twitchModerateResult: (sessionId, requestId, result) =>
          ipcRenderer.send("userDialog:twitchModerateResult", { sessionId, requestId, ok: result.ok === true, reason: result.reason }),
        // Dialog: time out (`duration` in seconds), ban or unban the active card's sender, never an arbitrary user.
        twitchModerate: (sessionId, { action, duration, reason }) =>
          ipcRenderer.invoke("userDialog:twitchModerate", { sessionId, action, duration, reason }),
        // Dialog: set the local mute for the active card's sender, never an arbitrary user.
        setTwitchMuted: (sessionId, muted) => ipcRenderer.invoke("userDialog:setTwitchMuted", { sessionId, muted }),
        invalidate: (sessionId) => ipcRenderer.send("userDialog:invalidate", { sessionId }),
        onClosed: (callback) => {
          const handler = (_, sessionId) => callback(sessionId);
          ipcRenderer.on("userDialog:closed", handler);
          return () => ipcRenderer.removeListener("userDialog:closed", handler);
        },
        // Dialog: the card's current rows, scoped to the session that `onData` delivered.
        onUpdate: (callback) => {
          const handler = (_, update) => callback(update);
          ipcRenderer.on("userDialog:update", handler);
          return () => ipcRenderer.removeListener("userDialog:update", handler);
        },
      },

      chattersDialog: {
        open: (data) => ipcRenderer.invoke("chattersDialog:open", { data }),
        close: () => ipcRenderer.invoke("chattersDialog:close"),
        // Dialog: asks the opener to show the Twitch card for a listed sender of this session's room.
        openTwitchUser: (sessionId, userId) => ipcRenderer.send("chattersDialog:openTwitchUser", { sessionId, userId }),
        // Opener: called with { sessionId, userId } when the dialog asks for a Twitch card.
        onTwitchUser: (callback) => {
          const handler = (_, request) => callback(request);
          ipcRenderer.on("chattersDialog:twitchUser", handler);
          return () => ipcRenderer.removeListener("chattersDialog:twitchUser", handler);
        },
        onData: (callback) => {
          const handler = (_, data) => callback(data);

          ipcRenderer.on("chattersDialog:data", handler);
          return () => ipcRenderer.removeListener("chattersDialog:data", handler);
        },
        // Opener: sends changed provider lists (append deltas or full snapshots), a sequence and/or the combined
        // messages-per-second rate for this opening of the dialog, not the underlying chat rows.
        update: (sessionId, { sequence, kick, twitch, messagesPerSecond }) =>
          ipcRenderer.send("chattersDialog:update", { sessionId, sequence, kick, twitch, messagesPerSecond }),
        // Opener: main could not prove a delta's base list and asks for a full snapshot.
        onResync: (callback) => {
          const handler = (_, request) => callback(request);
          ipcRenderer.on("chattersDialog:resync", handler);
          return () => ipcRenderer.removeListener("chattersDialog:resync", handler);
        },
        // Opener: called with the session ID when the dialog closes or switches to another opening.
        onClosed: (callback) => {
          const handler = (_, sessionId) => callback(sessionId);
          ipcRenderer.on("chattersDialog:closed", handler);
          return () => ipcRenderer.removeListener("chattersDialog:closed", handler);
        },
        // Dialog: receives the updated Kick and/or Twitch lists, scoped to the current session ID.
        onUpdate: (callback) => {
          const handler = (_, lists) => callback(lists);
          ipcRenderer.on("chattersDialog:update", handler);
          return () => ipcRenderer.removeListener("chattersDialog:update", handler);
        },
        // Dialog: main could not apply an update to this dialog's lists and should ask the opener to resend.
        requestResync: (sessionId) => ipcRenderer.send("chattersDialog:requestResync", { sessionId }),
      },

      settingsDialog: {
        open: (data) => ipcRenderer.invoke("settingsDialog:open", { data }),
        close: () => ipcRenderer.invoke("settingsDialog:close"),
        onData: (callback) => {
          const handler = (_, data) => callback(data);

          ipcRenderer.on("settingsDialog:data", handler);
          return () => ipcRenderer.removeListener("settingsDialog:data", handler);
        },
        // Main asks the renderer to open Settings (e.g. from the tray) so it can attach its room roster.
        onOpenRequest: (callback) => {
          const handler = () => callback();
          ipcRenderer.on("settingsDialog:open-request", handler);
          return () => ipcRenderer.removeListener("settingsDialog:open-request", handler);
        },
      },

      searchDialog: {
        open: (data) => ipcRenderer.invoke("searchDialog:open", { data }),
        close: () => ipcRenderer.invoke("searchDialog:close"),
        onData: (callback) => {
          const handler = (_, data) => {
            callback(data);
          };
          ipcRenderer.on("searchDialog:data", handler);
          return () => ipcRenderer.removeListener("searchDialog:data", handler);
        },
      },

      modActions: {
        getBanUser: (channelName, username) =>
          kickModerationWithAuth((token, session) => getBanUser(channelName, username, token, session)),
        getUnbanUser: (channelName, username) =>
          kickModerationWithAuth((token, session) => getUnbanUser(channelName, username, token, session)),
        getTimeoutUser: (channelName, username, banDuration) =>
          kickModerationWithAuth((token, session) => getTimeoutUser(channelName, username, banDuration, token, session)),
        getDeleteMessage: (chatroomId, messageId) =>
          withAuth((token, session) => getDeleteMessage(chatroomId, messageId, token, session)),
      },

      reply: {
        // data: { chatroomId, composerId, message }. composerId is null for dialog origins (search, user, thread); main validates it.
        open: (data) => ipcRenderer.invoke("reply:open", { data }),
        onData: (callback) => {
          const handler = (_, data) => callback(data);

          ipcRenderer.on("reply:data", handler);
          return () => ipcRenderer.removeListener("reply:data", handler);
        },
      },

      provider: {
        refresh: (provider) => ipcRenderer.invoke("provider:refresh", { provider }),
      },

      update: {
        checkForUpdates: () => ipcRenderer.invoke("autoUpdater:check"),
        downloadUpdate: () => ipcRenderer.invoke("autoUpdater:download"),
        installUpdate: () => ipcRenderer.invoke("autoUpdater:install"),
        onUpdate: (callback) => {
          const handler = (event, update) => callback(update);
          ipcRenderer.on("autoUpdater:status", handler);
          return () => ipcRenderer.removeListener("autoUpdater:status", handler);
        },
        onDismiss: (callback) => {
          const handler = () => callback();
          ipcRenderer.on("autoUpdater:dismiss", handler);
          return () => ipcRenderer.removeListener("autoUpdater:dismiss", handler);
        },
      },

      logs: {
        get: (data) => ipcRenderer.invoke("chatLogs:get", { data }),
        add: (data) => ipcRenderer.invoke("chatLogs:add", { data }),
        updateDeleted: (chatroomId, messageId) => ipcRenderer.invoke("logs:updateDeleted", { chatroomId, messageId }),
        onUpdate: (callback) => {
          const handler = (_, data) => callback(data);

          ipcRenderer.on("chatLogs:updated", handler);
          return () => ipcRenderer.removeListener("chatLogs:updated", handler);
        },
      },

      replyLogs: {
        get: (data) => ipcRenderer.invoke("replyLogs:get", { data }),
        add: (data) => ipcRenderer.invoke("replyLogs:add", data),
        updateDeleted: (chatroomId, messageId) => ipcRenderer.invoke("replyLogs:updateDeleted", { chatroomId, messageId }),
        clear: (data) => ipcRenderer.invoke("replyLogs:clear", { data }),
        onUpdate: (callback) => {
          const handler = (_, data) => callback(data);

          ipcRenderer.on("replyLogs:updated", handler);
          return () => ipcRenderer.removeListener("replyLogs:updated", handler);
        },
      },

      replyThreadDialog: {
        open: (data) => ipcRenderer.invoke("replyThreadDialog:open", { data }),
        close: () => ipcRenderer.invoke("replyThreadDialog:close"),
        onData: (callback) => {
          const handler = (_, data) => callback(data);

          ipcRenderer.on("replyThreadDialog:data", handler);
          return () => ipcRenderer.removeListener("replyThreadDialog:data", handler);
        },
        // Kick dialog: compose for the session from onData. Resolves on confirmation, rejection or uncertainty,
        // not API acceptance: { ok: true } or { ok: false, code }.
        kickSend: (sessionId, text) => ipcRenderer.invoke("replyThreadDialog:kick-send", { sessionId, text }),
        // Main chat window: receives { sessionId, requestId, chatroomId, accountId, metadata, text } and returns
        // an outcome for that session and request. The subscription returns an unsubscribe.
        onKickSendRequest: (callback) => {
          const handler = (_, request) => callback(request);
          ipcRenderer.on("replyThreadDialog:kick-send-request", handler);
          return () => ipcRenderer.removeListener("replyThreadDialog:kick-send-request", handler);
        },
        kickSendResult: (sessionId, requestId, result) =>
          ipcRenderer.send("replyThreadDialog:kick-send-result", { sessionId, requestId, result }),
        // Opener of a Twitch thread: replaces the thread's rows, ends the thread, learns when its window is gone, and
        // answers the replies the window sends through main. Main accepts these only for the session ID it returned
        // `true` for.
        twitchUpdate: (sessionId, thread) => ipcRenderer.send("replyThreadDialog:twitch-update", { sessionId, thread }),
        twitchInvalidate: (sessionId) => ipcRenderer.send("replyThreadDialog:twitch-invalidate", { sessionId }),
        twitchSendResult: (sessionId, requestId, result) =>
          ipcRenderer.send("replyThreadDialog:twitch-send-result", { sessionId, requestId, result }),
        onTwitchClosed: (callback) => {
          const handler = (_, sessionId) => callback(sessionId);
          ipcRenderer.on("replyThreadDialog:twitch-closed", handler);
          return () => ipcRenderer.removeListener("replyThreadDialog:twitch-closed", handler);
        },
        onTwitchSendRequest: (callback) => {
          const handler = (_, request) => callback(request);
          ipcRenderer.on("replyThreadDialog:twitch-send-request", handler);
          return () => ipcRenderer.removeListener("replyThreadDialog:twitch-send-request", handler);
        },
        // Thread window: the thread's current rows, scoped to the session that `onData` delivered, and a reply
        // composed in it. The answer is the outcome the main window reports for the send.
        onTwitchUpdate: (callback) => {
          const handler = (_, update) => callback(update);
          ipcRenderer.on("replyThreadDialog:twitch-update", handler);
          return () => ipcRenderer.removeListener("replyThreadDialog:twitch-update", handler);
        },
        twitchSend: (sessionId, text, targetId) =>
          ipcRenderer.invoke("replyThreadDialog:twitch-send", { sessionId, text, targetId }),
      },

      // Open Graph previews for chat links ("All links" previews), fetched in main
      linkPreview: {
        get: (url) => ipcRenderer.invoke("linkPreview:get", url),
      },

      // Optional Twitch account and chat transport; all work happens in main.
      twitch: createTwitchBridge(ipcRenderer),

      // Kick API
      kick: {
        realtime: {
          setRooms: (rooms) => ipcRenderer.invoke("kick:realtime:set-rooms", rooms),
          retry: (roomId) => ipcRenderer.invoke("kick:realtime:retry", roomId),
          networkRecovered: () => ipcRenderer.invoke("kick:realtime:network-recovered"),
          onEvent: (callback) => {
            const handler = (_, event) => callback(event);
            ipcRenderer.on("kick:realtime:event", handler);
            return () => ipcRenderer.removeListener("kick:realtime:event", handler);
          },
        },
        initialLoad: {
          begin7tvGlobalEmoteScope: () => {
            const id = ++nextStvGlobalEmoteScope;
            stvGlobalEmoteScopes.set(id, createGlobalEmoteLoader(revalidatePublicEmotes));
            return id;
          },
          end7tvGlobalEmoteScope: (id) => {
            stvGlobalEmoteScopes.delete(id);
          },
          channelEmotes: (slug) => initialLoadResult(() => getKickEmotes(slug, revalidatePublicEmotes)),
          channel7tvEmotes: async (userId, emoteScope) => {
            let emotes;
            let hasProducerFailure = false;
            const loadGlobalEmotes = stvGlobalEmoteScopes.get(emoteScope);
            const result = await initialLoadResult(async () => {
              const produced = await getChannelEmotesResult(userId, "kick", loadGlobalEmotes
                ? { ...revalidateEmotes, loadGlobalEmotes } : revalidateEmotes);
              emotes = produced.emotes;
              if (produced.failure) {
                hasProducerFailure = true;
                throw produced.failure.error ?? { response: { status: produced.failure.status } };
              }
              return emotes;
            });
            return hasProducerFailure ? { ...result, value: emotes } : result;
          },
          messages: (channelID) => initialLoadResult(async () =>
            sanitizeAxiosResponse(await getInitialChatroomMessages(channelID))),
          chatroomInfo: (slug) => initialLoadResult(() => getChannelChatroomInfo(slug)),
          selfChatroomInfo: (slug) => initialLoadResult(async () =>
            sanitizeAxiosResponse(await withAuth((token, session) => getSelfChatroomInfo(slug, token, session)))),
          pollInfo: (slug) => initialLoadResult(async () =>
            sanitizeAxiosResponse(await getInitialPollInfo(slug, authSession.token, authSession.session))),
        },
        getChannelInfo,
        getChannelChatroomInfo,
        // Works signed out; signed in, the poll also carries the account's own vote.
        getInitialPollInfo: async (channelName) =>
          sanitizeAxiosResponse(await getInitialPollInfo(channelName, authSession.token, authSession.session)),
        sendMessage: (channelId, message) =>
          sendChatWithAuth((token, session) => sendMessageToChannel(channelId, message, token, session)),
        sendReply: (channelId, message, metadata = {}) =>
          sendChatWithAuth((token, session) => sendReplyToChannel(channelId, message, metadata, token, session)),
        getSilencedUsers: () => withAuth((token, session) => getSilencedUsers(token, session)),
        // null means signed out (no saved session, or Kick refused it); any other failure throws so the
        // caller keeps the account and retries instead of showing a signed-out state.
        getSelfInfo: async () => {
          try {
            const response = await withAuth(readSelfInfo);
            return response?.data || null;
          } catch (error) {
            const status = error?.response?.status;
            if (status === 401 || status === 403) return null;
            console.error("Error fetching user data:", error);
            throw new Error("Kick profile unavailable");
          }
        },
        getEmotes: (chatroomName) => getKickEmotes(chatroomName, refreshPublicEmotes),
        getSelfChatroomInfo: async (chatroomName) => {
          const response = await withAuth((token, session) => getSelfChatroomInfo(chatroomName, token, session));
          return sanitizeAxiosResponse(response);
        },
        getUserChatroomInfo: async (chatroomName, username) => {
          const response = await getUserChatroomInfo(chatroomName, username);
          return sanitizeAxiosResponse(response);
        },
        getInitialChatroomMessages: async (channelID) => {
          const response = await getInitialChatroomMessages(channelID);
          return sanitizeAxiosResponse(response);
        },
        // Resolve to { status, data }, or null when signed out; a failed request rejects.
        getSilenceUser: async (userId) =>
          sanitizeAxiosResponse(await withAuth((token, session) => getSilenceUser(userId, token, session))),
        getUnsilenceUser: async (userId) =>
          sanitizeAxiosResponse(await withAuth((token, session) => getUnsilenceUser(userId, token, session))),
        getPinMessage: (data) => withAuth((token, session) => getPinMessage(data, token, session)),
        getUnpinMessage: (chatroomName) => withAuth((token, session) => getUnpinMessage(chatroomName, token, session)),
        // Resolves to Kick's response body, or null when signed out; rejects when Kick refuses the vote.
        getSubmitPollVote: (channelName, optionId) => {
          if (!Number.isInteger(optionId)) return Promise.reject(new TypeError("Invalid poll option"));
          return withAuth((token, session) => getSubmitPollVote(channelName, optionId, token, session));
        },
        // Resolves to the HTTP status, or null when signed out; rejects when Kick refuses the deletion.
        getDeletePoll: (channelName) => withAuth((token, session) => getDeletePoll(channelName, token, session)),
        // Each resolves to Kick's response body, or null when signed out; rejects when Kick refuses the request.
        getLatestPrediction: (channelName) => withAuth((token, session) => getLatestPrediction(channelName, token, session)),
        getChannelPoints: (channelName) => withAuth((token, session) => getChannelPoints(channelName, token, session)),
        getSubmitPredictionVote: (channelName, outcomeId, amount) => {
          if (typeof outcomeId !== "string" || !outcomeId) return Promise.reject(new TypeError("Invalid prediction outcome"));
          if (!Number.isInteger(amount) || amount < 10 || amount > 250_000) return Promise.reject(new RangeError("Invalid prediction amount"));
          return withAuth((token, session) => getSubmitPredictionVote(channelName, outcomeId, amount, token, session));
        },
        // Resolves to { viewers, showViewCount } or null; rejects on a non-integer id or a failed request.
        getLivestreamViewers: (livestreamId) => getLivestreamViewers(livestreamId),
        // Preview fields of a public Kick clip, or null when it does not exist; the id is validated in getClipInfo.
        getClipInfo: (clipId) => getClipInfo(clipId),
      },

      // kickChannelActions: {
      //   // Broadcaster Actions

      //   // Channel Commands
      //   getUpdateTitle: (channelName, title) => withAuth((token, session) => getUpdateTitle(channelName, title, token, session)),
      //   getClearChatroom: (channelName) => withAuth((token, session) => getClearChatroom(channelName, token, session)),
      //   getUpdateSlowmode: (channelName, slowmodeOptions) =>
      //     withAuth((token, session) => getUpdateSlowmode(channelName, slowmodeOptions, token, session)),
      // },

      // 7TV API
      stv: {
        getChannelEmotes: (channelId, platform) => getChannelEmotes(channelId, platform, refreshEmotes),
        // A scope shares one 7TV global read across every room's hydrate load for the
        // signed-in session (see `begin7tvGlobalEmoteScope`); manual refreshes stay unscoped.
        begin7tvGlobalEmoteScope: () => {
          const id = ++nextStvGlobalEmoteScope;
          stvGlobalEmoteScopes.set(id, createGlobalEmoteLoader(revalidatePublicEmotes));
          return id;
        },
        end7tvGlobalEmoteScope: (id) => {
          stvGlobalEmoteScopes.delete(id);
        },
        // Channel and global sets with a plain `failed` flag; never the error. A partial result keeps its sets.
        // An `emoteScope` reuses that scope's shared global read; without one the global set is fetched fresh.
        getChannelEmotesResult: async (channelId, platform, emoteScope) => {
          try {
            const loadGlobalEmotes = stvGlobalEmoteScopes.get(emoteScope);
            const { emotes, failure } = await getChannelEmotesResult(channelId, platform, loadGlobalEmotes
              ? { ...revalidateEmotes, loadGlobalEmotes } : refreshEmotes);
            return { emotes: Array.isArray(emotes) ? emotes : [], failed: !!failure };
          } catch {
            return { emotes: [], failed: true };
          }
        },
        // The non-empty 7TV personal emote sets of a Kick user; empty when they have none or 7TV is unreachable.
        getUserPersonalEmoteSets: async (kickUserId) => {
          const id = Number(kickUserId);
          if (!Number.isSafeInteger(id) || id <= 0) return [];
          const profile = await getUserStvProfile(id);
          return profile?.emoteSets?.filter((set) => set.type === "personal" && set.emotes?.length) || [];
        },
      },

      // Utility functions
      utils: {
        openExternal: (url) => shell.openExternal(url),
        // `platform` is "kick" (a channel slug, the default) or "twitch" (a channel login).
        launchStreamlink: async (username, platform = "kick") =>
          await ipcRenderer.invoke("streamlink:launch", { username, platform }),
        checkStreamlinkAvailable: async () => await ipcRenderer.invoke("streamlink:checkAvailable"),
        showNotification: async (options) => await ipcRenderer.invoke("utils:showNotification", options),
      },

      store: {
        get: async (key) => await ipcRenderer.invoke("store:get", { key }),
        set: async (key, value) => await ipcRenderer.invoke("store:set", { key, value }),
        delete: async (key) => await ipcRenderer.invoke("store:delete", { key }),
        onUpdate: (callback) => {
          const handler = (_, data) => callback(data);
          ipcRenderer.on("store:updated", handler);
          return () => ipcRenderer.removeListener("store:updated", handler);
        },
      },

      // Authentication utilities
      auth: {
        isValidToken: () => tokenManager.isValidToken(),
        clearTokens: () => tokenManager.clearTokens(),
        getToken: () => tokenManager.getToken(),
        // Public account identity for self-action guards, not the credentials used for mutations.
        getKickAccountId: () => kickAccountId,
        // Validated in-memory presence identity for the active session, or null.
        getPresenceIdentity: () => presenceIdentity && sessionStillSaved() ? presenceIdentity : null,
        // Main chat only: delivers the current validated personal sets immediately, then profile changes and clears.
        onPersonalEmoteSets: (callback) => {
          if (typeof callback !== "function") return () => {};
          personalEmoteSetsListeners.add(callback);
          const sets = kickAccountId && sessionStillSaved() ? parsePersonalSets(readCurrentPersonalSets()) : [];
          notifyAuthListener(callback, sets);
          return () => personalEmoteSetsListeners.delete(callback);
        },
        // Calls back when the validated account id changes; returns an unsubscribe.
        onKickAccountId: (callback) => {
          if (typeof callback !== "function") return () => {};
          kickAccountIdListeners.add(callback);
          return () => kickAccountIdListeners.delete(callback);
        },
        // Calls back when the validated presence identity changes; returns an unsubscribe.
        onPresenceIdentity: (callback) => {
          if (typeof callback !== "function") return () => {};
          presenceIdentityListeners.add(callback);
          return () => presenceIdentityListeners.delete(callback);
        },
      },

      // Telemetry utilities
      telemetry: {
        recordSendOutcome: (payload) =>
          ipcRenderer.invoke("telemetry:recordSendOutcome", payload),
        // Fixed failure categories; current consent is enforced in main, not inferred from renderer SDK state.
        recordRuntimeFailure: reportRuntimeFailure,
        recordTransportEvent: ({ transport, state, attempt, delayMs, code, reason } = {}) =>
          reportRuntimeEvent({ kind: 'transport', transport, state, attempt, delayMs, code, reason }),
        recordStvRouteAnomaly: ({ result, setKind, matchCount, action } = {}) =>
          reportRuntimeEvent({ kind: 'stv_route_anomaly', result, setKind, matchCount, action }),
        // A chat list that stopped following without the reader scrolling. Fixed categories only.
        recordFollowStopped: ({ cause, distance, list } = {}) =>
          reportRuntimeEvent({ kind: 'follow_stopped', cause, distance, list }),
        // A Twitch room part that failed to load. Main validates every field and drops anything else.
        recordTwitchHydrateFailure: ({ broadcasterId, part, attempt, exhausted, errorType } = {}) =>
          reportRuntimeEvent({ kind: 'twitch_hydrate_failure', broadcasterId, part, attempt, exhausted, errorType }),
        recordError: (error, context) =>
          ipcRenderer.invoke("telemetry:recordError", { error, context }),
        recordRendererSnapshot: (snapshot) =>
          ipcRenderer.invoke("telemetry:recordRendererSnapshot", snapshot),
        recordConnectionError: (chatroomId, errorType) =>
          ipcRenderer.invoke("telemetry:recordConnectionError", { chatroomId, errorType }),
        recordMessageReceived: (chatroomId, messageType, streamerName) =>
          ipcRenderer.invoke("telemetry:recordMessageReceived", { chatroomId, messageType, streamerName }),
        recordReconnection: (chatroomId, reason) =>
          ipcRenderer.invoke("telemetry:recordReconnection", { chatroomId, reason }),
        recordAPIRequest: (endpoint, method, statusCode, duration) =>
          ipcRenderer.invoke("telemetry:recordAPIRequest", { endpoint, method, statusCode, duration }),
        recordSevenTVConnectionHealth: (chatroomsCount, connectionsCount, state) =>
          ipcRenderer.invoke("telemetry:recordSevenTVConnectionHealth", { chatroomsCount, connectionsCount, state }),
        recordSevenTVWebSocketCreated: (chatroomId, emoteSets) =>
          ipcRenderer.invoke("telemetry:recordSevenTVWebSocketCreated", { chatroomId, emoteSets }),
        recordSevenTVEmoteUpdate: (chatroomId, pulled, pushed, updated, duration) =>
          ipcRenderer.invoke("telemetry:recordSevenTVEmoteUpdate", { chatroomId, pulled, pushed, updated, duration }),
        recordSevenTVEmoteChanges: (chatroomId, added, removed, updated, setType) =>
          ipcRenderer.invoke("telemetry:recordSevenTVEmoteChanges", { chatroomId, added, removed, updated, setType }),
        recordChatroomSwitch: (fromChatroomId, toChatroomId, duration) =>
          ipcRenderer.invoke("telemetry:recordChatroomSwitch", { fromChatroomId, toChatroomId, duration }),
        
        // Phase 4: User Analytics methods
        startUserSession: (sessionId, userId) =>
          ipcRenderer.invoke("telemetry:startUserSession", { sessionId, userId }),
        endUserSession: (sessionId) =>
          ipcRenderer.invoke("telemetry:endUserSession", { sessionId }),
        recordUserAction: (sessionId, actionType, context) =>
          ipcRenderer.invoke("telemetry:recordUserAction", { sessionId, actionType, context }),
        recordFeatureUsage: (sessionId, featureName, action, context) =>
          ipcRenderer.invoke("telemetry:recordFeatureUsage", { sessionId, featureName, action, context }),
        recordChatEngagement: (sessionId, engagementSeconds) =>
          ipcRenderer.invoke("telemetry:recordChatEngagement", { sessionId, engagementSeconds }),
        recordConnectionQuality: (sessionId, quality, eventType) =>
          ipcRenderer.invoke("telemetry:recordConnectionQuality", { sessionId, quality, eventType }),
        getUserAnalyticsData: () =>
          ipcRenderer.invoke("telemetry:getUserAnalyticsData"),
        getUserActionTypes: () =>
          ipcRenderer.invoke("telemetry:getUserActionTypes"),
        
        // Phase 4: Performance Budget methods
        monitorUIInteraction: (interactionType, executionTime, context) =>
          ipcRenderer.invoke("telemetry:monitorUIInteraction", { interactionType, executionTime, context }),
        monitorComponentRender: (componentName, renderTime, context) =>
          ipcRenderer.invoke("telemetry:monitorComponentRender", { componentName, renderTime, context }),
        monitorWebSocketLatency: (latency, context) =>
          ipcRenderer.invoke("telemetry:monitorWebSocketLatency", { latency, context }),
        monitorMemoryUsage: (memoryMB, context) =>
          ipcRenderer.invoke("telemetry:monitorMemoryUsage", { memoryMB, context }),
        monitorCPUUsage: (cpuPercent, context) =>
          ipcRenderer.invoke("telemetry:monitorCPUUsage", { cpuPercent, context }),
        monitorBundleSize: (bundleName, sizeKB) =>
          ipcRenderer.invoke("telemetry:monitorBundleSize", { bundleName, sizeKB }),
        getPerformanceData: () =>
          ipcRenderer.invoke("telemetry:getPerformanceData"),
        
        // Memory management methods
        cleanupOldSessions: (maxAgeMs) =>
          ipcRenderer.invoke("telemetry:cleanupOldSessions", { maxAgeMs }),
        forceCleanupSessions: () =>
          ipcRenderer.invoke("telemetry:forceCleanupSessions"),
        getAnalyticsMemoryStats: () =>
          ipcRenderer.invoke("telemetry:getAnalyticsMemoryStats"),
      },
    });
   } catch (error) {
    console.error("Failed to expose APIs:", error);
    void reportRuntimeFailure('preload_initialize', error?.name);
    contextBridge.exposeInMainWorld("app", {
      store: {
        get: async () => undefined,
        set: async () => {},
        delete: async () => {},
        onUpdate: () => () => {},
      },
    });
  }
  } else {
    window.electron = electronAPI;
  }
} catch (error) {
  console.error("Preload script failed:", error);
  void reportRuntimeFailure('preload_initialize', error?.name);
  if (process.contextIsolated) {
    contextBridge.exposeInMainWorld("app", {
      store: {
        get: async () => undefined,
        set: async () => {},
        delete: async () => {},
        onUpdate: () => () => {},
      },
    });
  } else {
    window.electron = electronAPI;
  }
}

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dialogPages = new Set(["auth", "settings", "search", "chatters", "user", "replyThread"]);

// A preload runs on navigation too. Match the app file (not just its basename), or the configured dev server page.
export function dialogPageForUrl(href, rendererDir, devUrl) {
  try {
    const url = new URL(href);
    const file = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    if (!file.endsWith(".html")) return null;
    const page = file.slice(0, -5);
    if (!dialogPages.has(page)) return null;
    if (url.protocol === "file:" && !url.host) {
      return resolve(fileURLToPath(url)) === resolve(rendererDir, file) ? page : null;
    }
    if (!devUrl) return null;
    const expected = new URL(`${devUrl}/${file}`);
    return url.protocol === expected.protocol && url.origin === expected.origin && url.pathname === expected.pathname
      ? page
      : null;
  } catch {
    return null;
  }
}

const retryDelays = [5_000, 15_000, 30_000, 60_000, 120_000];

// Only the user card uses the validated ID, to distinguish a self-card from someone the account can mute.
// A warm card keeps it in memory but never schedules session retries while hidden.
function createUserSession({ ipc, win, storage, readCredentials, readSelfInfo }) {
  let accountId = null;
  let timer;
  let attempt = 0;
  let paused = false;
  let checking = false;
  let unavailable = false;
  const listeners = new Set();
  const clearRetry = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const publishIdentity = (data) => {
    try {
      const channel = data.streamer_channel;
      if (channel?.user_id && storage.getItem("kickId") !== String(channel.user_id)) {
        storage.setItem("kickId", String(channel.user_id));
      }
      if (
        typeof channel?.slug === "string" &&
        storage.getItem("kickUsername")?.toLowerCase() !== channel.slug.toLowerCase()
      ) {
        storage.setItem("kickUsername", channel.slug);
      }
    } catch (error) {
      console.warn("[Dialog preload] Could not sync Kick identity:", error);
    }
    for (const listener of listeners) {
      try {
        listener(accountId);
      } catch (error) {
        console.error("[Dialog preload] Account listener failed:", error);
      }
    }
  };
  const arm = () => {
    if (!unavailable || paused || checking || timer !== undefined) return;
    timer = setTimeout(validate, retryDelays[Math.min(attempt++, retryDelays.length - 1)]);
  };

  async function validate() {
    if (paused || checking) return;
    clearRetry();
    checking = true;
    try {
      const { token, session } = await readCredentials();
      const { data } = token && session ? await readSelfInfo(token, session) : {};
      // Do not infer identity from the shared localStorage, which can still hold another account's data.
      accountId = data?.id ? String(data.id) : null;
      unavailable = false;
      if (accountId !== null) publishIdentity(data);
    } catch (error) {
      const status = error?.response?.status;
      unavailable = status !== 401 && status !== 403;
    } finally {
      checking = false;
      if (unavailable) {
        win.addEventListener("online", validate);
        arm();
      } else {
        win.removeEventListener("online", validate);
      }
    }
  }

  ipc.on("userDialog:reset", () => {
    paused = true;
    clearRetry();
  });
  ipc.on("userDialog:data", () => {
    if (!paused) return;
    paused = false;
    arm();
  });

  return {
    start: validate,
    auth: {
      getKickAccountId: () => accountId,
      onKickAccountId: (callback) => {
        if (typeof callback !== "function") return () => {};
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    },
  };
}

function createReadiness() {
  let ready = false;
  const listeners = new Set();
  const notify = (callback) => {
    const report = (error) => console.error("[Dialog preload] Readiness callback failed:", error);
    try {
      Promise.resolve(callback()).catch(report);
    } catch (error) {
      report(error);
    }
  };
  return {
    preload: {
      isReady: () => ready,
      onReady: (callback) => {
        if (typeof callback !== "function") return () => {};
        if (ready) {
          notify(callback);
          return () => {};
        }
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    },
    signal() {
      ready = true;
      for (const callback of listeners) notify(callback);
      listeners.clear();
    },
  };
}

const plainResponse = (response) => response && { status: response.status, data: response.data ?? null };

// These provider clients stay in the isolated renderer world so its network session, proxy and webRequest hooks
// still apply. The clients and saved session are loaded only for a dialog action that needs them.
export function createDialogPreload(page, { ipc, shell, win, storage, readCredentials, loadKick, loadStv }) {
  const invoke =
    (channel) =>
    (...args) =>
      ipc.invoke(channel, ...args);
  const send =
    (channel) =>
    (...args) =>
      ipc.send(channel, ...args);
  const listen =
    (channel, hasPayload = true) =>
    (callback) => {
      if (typeof callback !== "function") return () => {};
      const listener = hasPayload ? (_event, payload) => callback(payload) : () => callback();
      ipc.on(channel, listener);
      return () => ipc.removeListener(channel, listener);
    };
  const data = (channel) => (value) => ipc.invoke(channel, { data: value });
  const sessionCall = async (sendRequest) => {
    const { token, session } = await readCredentials();
    return token && session ? sendRequest(token, session) : null;
  };
  const authenticated =
    (method) =>
    (...args) =>
      sessionCall(async (token, session) => (await loadKick())[method](...args, token, session));
  const moderation =
    (method) =>
    async (...args) => {
      let status;
      try {
        status = await authenticated(method)(...args);
      } catch (error) {
        status = error?.response?.status;
      }
      if (status === null || status === 401) return { ok: false, reason: "signed_out" };
      if (Number.isInteger(status) && status >= 200 && status < 300) return { ok: true };
      if (status === 403) return { ok: false, reason: "forbidden" };
      if (status >= 400 && status < 500 && status !== 408) return { ok: false, reason: "rejected" };
      return { ok: false, reason: "uncertain" };
    };
  const userLookup = async (...args) => plainResponse(await (await loadKick()).getUserChatroomInfo(...args));
  const mute = (method) => async (id) => plainResponse(await authenticated(method)(id));
  const messageActions = () => ({
    userDialog: { open: data("userDialog:open") },
    reply: { open: data("reply:open") },
    linkPreview: { get: invoke("linkPreview:get") },
    kick: {
      getUserChatroomInfo: userLookup,
      getClipInfo: async (id) => (await loadKick()).getClipInfo(id),
      getPinMessage: async (message) => plainResponse(await authenticated("getPinMessage")(message)),
    },
  });
  const moderateMessages = () => ({
    getBanUser: moderation("getBanUser"),
    getUnbanUser: moderation("getUnbanUser"),
    getTimeoutUser: moderation("getTimeoutUser"),
    getDeleteMessage: authenticated("getDeleteMessage"),
  });
  const assetTelemetry = () => ({
    reportAssetFailure: ({ role, host, fallback, chatroomId, variant, reason }) =>
      ipc.invoke("telemetry:asset-load-failed", { role, host, fallback, chatroomId, variant, reason }).catch(() => false),
  });

  const store = {
    get: (key) => ipc.invoke("store:get", { key }),
    onUpdate: listen("store:updated"),
  };
  const readiness = createReadiness();
  const app = { store };
  const globals = { app, preload: readiness.preload };
  let userSession;
  switch (page) {
    case "auth":
      app.authDialog = { auth: data("authDialog:auth"), close: invoke("authDialog:close") };
      break;
    case "settings":
      store.set = (key, value) => ipc.invoke("store:set", { key, value });
      app.settingsDialog = { close: invoke("settingsDialog:close"), onData: listen("settingsDialog:data") };
      app.getAppInfo = invoke("get-app-info");
      app.logout = invoke("logout");
      app.authDialog = { open: data("authDialog:open") };
      app.kick = { getUnsilenceUser: mute("getUnsilenceUser") };
      app.utils = {
        openExternal: (url) => shell.openExternal(url),
        checkStreamlinkAvailable: invoke("streamlink:checkAvailable"),
      };
      app.notificationSounds = {
        getAvailable: invoke("notificationSounds:getAvailable"),
        getSoundUrl: (soundFile) => ipc.invoke("notificationSounds:getSoundUrl", { soundFile }),
        openFolder: invoke("notificationSounds:openFolder"),
      };
      app.twitch = {
        status: invoke("twitch:status"),
        login: invoke("twitch:login"),
        cancel: invoke("twitch:cancel"),
        logout: invoke("twitch:logout"),
        setElevated: invoke("twitch:elevated"),
        setModeration: invoke("twitch:moderation"),
        onStatus: listen("twitch:statusChanged"),
        muted: invoke("twitch:muted"),
        unmute: (accountId, userId) => ipc.invoke("twitch:unmute", { accountId, userId }),
        onMutedChanged: listen("twitch:mutedChanged"),
      };
      globals.telemetry = {
        getHealth: invoke("telemetry:get-health"),
        onHealthChange: listen("telemetry:health-changed"),
        runDiagnostic: invoke("telemetry:run-diagnostic"),
        createProblemReport: (symptom) =>
          ipc.invoke("telemetry:problem-report", { symptom: typeof symptom === "string" ? symptom : "" }),
      };
      break;
    case "search":
      Object.assign(app, messageActions());
      app.searchDialog = { close: invoke("searchDialog:close"), onData: listen("searchDialog:data") };
      break;
    case "chatters":
      app.chattersDialog = {
        close: invoke("chattersDialog:close"),
        onData: listen("chattersDialog:data"),
        onUpdate: listen("chattersDialog:update"),
        requestResync: (sessionId) => ipc.send("chattersDialog:requestResync", { sessionId }),
        openTwitchUser: (sessionId, userId) => ipc.send("chattersDialog:openTwitchUser", { sessionId, userId }),
      };
      app.kick = {
        getUserChatroomInfo: userLookup,
        getLivestreamViewers: async (id) => (await loadKick()).getLivestreamViewers(id),
      };
      app.userDialog = { open: data("userDialog:open") };
      break;
    case "user":
      Object.assign(app, messageActions());
      Object.assign(app.userDialog, {
        close: send("userDialog:close"),
        pin: invoke("userDialog:pin"),
        onData: listen("userDialog:data"),
        onReset: listen("userDialog:reset", false),
        rendered: (renderToken) => ipc.send("userDialog:rendered", { renderToken }),
        onUpdate: listen("userDialog:update"),
        setTwitchMuted: (sessionId, muted) => ipc.invoke("userDialog:setTwitchMuted", { sessionId, muted }),
        twitchModerate: (sessionId, { action, duration, reason }) =>
          ipc.invoke("userDialog:twitchModerate", { sessionId, action, duration, reason }),
      });
      app.logs = { get: data("chatLogs:get"), onUpdate: listen("chatLogs:updated") };
      app.replyLogs = { get: data("replyLogs:get") };
      app.replyThreadDialog = { open: data("replyThreadDialog:open") };
      app.kick.getSilenceUser = mute("getSilenceUser");
      app.kick.getUnsilenceUser = mute("getUnsilenceUser");
      app.modActions = moderateMessages();
      app.stv = {
        getUserPersonalEmoteSets: async (userId) => {
          const id = Number(userId);
          if (!Number.isSafeInteger(id) || id <= 0) return [];
          const profile = await (await loadStv()).getUserStvProfile(id);
          return profile?.emoteSets?.filter((set) => set.type === "personal" && set.emotes?.length) || [];
        },
      };
      userSession = createUserSession({
        ipc,
        win,
        storage,
        readCredentials,
        readSelfInfo: async (token, session) => (await loadKick()).getSelfInfo(token, session),
      });
      app.auth = userSession.auth;
      globals.telemetry = assetTelemetry();
      break;
    case "replyThread":
      Object.assign(app, messageActions());
      app.kick.getEmotes = async (channelName) => (await loadKick()).getKickEmotes(channelName);
      app.modActions = moderateMessages();
      app.replyLogs = { onUpdate: listen("replyLogs:updated") };
      app.replyThreadDialog = {
        close: invoke("replyThreadDialog:close"),
        onData: listen("replyThreadDialog:data"),
        onTwitchUpdate: listen("replyThreadDialog:twitch-update"),
        kickSend: (sessionId, text) => ipc.invoke("replyThreadDialog:kick-send", { sessionId, text }),
        twitchSend: (sessionId, text, targetId) =>
          ipc.invoke("replyThreadDialog:twitch-send", { sessionId, text, targetId }),
      };
      globals.telemetry = assetTelemetry();
      break;
  }

  const syncSettings = async () => {
    try {
      const settings = await store.get();
      if (settings && typeof settings === "object") storage.setItem("settings", JSON.stringify(settings));
    } catch (error) {
      console.warn("[Dialog preload] Could not sync settings:", error);
    }
  };
  return {
    globals,
    async start() {
      try {
        await Promise.all([syncSettings(), userSession?.start()]);
      } finally {
        readiness.signal();
      }
    },
  };
}

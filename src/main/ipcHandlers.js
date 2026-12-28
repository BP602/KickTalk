import fs from "fs";
import os from "os";
import http from "http";
import https from "https";
import { randomUUID, randomBytes } from "crypto";
import { spawn, spawnSync } from "child_process";
import { join, basename, resolve } from "path";
import { fileURLToPath } from "node:url";
import { forwardReplyOpen } from "./replyOpen";
import {
  applyChattersUpdate,
  chattersOpenPayload,
  chattersUpdatePayload,
  commitChattersUpdate,
  createChattersSession,
  relayChattersTwitchUser,
} from "./services/chattersPayload.js";
import { twitchUserCardLogs, twitchUserCardOpenPayload } from "./services/twitchUserCardPayload.js";
import {
  twitchReplyThreadOpenPayload,
  twitchReplyThreadSendRequest,
  twitchReplyThreadSendResult,
  twitchReplyThreadUpdate,
} from "./services/twitchReplyThreadPayload.js";
import { registerTwitchIpc } from "./services/twitch/ipc.js";
import { validModerationAction } from "./services/twitch/helix.js";
import { createLiveNotifier } from "./services/liveNotification.cjs";
import { createLinkPreviewFetcher } from "./services/linkPreview.cjs";
import { buildStreamlinkArgs } from "./services/streamlinkArgs.cjs";
import { telemetryHealth, configurationReason } from "./services/telemetryHealth.cjs";
import { PROBLEM_SYMPTOMS, createProblemReport } from "./services/problemReport.cjs";
import { sanitizeRendererExport } from "./services/rendererTraceSanitizer.cjs";
import { CHAT_ERROR_CODES } from "../../utils/constants";
import { DEFAULT_ZOOM_FACTOR, getZoomShortcutAction, normalizeZoomFactor, stepZoomFactor } from "./zoom";

const WINDOW_SETTINGS_SAVE_DELAY_MS = 250;
const WINDOW_BOUNDS_KEY = "lastMainWindowState";
const WINDOW_BOUNDS_PREFIX = `${WINDOW_BOUNDS_KEY}.`;
const WINDOW_BOUNDS_FIELDS = ["x", "y", "width", "height"];

// True when `url` is the file: URL of `file`. Paths are compared decoded: Chromium commits a file: URL with characters
// such as "~" literal (Windows portable builds unpack under the short temp path C:\Users\NAME~1\...), while
// pathToFileURL percent-encodes them, so comparing URL text would reject the app's own page.
const isAppFileUrl = (url, file) => {
  if (url?.protocol !== "file:" || url.host !== "") return false;
  try {
    return resolve(fileURLToPath(url)) === resolve(file);
  } catch {
    return false;
  }
};

// Reusable crypto-grade request ID generator
const genRequestId = () => {
  try {
    if (typeof randomUUID === 'function') return randomUUID();
  } catch {}
  try {
    return randomBytes(16).toString('hex');
  } catch {}
  // Fallback (should rarely be used)
  return Math.random().toString(36).substring(2, 10);
};

// Registers the main-process IPC handlers and owns the window state they act on.
// Electron objects, the store and telemetry are injected so the handlers run without Electron.
// mainDir is the directory of the main bundle; renderer and preload paths resolve from it.
export function registerMainIpcHandlers({
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  ipcMain,
  net,
  screen,
  session,
  shell,
  store,
  authStore,
  safeStorage,
  twitchStore,
  twitchClientId = import.meta.env.MAIN_VITE_KT_TWITCH_CLIENT_ID,
  twitchServices,
  kickRealtime,
  metrics,
  performanceSampler,
  runtimeTelemetry,
  twitchTelemetry,
  isTelemetryEnabled,
  shutdownTelemetry,
  shouldLogDebug,
  getOtelRelayConfig,
  setAutoUpdateEnabled,
  appVersion,
  appSessionId,
  isDev,
  devToolsEnabled = false,
  iconPath,
  mainDir,
}) {
  const isTrustedPage = (frame, page) => {
    let rendererUrl;
    try {
      rendererUrl = new URL(frame.url);
    } catch {
      return false;
    }
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      const base = process.env.ELECTRON_RENDERER_URL;
      const expected = new URL(page === "index.html" ? base : `${base}/${page}`);
      return rendererUrl.origin === expected.origin && rendererUrl.pathname === expected.pathname;
    }
    return isAppFileUrl(rendererUrl, join(mainDir, "../renderer", page));
  };

  // The frame must be the top frame of the given window and show the page that window was loaded with.
  const isTrustedFrame = (event, win, page) =>
    win && !win.isDestroyed() && event?.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && isTrustedPage(event.senderFrame, page);

  const requireMainRendererSender = (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error("IPC is restricted to the main renderer");
    }
    if (!isTrustedFrame(event, mainWindow, "index.html")) throw new Error("Invalid realtime renderer");
  };

  // Twitch methods are callable from the main window; account methods also from the Settings window.
  const authorizeTwitch = (event, scope) => {
    if (isTrustedFrame(event, mainWindow, "index.html")) return;
    if (scope === "main+settings" && isTrustedFrame(event, settingsDialog, "settings.html")) return;
    throw new Error("Twitch IPC is restricted to trusted windows");
  };

  ipcMain.handle("kick:realtime:set-rooms", (event, rooms) => {
    requireMainRendererSender(event);
    return kickRealtime.setRooms(rooms, (desired) => {
      syncKickRoomLifecycle(new Set(Array.from(desired.keys(), String)));
    });
  });
  ipcMain.handle("kick:realtime:retry", (event, roomId) => {
    requireMainRendererSender(event);
    return kickRealtime.retry(roomId);
  });
  ipcMain.handle("kick:realtime:network-recovered", (event) => {
    requireMainRendererSender(event);
    kickRealtime.promptRecovery();
    return true;
  });

  // Chat logs are room-local so deletion and room expiry touch only one room: room key -> user/thread key -> rows.
  // Keys are strings, preserving the numeric/string equivalence of the old flat `${chatroomId}-${userId}` key.
  const userLogsStore = new Map();
  const replyLogsStore = new Map();

  const logLimits = {
    user: 80,
    reply: 50,
    replyThreads: 25,
  };

  let tray = null;
  let dialogInfo = null;
  let kickThreadSession = null;

  let mainWindow = null;
  let userDialog = null;
  let authDialog = null;
  let chattersDialog = null;
  let chattersDialogOpener = null;
  let chattersDialogSession = null;
  let pendingChattersData = null;
  let settingsDialog = null;
  let searchDialog = null;
  let replyThreadDialog = null;
  let availableNotificationSounds = [];

  let boundsDirty = false;
  let pendingZoomFactor;
  let windowSettingsSaveTimer;
  let localShortcutsEnabled = false;

  const discardWindowSettings = () => {
    clearTimeout(windowSettingsSaveTimer);
    boundsDirty = false;
    pendingZoomFactor = undefined;
  };

  const flushWindowSettings = (window, captureBounds = false) => {
    if (!window || window !== mainWindow || window.isDestroyed()) return;
    if (!boundsDirty && pendingZoomFactor === undefined && !captureBounds) return;

    const saved = store.store;
    const changes = {};
    if (boundsDirty || captureBounds) {
      const bounds = window.getNormalBounds();
      const savedBounds = saved[WINDOW_BOUNDS_KEY];
      if (WINDOW_BOUNDS_FIELDS.some((field) => bounds[field] !== savedBounds?.[field])) {
        changes[WINDOW_BOUNDS_KEY] = bounds;
      }
    }
    if (pendingZoomFactor !== undefined && pendingZoomFactor !== saved.zoomFactor) {
      changes.zoomFactor = pendingZoomFactor;
    }

    discardWindowSettings();
    // electron-store rewrites the config for each set; the object form saves both fields together.
    if (changes[WINDOW_BOUNDS_KEY] || changes.zoomFactor !== undefined) store.set(changes);
  };

  const scheduleWindowSettingsSave = (window) => {
    clearTimeout(windowSettingsSaveTimer);
    windowSettingsSaveTimer = setTimeout(() => flushWindowSettings(window), WINDOW_SETTINGS_SAVE_DELAY_MS);
  };

  const isWindowBoundsKey = (key) => key === WINDOW_BOUNDS_KEY || key.startsWith(WINDOW_BOUNDS_PREFIX);
  const discardPendingWindowSetting = (key) => {
    if (key === "zoomFactor") pendingZoomFactor = undefined;
    else if (typeof key === "string" && isWindowBoundsKey(key)) boundsDirty = false;
    else return;
    if (!boundsDirty && pendingZoomFactor === undefined) clearTimeout(windowSettingsSaveTimer);
  };

  const readSettingsSnapshot = () => {
    const settings = store.store;
    if (!boundsDirty && pendingZoomFactor === undefined) return settings;
    return {
      ...settings,
      ...(boundsDirty && { [WINDOW_BOUNDS_KEY]: mainWindow.getNormalBounds() }),
      ...(pendingZoomFactor !== undefined && { zoomFactor: pendingZoomFactor }),
    };
  };

  // Closed Kick rooms keep their logs for a short grace period so reopening a tab restores history, unless a
  // detached user card or reply thread still shows the room. Twitch rooms are separate ('twitch:<id>') and never
  // match a Kick room key, even when the numeric parts are equal.
  const CLOSED_KICK_ROOM_LOG_TTL_MS = 10 * 60 * 1000;
  let activeKickRooms = null; // null until the first authoritative room list arrives from the realtime controller
  const closedKickRooms = new Map(); // Kick room key -> pending timer, or null once elapsed while protected

  const isKickRoomProtected = (roomKey) => {
    if (userDialog && !userDialog.isDestroyed() && dialogInfo &&
        String(dialogInfo.chatroomId) === roomKey) return true;
    if (replyThreadDialog && !replyThreadDialog.isDestroyed() && kickThreadSession &&
        String(kickThreadSession.chatroomId) === roomKey) return true;
    return false;
  };

  const purgeKickRoomLogs = (roomKey) => {
    userLogsStore.delete(roomKey);
    replyLogsStore.delete(roomKey);
  };

  const sweepClosedKickRoom = (roomKey) => {
    if (!closedKickRooms.has(roomKey)) return;
    if (isKickRoomProtected(roomKey)) {
      closedKickRooms.set(roomKey, null);
      return;
    }
    closedKickRooms.delete(roomKey);
    purgeKickRoomLogs(roomKey);
  };

  const releaseExpiredKickRoom = (chatroomId) => {
    const roomKey = String(chatroomId);
    if (closedKickRooms.get(roomKey) !== null) return;
    if (isKickRoomProtected(roomKey)) return;
    closedKickRooms.delete(roomKey);
    purgeKickRoomLogs(roomKey);
  };

  const closeKickRoom = (roomKey) => {
    if (closedKickRooms.has(roomKey)) return;
    const timer = setTimeout(() => sweepClosedKickRoom(roomKey), CLOSED_KICK_ROOM_LOG_TTL_MS);
    timer.unref?.();
    closedKickRooms.set(roomKey, timer);
  };

  const syncKickRoomLifecycle = (nextRooms) => {
    const previousRooms = activeKickRooms;
    activeKickRooms = nextRooms;
    if (previousRooms) {
      for (const roomKey of previousRooms) {
        if (!nextRooms.has(roomKey)) closeKickRoom(roomKey);
      }
    }
    for (const roomKey of nextRooms) {
      if (previousRooms?.has(roomKey)) continue;
      clearTimeout(closedKickRooms.get(roomKey));
      closedKickRooms.delete(roomKey);
    }
  };

  const closeAllKickRooms = () => syncKickRoomLifecycle(new Set());

  // Room registration is sent before any history or live message reaches the log handlers. After the first
  // authoritative list, a Kick room outside the active set and the closed-room retention map is a late write.
  const isDroppedKickRoomLog = (chatroomId) => {
    if (!activeKickRooms) return false;
    const roomKey = String(chatroomId);
    if (!/^[1-9]\d{0,15}$/.test(roomKey)) return false;
    return !activeKickRooms.has(roomKey) && !closedKickRooms.has(roomKey);
  };

  // Twitch is independent of Kick: its own store, its own account, no dependency on Kick credentials.
  // The login/logout calls resolve before the account changes, so a warm user
  // card is dropped from the account-change hook below, not from those calls.
  // The opener also invalidates its own card session on an account change.
  const twitch = registerTwitchIpc({
    ipcMain,
    onAccountChanged: () => destroyUserCardWindow(),
    authorize: authorizeTwitch,
    getMainContents: () => mainWindow?.webContents ?? null,
    getSettingsContents: () => settingsDialog?.webContents ?? null,
    authOptions: {
      clientId: twitchClientId,
      redirectUri: "http://localhost:17653/twitch/callback",
      // Only Twitch's own authorization page may be opened for sign-in.
      openExternal: async (url) => {
        const target = new URL(url);
        if (target.protocol !== "https:" || target.hostname !== "id.twitch.tv") throw new Error("Unexpected sign-in URL");
        await shell.openExternal(target.href);
      },
      safeStorage,
      store: twitchStore,
    },
    historyEnabled: () => store.get("twitch.recentMessages") === true,
    telemetry: twitchTelemetry,
    services: twitchServices,
  });
  app.on("before-quit", () => {
    flushWindowSettings(mainWindow, true);
    twitch.dispose();
  });

  // Track all windows for telemetry
  const allWindows = new Set();

  const createTrayContextMenu = () => {
    const isWindowVisible =
      mainWindow && !mainWindow.isDestroyed?.() && mainWindow.isVisible() && !mainWindow.isMinimized();

    return Menu.buildFromTemplate([
      {
        label: isWindowVisible ? 'Hide KickTalk' : 'Show KickTalk',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed?.()) {
            if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
              mainWindow.hide();
            } else {
              mainWindow.show();
              if (mainWindow.isMinimized()) {
                mainWindow.restore();
              }
              mainWindow.focus();
            }
          }
          // Update context menu after visibility change
          if (tray) tray.setContextMenu(createTrayContextMenu());
        }
      },
      {
        label: 'Settings',
        click: async () => {
          try {
            // The main renderer opens it so the dialog receives the room roster; fall back if it is gone.
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("settingsDialog:open-request");
            else await openSettingsDialog({ userData: null });
          } catch (error) {
            console.error('[Tray]: Error opening settings:', error);
          }
        }
      },
      {
        type: 'separator'
      },
      {
        label: 'Quit',
        click: async () => {
          // Proper shutdown with telemetry cleanup
          try {
            if (isTelemetryEnabled()) {
              if (allWindows.size > 0) {
                const openWindowTitles = getSafeOpenWindowTitles();
                console.error(`[ProcessExit] Closing with ${allWindows.size} windows still open: ${openWindowTitles.join(", ")}`);
                metrics.recordError(new Error("Lingering windows on exit"), { openWindows: openWindowTitles });
              }
              if (shutdownTelemetry) {
                try {
                  await shutdownTelemetry();
                } catch (error) {
                  console.warn('[Telemetry]: Failed to shutdown telemetry:', error.message);
                }
              }
            }
          } catch (e) {
            console.warn('[Quit]: Graceful shutdown encountered an error:', e?.message || e);
          } finally {
            app.quit();
          }
        }
      }
    ]);
  };

  const createTray = () => {
    tray = new Tray(iconPath);
    tray.setToolTip("KickTalk");

    // Set up context menu
    tray.setContextMenu(createTrayContextMenu());

    // Handle single-click to show/hide window
    tray.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
          if (mainWindow.isMinimized()) {
            mainWindow.restore();
          }
          mainWindow.focus();
        }
        // Update context menu after visibility change
        tray.setContextMenu(createTrayContextMenu());
      }
    });
  };

  const storeToken = async (token_name, token) => {
    if (!token || !token_name) return;

    try {
      authStore.set(token_name, token);
    } catch (error) {
      console.error("[Auth Token]: Error storing token:", error);
    }
  };

  const retrieveToken = async (token_name) => {
    try {
      const token = await authStore.get(token_name);
      return token || null;
    } catch (error) {
      console.error("[Auth Token]: Error retrieving token:", error);
      return null;
    }
  };

  const clearAuthTokens = async () => {
    try {
      destroyUserCardWindow();
      kickRealtime.close();
      closeAllKickRooms();
      authStore.clear();
      await session.defaultSession.clearStorageData({
        storages: ["cookies"],
      });
    } catch (error) {
      console.error("[Auth Token]: Error clearing tokens & cookies:", error);
    }
  };

  // Safely collect titles of non-destroyed windows for logging
  const getSafeOpenWindowTitles = () => {
    try {
      return Array.from(allWindows)
        .filter((win) => win && !win.isDestroyed?.())
        .map((win) => {
          try {
            return typeof win.getTitle === 'function' ? win.getTitle() : 'untitled';
          } catch {
            return 'destroyed';
          }
        });
    } catch {
      return [];
    }
  };

  let pendingSettingsData = null;
  let settingsDialogReady = false;

  // Centralized Settings Dialog creator to avoid duplication
  const openSettingsDialog = async (data) => {
    if (settingsDialog && !settingsDialog.isDestroyed()) {
      settingsDialog.focus();
      if (data) {
        if (settingsDialogReady) settingsDialog.webContents.send("settingsDialog:data", { ...data, settings: readSettingsSnapshot() });
        else pendingSettingsData = data;
      }
      return;
    }

    const mainWindowPos = mainWindow.getPosition();
    const mainWindowSize = mainWindow.getSize();

    const newX = mainWindowPos[0] + Math.round((mainWindowSize[0] - 1200) / 2);
    const newY = mainWindowPos[1] + Math.round((mainWindowSize[1] - 700) / 2);

    const dialog = new BrowserWindow({
      width: 1200,
      minWidth: 800,
      height: 700,
      minHeight: 600,
      x: newX,
      y: newY,
      show: false,
      resizable: true,
      frame: false,
      transparent: true,
      backgroundColor: "#020a05",
      roundedCorners: true,
      parent: mainWindow,
      icon: iconPath,
      webPreferences: {
        devtools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/dialog.js"),
        sandbox: false,
      },
    });
    settingsDialog = dialog;
    settingsDialogReady = false;
    pendingSettingsData = data;
    metrics.incrementOpenWindows();
    allWindows.add(dialog);

    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      dialog.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/settings.html`);
    } else {
      dialog.loadFile(join(mainDir, "../renderer/settings.html"));
    }

    dialog.once("ready-to-show", () => {
      if (dialog.isDestroyed() || settingsDialog !== dialog) return;
      settingsDialogReady = true;
      dialog.show();
      if (pendingSettingsData) {
        dialog.webContents.send("settingsDialog:data", { ...pendingSettingsData, settings: readSettingsSnapshot() });
        pendingSettingsData = null;
      }
      if (devToolsEnabled) {
        dialog.webContents.openDevTools();
      }

      dialog.webContents.setWindowOpenHandler((details) => {
        shell.openExternal(details.url);
        return { action: "deny" };
      });
    });

    const forgetDialog = () => {
      if (settingsDialog === dialog) {
        settingsDialog = null;
        pendingSettingsData = null;
        settingsDialogReady = false;
      }
    };
    dialog.on("close", forgetDialog);
    dialog.on("closed", () => {
      allWindows.delete(dialog);
      forgetDialog();
      metrics.decrementOpenWindows();
    });
  };

  // Notification Sounds Handler
  const getNotificationSounds = () => {
    // Determine the correct sounds directory based on packaging
    const basePath = app.isPackaged
      ? join(process.resourcesPath, "app.asar.unpacked/resources/sounds")
      : join(mainDir, "../../resources/sounds");

    availableNotificationSounds = fs
      .readdirSync(basePath)
      .filter((file) => file.endsWith(".mp3") || file.endsWith(".wav"))
      .map((file) => ({
        name: file.replace(/\.(mp3|wav)$/, ""),
        value: join(basePath, file),
      }));

    console.log("Notification Sounds:", availableNotificationSounds);
    return availableNotificationSounds;
  };

  const openNotificationFolder = async () => {
    const result = await dialog.showOpenDialog(settingsDialog || mainWindow, {
      title: "Select Notification Sound",
      filters: [
        { name: "Audio Files", extensions: ["mp3", "wav"] },
        { name: "All Files", extensions: ["*"] },
      ],
      properties: ["openFile"],
    });

    if (result.canceled || !result.filePaths.length) {
      return null;
    }

    const selectedFile = result.filePaths[0];
    const fileName = basename(selectedFile);

    const basePath = app.isPackaged
      ? join(process.resourcesPath, "app.asar.unpacked/resources/sounds")
      : join(mainDir, "../../resources/sounds");

    const destPath = join(basePath, fileName);

    try {
      if (!fs.existsSync(basePath)) {
        fs.mkdirSync(basePath, { recursive: true });
      }

      // Copy file to sounds directory
      fs.copyFileSync(selectedFile, destPath);
      getNotificationSounds();

      console.log("[Notification Sounds]: File uploaded successfully:", fileName);

      return {
        name: fileName.split(".")[0],
        value: destPath,
        fileName: fileName,
      };
    } catch (error) {
      console.error("[Notification Sounds]: Error uploading file:", error);
      return null;
    }
  };

  getNotificationSounds(); // Load initially

  const handleNotificationSound = (soundFile) => {
    if (!soundFile) return null;

    const audioBuffer = fs.readFileSync(soundFile);
    const audioBase64 = audioBuffer.toString("base64");
    const mimeType = soundFile.endsWith(".mp3") ? "audio/mpeg" : "audio/wav";
    return `data:${mimeType};base64,${audioBase64}`;
  };

  const getSoundUrl = (soundObject) => {
    if (!soundObject?.value) return null;

    if (isDev) {
      try {
        return handleNotificationSound(soundObject.value);
      } catch (error) {
        console.error("[Notification Sounds]: Error reading sound file:", error);
        return null;
      }
    } else {
      return `file://${soundObject.value}`;
    }
  };

  ipcMain.handle("notificationSounds:openFolder", async () => {
    return await openNotificationFolder();
  });

  ipcMain.handle("notificationSounds:getAvailable", () => {
    getNotificationSounds();
    return availableNotificationSounds;
  });

  ipcMain.handle("notificationSounds:getSoundUrl", (e, { soundFile }) => {
    if (!soundFile) {
      const defaultSound = availableNotificationSounds.find((s) => s.name === "default");
      return getSoundUrl(defaultSound);
    }

    const found = availableNotificationSounds.find((s) => s.name === soundFile || s.value.endsWith(soundFile));

    // If not found, fallback to default
    if (!found) {
      const defaultSound = availableNotificationSounds.find((s) => s.name === "default");
      return getSoundUrl(defaultSound);
    }

    // Return the found sound
    return getSoundUrl(found);
  });

  // [Store Handlers]
  ipcMain.handle("store:get", async (e, { key }) => {
    if (!key) return readSettingsSnapshot();
    if (key === "zoomFactor" && pendingZoomFactor !== undefined) return pendingZoomFactor;
    if (boundsDirty && typeof key === "string" && isWindowBoundsKey(key)) {
      const bounds = mainWindow.getNormalBounds();
      if (key === WINDOW_BOUNDS_KEY) return bounds;
      const field = key.slice(WINDOW_BOUNDS_PREFIX.length);
      return WINDOW_BOUNDS_FIELDS.includes(field) ? bounds[field] : undefined;
    }
    return store.get(key);
  });

  /**
   * A2: Provide OTLP config to renderer via preload bridge (no secrets bundled)
   * Uses MAIN_VITE_* mapped to OTEL_* at startup to build traces endpoint + headers.
   */
  ipcMain.handle("otel:get-config", async (event) => {
    requireMainRendererSender(event);
    try {
      console.log('[OTEL Config] Renderer requesting telemetry config');
      
      getOtelRelayConfig();
      const deploymentEnv = process.env.OTEL_DEPLOYMENT_ENV ||
        process.env.NODE_ENV || "development";
      // Never expose destination credentials to the renderer.
      return {
        ok: true,
        useIpcRelay: true,
        deploymentEnv,
        appVersion,
        appSessionId,
      };
    } catch (e) {
      const reason = configurationReason(e);
      telemetryHealth.configure('renderer', { configured: false, reason });
      return { ok: false, reason };
    }
  });

  /**
   * IPC relay for renderer OTLP export (simplified)
   * CORS prevents renderer from directly accessing Grafana Cloud, so we relay via main process
   */
  ipcMain.handle("otel:trace-export-json", async (event, exportJson) => {
    requireMainRendererSender(event);
    if (!isTelemetryEnabled()) return { ok: false, reason: 'disabled' };
    if (!Array.isArray(exportJson?.resourceSpans) || !exportJson.resourceSpans.length) {
      return { ok: false, reason: 'export_error' };
    }
    try { getOtelRelayConfig(); }
    catch (error) {
      const reason = configurationReason(error);
      telemetryHealth.configure('renderer', { configured: false, reason });
      return { ok: false, reason };
    }
    const requestId = genRequestId();
    const startedAt = Date.now();
    try {
      if (shouldLogDebug()) {
        console.log(`[OTEL IPC Relay][${requestId}] Received trace export from renderer`);
        console.log(`[OTEL IPC Relay][${requestId}] Payload size: ${JSON.stringify(exportJson || {}).length} chars`);
      }
      
      const { url, headers } = getOtelRelayConfig();
      const transport = url.protocol === 'http:' ? http : https;
      const body = Buffer.from(JSON.stringify(sanitizeRendererExport(exportJson, os.homedir())), "utf8");

      const options = {
        method: "POST",
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: url.pathname + (url.search || ""),
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          ...headers
        },
        timeout: 15000,
      };

      if (shouldLogDebug()) {
        console.log(`[OTEL IPC Relay][${requestId}] → POST ${url.hostname}${options.path}`);
      }

      const result = await new Promise((resolve, reject) => {
        const req = transport.request(options, (res) => {
          res.resume();
          res.on("end", () => {
            resolve({ statusCode: res.statusCode || 0 });
          });
        });
        
        req.on("error", (err) => {
          console.error(`[OTEL IPC Relay][${requestId}] Error:`, err.message);
          reject(err);
        });

        req.setTimeout(15000, () => {
          req.destroy();
          reject(new Error('timeout'));
        });
        
        req.write(body);
        req.end();
      });

      const success = result.statusCode >= 200 && result.statusCode < 300;
      if (shouldLogDebug()) {
        console.log(`[OTEL IPC Relay][${requestId}] Result: ${success ? 'success' : 'failed'}`);
      }

      const reason = success ? 'none' : 'receiver_rejected';
      telemetryHealth.recordResult('renderer', reason);
      return { ok: success, status: result.statusCode, reason };
    } catch {
      telemetryHealth.recordResult('renderer', 'receiver_unavailable');
      return { ok: false, reason: 'receiver_unavailable' };
    }
  });

  const validTraceId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) && !/^0+$/.test(value);
  const validSpanId = value => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value) && !/^0+$/.test(value);

  // Settings may inspect health and explicitly run a diagnostic, but cannot emit
  // metrics or relay arbitrary exports. Both windows must be their real top frame.
  const requireTelemetryHealthSender = (event) => {
    if (mainWindow && event.sender === mainWindow.webContents) {
      requireMainRendererSender(event);
      return;
    }
    if (!settingsDialog || settingsDialog.isDestroyed() ||
        event.sender !== settingsDialog.webContents || event.senderFrame !== settingsDialog.webContents.mainFrame) {
      throw new Error('Invalid telemetry health sender');
    }
    const actual = new URL(event.senderFrame.url);
    let trusted;
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      const expected = new URL(`${process.env.ELECTRON_RENDERER_URL.replace(/\/$/, '')}/settings.html`);
      trusted = actual.protocol === expected.protocol && actual.origin === expected.origin && actual.pathname === expected.pathname;
    } else {
      trusted = isAppFileUrl(actual, join(mainDir, '../renderer/settings.html'));
    }
    if (!trusted) throw new Error('Invalid telemetry health sender');
  };

  telemetryHealth.subscribe(snapshot => {
    for (const window of [mainWindow, settingsDialog]) {
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('telemetry:health-changed', snapshot);
      }
    }
  });
  ipcMain.handle('telemetry:get-health', event => {
    requireTelemetryHealthSender(event);
    return telemetryHealth.snapshot();
  });
  ipcMain.handle('telemetry:renderer-state', (event, state) => {
    requireMainRendererSender(event);
    const reason = ['configuration_missing', 'configuration_invalid', 'restart_required'].includes(state?.reason)
      ? state.reason : 'configuration_invalid';
    telemetryHealth.configure('renderer', {
      enabled: state?.enabled === true,
      configured: state?.ready === true,
      reason
    });
  });
  ipcMain.handle('telemetry:renderer-export-failed', event => {
    requireMainRendererSender(event);
    telemetryHealth.recordResult('renderer', 'export_error');
  });

  // Readback is manual, bounded, and distinct from OTLP receiver acceptance.
  const readTempoTrace = async (traceId) => {
    if (!isTelemetryEnabled() || !validTraceId(traceId)) return { success: false };
    try {
      const env = process.env;
      const queryUrl = env.MAIN_VITE_GRAFANA_TEMPO_QUERY_URL || env.GRAFANA_TEMPO_QUERY_URL;
      const queryUser = env.MAIN_VITE_GRAFANA_TEMPO_QUERY_USER || env.GRAFANA_TEMPO_QUERY_USER;
      const queryToken = env.MAIN_VITE_GRAFANA_TEMPO_QUERY_TOKEN || env.GRAFANA_TEMPO_QUERY_TOKEN;
      if (!queryUrl) return { success: false };
      const url = new URL(queryUrl);
      const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return { success: false };
      if (!loopback && (!queryUser || !queryToken)) return { success: false };
      url.pathname = `${url.pathname.replace(/\/$/, '')}/api/traces/${traceId}`;
      const headers = { Accept: 'application/json' };
      if (queryUser && queryToken) headers.Authorization = `Basic ${Buffer.from(`${queryUser}:${queryToken}`).toString('base64')}`;
      return await new Promise(resolve => {
        const transport = url.protocol === 'http:' ? http : https;
        const req = transport.request({
          method: 'GET',
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || (url.protocol === 'http:' ? 80 : 443),
          path: url.pathname + url.search,
          headers
        }, res => {
          const chunks = [];
          let bytes = 0;
          res.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > 2 * 1024 * 1024) { req.destroy(); resolve({ success: false }); return; }
            chunks.push(chunk);
          });
          res.on('error', () => resolve({ success: false }));
          res.on('end', () => {
            try {
              const success = res.statusCode >= 200 && res.statusCode < 300;
              resolve(success ? { success: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) } : { success: false });
            } catch { resolve({ success: false }); }
          });
        });
        req.on('error', () => resolve({ success: false }));
        req.setTimeout(5000, () => { req.destroy(); resolve({ success: false }); });
        req.end();
      });
    } catch { return { success: false }; }
  };
  ipcMain.handle('telemetry:readTrace', (event, traceId) => {
    requireMainRendererSender(event);
    return readTempoTrace(traceId);
  });

  let diagnosticRun = null;
  const runTelemetryDiagnostic = async () => {
    const notRun = { traceId: null, receiver: 'not_run', readback: 'not_run' };
    if (!isTelemetryEnabled() || !mainWindow || mainWindow.isDestroyed() ||
        telemetryHealth.snapshot().renderer.state === 'not_configured') return notRun;
    try {
      const result = await mainWindow.webContents.executeJavaScript('window.emitRendererTestSpan?.() ?? null');
      const traceId = validTraceId(result?.traceId) ? result.traceId : null;
      const receiver = ['accepted', 'rejected', 'unavailable', 'not_run'].includes(result?.receiver)
        ? result.receiver : 'not_run';
      if (!traceId || receiver !== 'accepted') return { traceId, receiver, readback: 'not_run' };
      if (process.env.MAIN_VITE_GRAFANA_TEMPO_QUERY_URL || process.env.GRAFANA_TEMPO_QUERY_URL) {
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
      const readResult = await readTempoTrace(traceId);
      const resources = readResult.data?.batches || readResult.data?.resourceSpans;
      const spans = (Array.isArray(resources) ? resources : []).flatMap(resource => {
        const scopes = resource?.scopeSpans || resource?.instrumentationLibrarySpans;
        return (Array.isArray(scopes) ? scopes : []).flatMap(scope => Array.isArray(scope?.spans) ? scope.spans : []);
      });
      const spanId = validSpanId(result.spanId) ? result.spanId : null;
      const spanIdBase64 = spanId ? Buffer.from(spanId, 'hex').toString('base64') : null;
      const traceIdBase64 = Buffer.from(traceId, 'hex').toString('base64');
      const found = readResult.success && spanId && spans.some(span =>
        (span?.spanId === spanId || span?.spanId === spanIdBase64) &&
        (span?.traceId === traceId || span?.traceId === traceIdBase64));
      return { traceId, receiver, readback: found ? 'available' : 'unavailable' };
    } catch { return { traceId: null, receiver: 'unavailable', readback: 'not_run' }; }
  };
  ipcMain.handle('telemetry:run-diagnostic', event => {
    requireTelemetryHealthSender(event);
    if (!diagnosticRun) diagnosticRun = runTelemetryDiagnostic().finally(() => { diagnosticRun = null; });
    return diagnosticRun;
  });

  // The main window's chat-store progress, as counts only. A hung or reloading renderer gives null.
  const readChatPipeline = async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    let timer;
    try {
      const result = await Promise.race([
        mainWindow.webContents.executeJavaScript('window.__KT_CHAT_PIPELINE__?.snapshot() ?? null'),
        new Promise((resolve) => { timer = setTimeout(resolve, 2000, null); }),
      ]);
      const count = (value) => Number.isSafeInteger(value) && value >= 0;
      return count(result?.rooms) && count(result?.stalled) && result.stalled <= result.rooms
        ? { rooms: result.rooms, stalled: result.stalled } : null;
    } catch { return null; } finally { clearTimeout(timer); }
  };
  ipcMain.handle('telemetry:problem-report', async (event, payload) => {
    requireTelemetryHealthSender(event);
    const symptom = payload?.symptom;
    if (typeof symptom !== 'string' || !PROBLEM_SYMPTOMS.has(symptom)) throw new TypeError('Invalid problem symptom');
    const realtime = kickRealtime.getHealthSummary();
    const pipeline = await readChatPipeline();
    const twitchHealth = twitch.getHealthSummary();
    const telemetryEnabled = isTelemetryEnabled();
    const traceId = telemetryEnabled ? runtimeTelemetry.recordProblemReport({ symptom, realtime, pipeline, twitch: twitchHealth }) : null;
    return {
      text: createProblemReport({
        symptom, at: new Date(), appVersion, electronVersion: process.versions.electron || 'unknown',
        platform: process.platform, osRelease: os.release(), sessionId: appSessionId, telemetryEnabled,
        health: telemetryHealth.snapshot(), realtime, pipeline, twitch: twitchHealth, traceId,
      }),
    };
  });

  ipcMain.handle("store:set", (e, { key, value }) => {
    // Apply and broadcast normalized zoom immediately; persistence follows after the burst.
    if (key === "zoomFactor") {
      if (applyZoomFactor(value) === null) throw new TypeError("zoomFactor must be a finite number");
      return;
    }

    // An object key would write several entries at once, past the per-key checks below.
    if (typeof key !== "string") throw new TypeError("store:set key must be a string");
    // Consent to the third-party Twitch history service is given only in Settings.
    const enablesHistory = key === "twitch" ? value?.recentMessages === true : key === "twitch.recentMessages" && value === true;
    if (enablesHistory && store.get("twitch.recentMessages") !== true && !isTrustedFrame(e, settingsDialog, "settings.html")) {
      throw new Error("Twitch chat history can only be enabled in Settings");
    }

    if (isWindowBoundsKey(key)) discardPendingWindowSetting(key);
    const result = store.set(key, value);
    if (key === "twitch" || key === "twitch.recentMessages") twitch.historySettingChanged();
    if (key === "telemetry") performanceSampler.sync();
    if (key === "telemetry" || key === "telemetry.enabled") telemetryHealth.notify();

    // Broadcast to all windows
    BrowserWindow.getAllWindows().forEach((window) => {
      window.webContents.send("store:updated", { [key]: value });
    });

    if (key === "general") {
      if (process.platform === "darwin") {
        mainWindow.setVisibleOnAllWorkspaces(value.alwaysOnTop, { visibleOnFullScreen: true });
        mainWindow.setAlwaysOnTop(value.alwaysOnTop);
      } else if (process.platform === "win32") {
        mainWindow.setAlwaysOnTop(value.alwaysOnTop, "screen-saver", 1);
      } else if (process.platform === "linux") {
        mainWindow.setAlwaysOnTop(value.alwaysOnTop, "screen-saver", 1);
      }

      // Handle auto-update setting changes
      if (Object.prototype.hasOwnProperty.call(value, 'autoUpdate')) {
        setAutoUpdateEnabled(value.autoUpdate !== false);
        if (value.autoUpdate === false) {
          // Dismiss any active update notifications when auto-update is disabled
          mainWindow.webContents.send("autoUpdater:dismiss");
        }
      }
    }

    return result;
  });

  ipcMain.handle("store:delete", (e, { key }) => {
    discardPendingWindowSetting(key);
    const result = store.delete(key);
    if (key === "zoomFactor") {
      mainWindow.webContents.setZoomFactor(normalizeZoomFactor(store.get(key)) ?? DEFAULT_ZOOM_FACTOR);
      broadcastZoomFactor(null);
    } else {
      mainWindow.webContents.send("store:updated", { [key]: null });
    }

    return result;
  });

  // A reply reaches main through both chatLogs:add and replyLogs:add, as two structured clones of the
  // same immutable message. Reuse the first clone when the second has an identical payload, but never
  // collapse differing payloads that share an id (replayed or edited data) or non-plain objects.
  const sameStoredValue = (a, b, pairs = new Map()) => {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      const previous = pairs.get(a);
      if (previous) return previous === b;
      pairs.set(a, b);
      for (let i = 0; i < a.length; i++) {
        if (!sameStoredValue(a[i], b[i], pairs)) return false;
      }
      return true;
    }
    const prototype = Object.getPrototypeOf(a);
    if (prototype !== Object.getPrototypeOf(b) ||
        (prototype !== Object.prototype && prototype !== null)) return false;
    const previous = pairs.get(a);
    if (previous) return previous === b;
    pairs.set(a, b);
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key) || !sameStoredValue(a[key], b[key], pairs)) return false;
    }
    return true;
  };

  const sharedUserMessage = (chatroomId, message) => {
    if (message?.type !== "reply") return message;
    const threadKey = message.metadata?.original_message?.id;
    if (!threadKey) return message;
    const candidate = replyLogsStore.get(String(chatroomId))?.get(threadKey)
      ?.find((entry) => entry?.id === message.id);
    return candidate && sameStoredValue(candidate, message) ? candidate : message;
  };

  const sharedReplyMessage = (chatroomId, message) => {
    const userId = message?.sender?.id;
    if (!userId) return message;
    const candidate = userLogsStore.get(String(chatroomId))?.get(String(userId))
      ?.find((entry) => entry?.id === message.id);
    return candidate && sameStoredValue(candidate, message) ? candidate : message;
  };

  // New messages usually arrive after every row already stored; appending avoids copying and sorting the whole log.
  // Logs with invalid dates or an id already present take the original filter/sort path so their order is unchanged.
  const validDateLogs = new WeakSet();
  const appendLogMessage = (logs, message, limit) => {
    const last = logs[logs.length - 1];
    if (last && validDateLogs.has(logs) && !logs.some((m) => m.id === message.id)) {
      const lastTime = new Date(last.created_at).getTime();
      const nextTime = new Date(message.created_at).getTime();
      if (Number.isFinite(lastTime) && Number.isFinite(nextTime) && nextTime >= lastTime) {
        const appended = limit > 0 && logs.length >= limit
          ? logs.slice(-(limit - 1)).concat(message)
          : logs.concat(message);
        validDateLogs.add(appended);
        return appended;
      }
    }
    const updated = [...logs.filter((m) => m.id !== message.id), message]
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
      .slice(-limit);
    if (updated.every((m) => Number.isFinite(new Date(m.created_at).getTime()))) validDateLogs.add(updated);
    return updated;
  };

  const addUserLog = (chatroomId, userId, message, isDeleted = false) => {
    if (!chatroomId || !userId || !message) {
      console.error("[Chat Logs]: Invalid data received:", { chatroomId, userId, message, isDeleted });
      return;
    }
    if (!isDeleted && isDroppedKickRoomLog(chatroomId)) return;

    const room = String(chatroomId);
    let roomLogs = userLogsStore.get(room);
    if (!roomLogs) {
      roomLogs = new Map();
      userLogsStore.set(room, roomLogs);
    }
    const key = String(userId);

    // Get or Create User Logs for room
    let userLogs = roomLogs.get(key) || [];

    // If updating a deleted flag, update the existing message
    if (isDeleted) {
      const updated = userLogs.map((msg) => {
        if (msg.id === message.id) {
          return { ...msg, deleted: true };
        }
        return msg;
      });
      if (validDateLogs.has(userLogs)) validDateLogs.add(updated);
      userLogs = updated;
    } else {
      const row = sharedUserMessage(chatroomId, message);
      // Each row arrives with its own copy of the sender. While name, colour and badges stay the same, one copy serves
      // all of a user's rows; a changed sender keeps its own.
      const previous = userLogs[userLogs.length - 1]?.sender;
      if (previous !== row.sender && sameStoredValue(previous, row.sender)) row.sender = previous;
      userLogs = appendLogMessage(userLogs, row, logLimits.user);
    }

    // Store User Logs
    roomLogs.set(key, userLogs);

    if (userDialog && dialogInfo &&
        String(dialogInfo.chatroomId) === String(chatroomId) &&
        String(dialogInfo.userId) === String(userId)) {
      userDialog.webContents.send("chatLogs:updated", {
        chatroomId,
        userId,
        logs: userLogs,
      });
    }
  };

  const addReplyLog = (chatroomId, message, isDeleted = false) => {
    if (!message || !chatroomId || !message.metadata?.original_message?.id) {
      console.error("[Reply Logs]: Invalid data received:", { chatroomId, message, isDeleted });
      return;
    }
    if (!isDeleted && isDroppedKickRoomLog(chatroomId)) return;

    const key = message.metadata.original_message.id;

    // Get Chatroom Reply Threads
    const room = String(chatroomId);
    let chatroomReplyThreads = replyLogsStore.get(room);
    if (!chatroomReplyThreads) {
      chatroomReplyThreads = new Map();
      replyLogsStore.set(room, chatroomReplyThreads);
    }

    // Get or Create Reply Logs for original message
    let replyThreadLogs = chatroomReplyThreads.get(key) || [];

    // If this is a delete operation, update existing message
    if (isDeleted) {
      const updated = replyThreadLogs.map((msg) => {
        if (msg.id === message.id) {
          return { ...msg, deleted: true };
        }
        return msg;
      });
      if (validDateLogs.has(replyThreadLogs)) validDateLogs.add(updated);
      replyThreadLogs = updated;
    } else {
      // Normal add operation
      replyThreadLogs = appendLogMessage(replyThreadLogs, sharedReplyMessage(chatroomId, message), logLimits.reply);
    }

    // Store Reply Logs
    chatroomReplyThreads.set(key, replyThreadLogs);

    if (chatroomReplyThreads.size > logLimits.replyThreads) {
      const oldestKey = chatroomReplyThreads.keys().next().value;
      chatroomReplyThreads.delete(oldestKey);
    }

    const thread = kickThreadSession;
    if (thread && String(thread.originalMessageId) === String(key) &&
        String(thread.chatroomId) === String(chatroomId) &&
        replyThreadDialog && !replyThreadDialog.isDestroyed() &&
        isTrustedPage(replyThreadDialog.webContents.mainFrame, "replyThread.html")) {
      replyThreadDialog.webContents.send("replyLogs:updated", {
        chatroomId: thread.chatroomId,
        sessionId: thread.id,
        originalMessageId: key,
        messages: replyThreadLogs,
      });
    }
  };

  ipcMain.handle("chatLogs:get", async (e, { data }) => {
    const { chatroomId, userId } = data;
    if (!chatroomId || !userId) return [];

    return userLogsStore.get(String(chatroomId))?.get(String(userId)) || [];
  });

  ipcMain.handle("chatLogs:add", async (e, { data }) => {
    const { chatroomId, userId, message } = data;
    addUserLog(chatroomId, userId, message);
  });

  ipcMain.handle("replyLogs:get", async (e, { data }) => {
    const { originalMessageId, chatroomId, userId } = data;
    if (!chatroomId) return [];

    const chatroomReplyThreads = replyLogsStore.get(String(chatroomId));
    if (!chatroomReplyThreads) return [];

    if (userId) {
      const allUserReplies = [];
      chatroomReplyThreads.forEach((replies) => {
        const userReplies = replies.filter((reply) => reply.sender.id === userId);
        allUserReplies.push(...userReplies);
      });
      return allUserReplies;
    }

    // Otherwise return replies for a specific thread
    const replyThreadLogs = chatroomReplyThreads.get(originalMessageId);
    return replyThreadLogs || [];
  });

  ipcMain.handle("replyLogs:add", async (e, data) => {
    const { message, chatroomId } = data;
    addReplyLog(chatroomId, message);
  });

  ipcMain.handle("logs:updateDeleted", async (e, { chatroomId, messageId }) => {
    const roomLogs = userLogsStore.get(String(chatroomId));
    if (!roomLogs) return false;

    let updated = false;
    for (const [userId, userLogs] of roomLogs) {
      const messageToUpdate = userLogs.find((msg) => msg.id === messageId);
      if (messageToUpdate) {
        addUserLog(chatroomId, userId, messageToUpdate, true);
        updated = true;
      }
    }
    return updated;
  });

  ipcMain.handle("replyLogs:updateDeleted", async (e, { chatroomId, messageId }) => {
    const chatroomReplyThreads = replyLogsStore.get(String(chatroomId));
    if (!chatroomReplyThreads) return false;

    let updated = false;
    chatroomReplyThreads.forEach((replyThreadLogs) => {
      const messageToUpdate = replyThreadLogs.find((msg) => msg.id === messageId);
      if (messageToUpdate) {
        addReplyLog(chatroomId, messageToUpdate, true);
        updated = true;
      }
    });
    return updated;
  });

  // Handle window focus
  ipcMain.handle("bring-to-front", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  const liveNotifier = createLiveNotifier({ Notification, getMainWindow: () => mainWindow });
  ipcMain.handle("liveNotification:show", (event, payload) => {
    requireMainRendererSender(event);
    return liveNotifier.show(payload);
  });


  const setAlwaysOnTop = (window) => {
    const alwaysOnTopSetting = store.get("general.alwaysOnTop");

    if (alwaysOnTopSetting) {
      if (process.platform === "darwin") {
        window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        window.setFullScreenable(false);
        window.setAlwaysOnTop(true);
      } else if (process.platform === "win32") {
        window.setAlwaysOnTop(true, "screen-saver");
        window.setVisibleOnAllWorkspaces(true);
      } else if (process.platform === "linux") {
        window.setAlwaysOnTop(true, "screen-saver");
        window.setVisibleOnAllWorkspaces(true);
      }
    }
  };

  const createWindow = () => {
    discardWindowSettings();
    const window = new BrowserWindow({
      width: store.get(`${WINDOW_BOUNDS_PREFIX}width`),
      height: store.get(`${WINDOW_BOUNDS_PREFIX}height`),
      x: store.get(`${WINDOW_BOUNDS_PREFIX}x`),
      y: store.get(`${WINDOW_BOUNDS_PREFIX}y`),
      minWidth: 335,
      minHeight: 250,
      show: false,
      backgroundColor: "#06190e",
      autoHideMenuBar: true,
      titleBarStyle: "hidden",
      roundedCorners: true,
      icon: iconPath,
      // Chromium's default background throttling is intentional: a hidden or minimized window stops timer and frame
      // work, while the Kick transport in main keeps receiving events and passing them to the renderer over IPC.
      webPreferences: {
        devTools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/index.js"),
        sandbox: false,
      },
    });

    mainWindow = window;
    const contents = window.webContents;
    if (localShortcutsEnabled) bindLocalShortcuts(window, contents);

    const onRendererLost = (reason) => {
      destroyUserCardWindow();
      closeKickThreadFor(contents);
      kickRealtime.close();
      closeAllKickRooms();
      twitch.releaseRooms(reason);
    };
    contents.once("destroyed", () => onRendererLost("renderer_destroyed"));
    contents.on("render-process-gone", () => onRendererLost("renderer_gone"));
    // A reload or navigation boots a fresh renderer that sends its rooms again.
    let hasLoaded = false;
    contents.on("did-start-navigation", (details) => {
      if (details?.isMainFrame && !details.isSameDocument) {
        flushWindowSettings(window, hasLoaded);
        destroyUserCardWindow();
        closeKickThreadFor(contents);
        twitch.releaseRooms("navigation");
      }
    });
    // Restores a previously opted-in Twitch session; nothing reaches Twitch without one.
    void twitch.start();

    mainWindow.setThumbarButtons([
      {
        icon: iconPath,
        click: () => {
          mainWindow.show();
        },
      },
    ]);

    setAlwaysOnTop(mainWindow);
    metrics.incrementOpenWindows();

    mainWindow.once("ready-to-show", async () => {
      mainWindow.show();
      setAlwaysOnTop(mainWindow);
      allWindows.add(mainWindow);

      if (devToolsEnabled) {
        mainWindow.webContents.openDevTools({ mode: "detach" });
      }
    });

    window.on("resize", () => {
      if (window !== mainWindow || window.isDestroyed()) return;
      boundsDirty = true;
      scheduleWindowSettingsSave(window);
    });

    window.on("close", () => {
      flushWindowSettings(window, true);
      destroyUserCardWindow();
      allWindows.delete(window);
      metrics.decrementOpenWindows();
    });

    window.once("closed", () => {
      if (window === mainWindow) discardWindowSettings();
    });

    // Update tray context menu when window state changes
    mainWindow.on('show', () => {
      if (tray) tray.setContextMenu(createTrayContextMenu());
    });

    mainWindow.on('hide', () => {
      if (tray) tray.setContextMenu(createTrayContextMenu());
    });

    mainWindow.on('minimize', () => {
      if (tray) tray.setContextMenu(createTrayContextMenu());
    });

    mainWindow.on('restore', () => {
      if (tray) tray.setContextMenu(createTrayContextMenu());
    });

    mainWindow.webContents.setWindowOpenHandler((details) => {
      shell.openExternal(details.url);
      return { action: "deny" };
    });

    contents.on("did-finish-load", () => {
      // Apply zoom after Chromium has initialized the page, including changes made while it loaded.
      if (window !== mainWindow) return;
      hasLoaded = true;
      contents.setZoomFactor(pendingZoomFactor ?? normalizeZoomFactor(store.get("zoomFactor")) ?? DEFAULT_ZOOM_FACTOR);
    });

    // HMR for renderer base on electron-vite cli.
    // Load the remote URL for development or the local html file for production.
    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
    } else {
      mainWindow.loadFile(join(mainDir, "../renderer/index.html"));
    }
  };

  const loginToKick = async (method, authWindow) => {
    const authSession = {
      token: await retrieveToken("SESSION_TOKEN"),
      session: await retrieveToken("KICK_SESSION"),
    };

    if (authSession.token && authSession.session) return true;

    const mainWindowPos = mainWindow.getPosition();
    const mainWindowSize = mainWindow.getSize();

    const newX = mainWindowPos[0] + Math.round((mainWindowSize[0] - 1400) / 2);
    const newY = mainWindowPos[1] + Math.round((mainWindowSize[1] - 750) / 2);

    return new Promise((resolve) => {
      const loginDialog = new BrowserWindow({
        width: 460,
        height: 630,
        x: newX,
        y: newY,
        show: true,
        resizable: false,
        transparent: true,
        autoHideMenuBar: true,
        ...(authWindow && !authWindow.isDestroyed() ? { parent: authWindow } : {}),
        roundedCorners: true,
        icon: iconPath,
        webPreferences: {
          autoplayPolicy: "user-gesture-required",
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: false,
        },
      });
      metrics.incrementOpenWindows();
      allWindows.add(loginDialog);

      switch (method) {
        case "kick":
          loginDialog.loadURL("https://kick.com/");
          loginDialog.webContents.on("did-finish-load", () => {
            loginDialog.webContents.executeJavaScript(
              `const interval = setInterval(() => {
                const el = document.querySelector('div.flex.items-center.gap-4 > button:last-child');
                if (el) {
                  el.click();
                  clearInterval(interval);
                }
              }, 100);`,
            );
            loginDialog.webContents.setAudioMuted(true);
          });
          break;
        case "google":
          loginDialog.loadURL(
            "https://accounts.google.com/o/oauth2/auth?client_id=582091208538-64t6f8i044gppt1etba67qu07t4fimuf.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fkick.com%2Fsocial%2Fgoogle%2Fcallback&scope=openid+profile+email&response_type=code",
          );
          break;
        case "apple":
          loginDialog.loadURL(
            "https://appleid.apple.com/auth/authorize?client_id=com.kick&redirect_uri=https%3A%2F%2Fkick.com%2Fredirect%2Fapple&scope=name%20email&response_type=code&response_mode=form_post",
          );
          break;
        default:
          console.error("[Auth Login]:Unknown login method:", method);
      }

      const checkForSessionToken = async () => {
        const cookies = await session.defaultSession.cookies.get({ domain: "kick.com" });
        const sessionCookie = cookies.find((cookie) => cookie.name === "session_token");
        const kickSession = cookies.find((cookie) => cookie.name === "kick_session");
        if (sessionCookie && kickSession) {
          // Save the session token and kick session to the .env file
          const sessionToken = decodeURIComponent(sessionCookie.value);
          const kickSessionValue = decodeURIComponent(kickSession.value);

          await storeToken("SESSION_TOKEN", sessionToken);
          await storeToken("KICK_SESSION", kickSessionValue);

          if (!loginDialog.isDestroyed()) loginDialog.close();
          // A Settings window opened before sign-in would keep the previous Kick account's identity.
          if (settingsDialog && !settingsDialog.isDestroyed()) settingsDialog.close();
          kickRealtime.close();
          closeAllKickRooms();
          reloadMainWindow();

          resolve(true);
          return true;
        }

        return false;
      };

      const interval = setInterval(async () => {
        if (await checkForSessionToken()) {
          clearInterval(interval);
        }
      }, 1000);

      loginDialog.on("closed", () => {
        clearInterval(interval);
        resolve(false);
        allWindows.delete(loginDialog);
        metrics.decrementOpenWindows();
      });
    });
  };

  const reloadMainWindow = () => {
    flushWindowSettings(mainWindow, true);
    mainWindow.webContents.reload();
  };

  const broadcastZoomFactor = (zoomFactor) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("store:updated", { zoomFactor });
    }
  };

  // Single path for every zoom change (Settings slider, keyboard, mouse wheel).
  const applyZoomFactor = (value) => {
    const zoomFactor = normalizeZoomFactor(value);
    if (zoomFactor === null) return null;
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error("Main window is not available");

    mainWindow.webContents.setZoomFactor(zoomFactor);
    if (zoomFactor !== pendingZoomFactor) {
      pendingZoomFactor = zoomFactor;
      scheduleWindowSettingsSave(mainWindow);
    }
    broadcastZoomFactor(zoomFactor);
    return zoomFactor;
  };

  const bindLocalShortcuts = (window, contents) => {
    const stepZoom = (direction) => applyZoomFactor(stepZoomFactor(pendingZoomFactor ?? contents.getZoomFactor(), direction));

    contents.on("zoom-changed", (event, direction) => {
      if (window !== mainWindow || window.isDestroyed() || (direction !== "in" && direction !== "out")) return;
      event.preventDefault();
      stepZoom(direction);
    });

    contents.on("before-input-event", (event, input) => {
      if (window !== mainWindow || window.isDestroyed() || !window.isFocused()) return;
      const action = getZoomShortcutAction(input);
      if (!action) return;
      event.preventDefault();
      if (action === "reset") applyZoomFactor(DEFAULT_ZOOM_FACTOR);
      else stepZoom(action);
    });
  };

  const setupLocalShortcuts = () => {
    if (localShortcutsEnabled) return;
    localShortcutsEnabled = true;
    if (mainWindow && !mainWindow.isDestroyed()) bindLocalShortcuts(mainWindow, mainWindow.webContents);
  };

  // Logout Handler
  ipcMain.handle("logout", () => {
    dialog
      .showMessageBox(settingsDialog && !settingsDialog.isDestroyed() ? settingsDialog : mainWindow, {
        type: "question",
        title: "Sign Out",
        message: "Are you sure you want to sign out?",
        buttons: ["Yes", "Cancel"],
      })
      // Dialog returns a promise so let's handle it correctly
      .then(async (result) => {
        if (result.response !== 0) return;

        if (result.response === 0) {
          await clearAuthTokens();
          reloadMainWindow();
          if (settingsDialog && !settingsDialog.isDestroyed()) settingsDialog.close();
        }
      });
  });

  // User Dialog Handler. A Twitch card is a session the main window opens and keeps updated from its own chat rows
  // while the window shows it; main validates and relays, and never reads or stores the rows itself.
  let userCardOpener = null;
  let userCardSession = null;
  let userCardMuteRequest = null;
  let userCardModerateRequest = null;
  let pendingUserDialogData = null;
  // After its card closes, the window stays hidden for a while and is reused by the next open. A hidden window is not
  // an open window for metrics or exit telemetry, holds no session and receives no chat work.
  const USER_CARD_WARM_IDLE_MS = 60 * 1000;
  let userDialogOpen = false;
  let userDialogWarm = false;
  let userDialogLoaded = false;
  let userDialogWarmTimer = null;
  let userDialogFocusListener = null;
  let userDialogOpenSeq = 0;
  let userDialogWantedToken = null;

  const finishUserCardMute = (ok) => {
    if (!userCardMuteRequest) return;
    const { timer, resolve } = userCardMuteRequest;
    userCardMuteRequest = null;
    clearTimeout(timer);
    resolve(ok);
  };

  const finishUserCardModerate = (result) => {
    if (!userCardModerateRequest) return;
    const { timer, resolve } = userCardModerateRequest;
    userCardModerateRequest = null;
    clearTimeout(timer);
    resolve(result);
  };

  const endUserCardSession = () => {
    finishUserCardMute(false);
    finishUserCardModerate({ ok: false, reason: "room_closed" });
    if (userCardOpener && !userCardOpener.isDestroyed() && userCardSession) {
      userCardOpener.send("userDialog:closed", userCardSession.id);
    }
    userCardOpener = null;
    userCardSession = null;
  };

  const clearUserCardWarmTimer = () => {
    if (userDialogWarmTimer) {
      clearTimeout(userDialogWarmTimer);
      userDialogWarmTimer = null;
    }
  };

  const resetUserCardRenderer = () => {
    if (!userDialog || userDialog.isDestroyed() || userDialog.webContents.isDestroyed?.()) return;
    try {
      userDialog.webContents.send("userDialog:reset");
    } catch {}
  };

  const detachUserCardFocusClose = () => {
    if (userDialogFocusListener) {
      app.removeListener("browser-window-focus", userDialogFocusListener);
      userDialogFocusListener = null;
    }
  };

  const closeUserCardOnOtherWindowFocus = (_event, focusedWindow) => {
    if (userDialog && !userDialog.isDestroyed() && userDialogOpen &&
        focusedWindow !== userDialog && !userDialog.isAlwaysOnTop()) {
      dismissUserCard();
    }
  };

  const attachUserCardFocusClose = () => {
    if (!userDialogFocusListener) {
      userDialogFocusListener = closeUserCardOnOtherWindowFocus;
      app.on("browser-window-focus", userDialogFocusListener);
    }
  };

  // A hidden warm window is closed as far as IPC trust is concerned: only an open card may act.
  const isTrustedUserCardFrame = (e) => userDialogOpen && isTrustedFrame(e, userDialog, "user.html");

  const showUserCardWindow = () => {
    if (!userDialog || userDialog.isDestroyed() || !userDialogOpen) return;
    userDialog.setAlwaysOnTop(false);
    userDialog.setVisibleOnAllWorkspaces(false);
    userDialog.show();
    userDialog.focus();
    // The page is visible now; restore Chromium's default throttling for any later hidden period.
    userDialog.webContents.setBackgroundThrottling?.(true);
    attachUserCardFocusClose();
  };

  const sendUserCardData = () => {
    if (!userDialog || userDialog.isDestroyed() || !userDialogOpen || !userDialogLoaded || !pendingUserDialogData) return;
    const data = pendingUserDialogData;
    pendingUserDialogData = null;
    try {
      userDialog.webContents.send("userDialog:data", data);
    } catch {}
  };

  const dismissUserCard = () => {
    if (!userDialog || userDialog.isDestroyed() || !userDialogOpen) return;
    const previousKickRoom = dialogInfo?.chatroomId;
    detachUserCardFocusClose();
    userDialogOpen = false;
    userDialogWarm = true;
    userDialogWantedToken = null;
    pendingUserDialogData = null;
    dialogInfo = null;
    endUserCardSession();
    try {
      userDialog.hide();
    } catch {}
    userDialog.webContents.setBackgroundThrottling?.(true);
    // Pin state belongs to one card and must not leak to the next user or to the main window.
    userDialog.setAlwaysOnTop(false);
    userDialog.setVisibleOnAllWorkspaces(false);
    if (mainWindow && !mainWindow.isDestroyed()) setAlwaysOnTop(mainWindow);
    allWindows.delete(userDialog);
    metrics.decrementOpenWindows();
    // Clear the hidden page now, so the next open starts from an empty card.
    resetUserCardRenderer();
    clearUserCardWarmTimer();
    const timer = setTimeout(() => {
      if (userDialogWarmTimer === timer) userDialogWarmTimer = null;
      destroyUserCardWindow();
    }, USER_CARD_WARM_IDLE_MS);
    timer.unref?.();
    userDialogWarmTimer = timer;
    releaseExpiredKickRoom(previousKickRoom);
  };

  const destroyUserCardWindow = () => {
    clearUserCardWarmTimer();
    detachUserCardFocusClose();
    const win = userDialog;
    const wasOpen = userDialogOpen;
    const previousKickRoom = dialogInfo?.chatroomId;
    userDialog = null;
    userDialogOpen = false;
    userDialogWarm = false;
    userDialogLoaded = false;
    userDialogWantedToken = null;
    pendingUserDialogData = null;
    dialogInfo = null;
    endUserCardSession();
    if (wasOpen) {
      if (mainWindow && !mainWindow.isDestroyed()) setAlwaysOnTop(mainWindow);
      if (win) allWindows.delete(win);
      metrics.decrementOpenWindows();
    }
    releaseExpiredKickRoom(previousKickRoom);
    if (win && !win.isDestroyed()) {
      try {
        if (typeof win.destroy === "function") win.destroy();
        else win.close();
      } catch {
        try {
          win.close();
        } catch {}
      }
    }
  };

  app.on("before-quit", destroyUserCardWindow);

  ipcMain.handle("userDialog:open", (e, { data: input }) => {
    const previousKickRoom = dialogInfo?.chatroomId;
    let data = input;
    const twitch = input?.platform === "twitch";
    if (twitch) {
      if (!isTrustedFrame(e, mainWindow, "index.html")) return false;
      const card = twitchUserCardOpenPayload(input);
      if (!card) return false;
      endUserCardSession();
      userCardOpener = e.sender;
      userCardSession = card.session;
      data = card.data;
      dialogInfo = null;
    } else {
      endUserCardSession();
      dialogInfo = {
        chatroomId: data.chatroomId,
        userId: data.sender.id,
      };
    }
    const opened = twitch ? true : undefined;
    releaseExpiredKickRoom(previousKickRoom);

    const mainWindowPos = mainWindow.getPosition();
    const newX = mainWindowPos[0] + data.cords[0] - 150;
    const newY = mainWindowPos[1] + data.cords[1] - 100;

    // The page only shows after rendering this token's data, so a reused window never exposes the previous card.
    const renderToken = ++userDialogOpenSeq;
    if (userDialog && !userDialog.isDestroyed()) {
      const wasWarm = userDialogWarm;
      if (wasWarm) {
        clearUserCardWarmTimer();
        userDialogWarm = false;
        userDialogOpen = true;
        allWindows.add(userDialog);
        metrics.incrementOpenWindows();
      }
      userDialog.setPosition(newX, newY);
      // Hiding a focused card hands focus to the main window, which fires the
      // focus listener attached by the previous show. Detach it first, or the
      // hide dismisses the card before its new data is rendered.
      if (userDialog.isVisible?.()) {
        detachUserCardFocusClose();
        userDialog.hide();
      }
      userDialog.setAlwaysOnTop(false);
      userDialog.setVisibleOnAllWorkspaces(false);
      // A reused hidden page must paint the new DOM before `show` maps its surface, or Chromium presents the
      // previous user's last frame. Unthrottled rAF (acknowledged by the renderer) lets it paint while hidden.
      userDialog.webContents.setBackgroundThrottling?.(false);
      userDialogWantedToken = renderToken;
      pendingUserDialogData = { ...data, pinned: false, renderToken, waitForPaint: true };
      if (!wasWarm) resetUserCardRenderer();
      sendUserCardData();
      return opened;
    }
    userDialogOpen = true;
    userDialogWarm = false;
    userDialogLoaded = false;
    userDialogWantedToken = renderToken;
    pendingUserDialogData = { ...data, pinned: false, renderToken, waitForPaint: false };

    const win = new BrowserWindow({
      width: 400,
      height: 560,
      x: newX,
      y: newY,
      show: false,
      resizable: false,
      frame: false,
      transparent: true,
      parent: mainWindow,
      backgroundColor: "#020a05",
      webPreferences: {
        devtools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/dialog.js"),
        sandbox: false,
      },
    });
    userDialog = win;
    metrics.incrementOpenWindows();
    allWindows.add(win);

    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      win.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/user.html`);
    } else {
      win.loadFile(join(mainDir, "../renderer/user.html"));
    }

    win.once("ready-to-show", () => {
      if (userDialog !== win) return;
      userDialogLoaded = true;
      win.webContents.setWindowOpenHandler((details) => {
        shell.openExternal(details.url);
        return { action: "deny" };
      });
      sendUserCardData();
      // The card may have been closed before its page finished loading; clear and pause it now.
      if (!userDialogOpen) resetUserCardRenderer();
    });

    // A crashed card renderer cannot be reused; destroy the window so the next open starts clean.
    win.webContents.on("render-process-gone", () => {
      if (userDialog === win) destroyUserCardWindow();
    });

    win.on("closed", () => {
      if (userDialog !== win) return;
      clearUserCardWarmTimer();
      detachUserCardFocusClose();
      const wasOpen = userDialogOpen;
      const previousKickRoom = dialogInfo?.chatroomId;
      userDialog = null;
      userDialogOpen = false;
      userDialogWarm = false;
      userDialogLoaded = false;
      userDialogWantedToken = null;
      pendingUserDialogData = null;
      dialogInfo = null;
      endUserCardSession();
      allWindows.delete(win);
      if (wasOpen) {
        if (mainWindow && !mainWindow.isDestroyed()) setAlwaysOnTop(mainWindow);
        metrics.decrementOpenWindows();
      }
      releaseExpiredKickRoom(previousKickRoom);
    });
    return opened;
  });

  // The card renderer reports the frame it has committed for a token; only then may the window be shown.
  ipcMain.on("userDialog:rendered", (e, payload) => {
    if (!userDialog || userDialog.isDestroyed() || !userDialogOpen) return;
    if (payload?.renderToken !== userDialogWantedToken) return;
    if (!isTrustedFrame(e, userDialog, "user.html")) return;
    userDialogWantedToken = null;
    showUserCardWindow();
  });

  // Only the opener of the open Twitch card may change or end it, and only through its own session ID.
  const userCardOpenerEvent = (e, payload) =>
    userDialog && userCardSession && e.sender === userCardOpener && payload?.sessionId === userCardSession.id &&
    isTrustedFrame(e, mainWindow, "index.html");

  ipcMain.on("userDialog:update", (e, payload) => {
    if (!userCardOpenerEvent(e, payload)) return;
    const update = {};
    if (payload.logs !== undefined) {
      const logs = twitchUserCardLogs(payload.logs, userCardSession);
      if (!logs) return;
      update.logs = logs;
    }
    if (typeof payload.muted === "boolean") update.muted = payload.muted;
    if (update.logs === undefined && update.muted === undefined) return;
    if (pendingUserDialogData) Object.assign(pendingUserDialogData, update);
    else userDialog.webContents.send("userDialog:update", { sessionId: userCardSession.id, ...update });
  });

  // Like the logs, Twitch mutes belong to the opener's current account. The card sends only its session and desired state.
  ipcMain.handle("userDialog:setTwitchMuted", (e, payload) => {
    if (!isTrustedUserCardFrame(e)) throw new Error("Invalid user dialog sender");
    const session = userCardSession;
    if (!session || payload?.sessionId !== session.id || typeof payload.muted !== "boolean" ||
        session.senderId === `twitch:${session.accountId}` || userCardMuteRequest || userCardOpener.isDestroyed()) return false;
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => finishUserCardMute(false), 5000);
      timer.unref?.();
      userCardMuteRequest = { requestId, resolve, timer };
      userCardOpener.send("userDialog:twitchMuteRequest", { sessionId: session.id, requestId, muted: payload.muted });
    });
  });

  ipcMain.on("userDialog:twitchMuteResult", (e, payload) => {
    if (!userCardOpenerEvent(e, payload) || !userCardMuteRequest || payload.requestId !== userCardMuteRequest.requestId) return;
    finishUserCardMute(payload.ok === true);
  });

  // Time out, ban or unban the card's sender. Like the mute, the card names only its session and the action; the
  // opener's chat window checks that the account may moderate the room and performs it through the Twitch bridge.
  ipcMain.handle("userDialog:twitchModerate", (e, payload) => {
    if (!isTrustedUserCardFrame(e)) throw new Error("Invalid user dialog sender");
    const session = userCardSession;
    const invalidRequest = { ok: false, reason: "invalid_request" };
    if (!session || payload?.sessionId !== session.id || userCardOpener.isDestroyed()) return invalidRequest;
    const { action, duration, reason } = payload;
    if (!["timeout", "ban", "unban"].includes(action) ||
        !validModerationAction({
          action,
          accountId: session.accountId,
          userId: session.senderId.replace(/^twitch:/, ""),
          duration,
          reason,
        })) return invalidRequest;
    if (userCardModerateRequest) return { ok: false, reason: "busy" };
    return new Promise((resolve) => {
      const requestId = randomUUID();
      // A Twitch request may take up to its own 10 s timeout.
      const timer = setTimeout(() => finishUserCardModerate({ ok: false, reason: "uncertain" }), 15_000);
      timer.unref?.();
      userCardModerateRequest = { requestId, resolve, timer };
      userCardOpener.send("userDialog:twitchModerateRequest", { sessionId: session.id, requestId, action, duration, reason });
    });
  });

  ipcMain.on("userDialog:twitchModerateResult", (e, payload) => {
    if (!userCardOpenerEvent(e, payload) || !userCardModerateRequest || payload.requestId !== userCardModerateRequest.requestId) return;
    finishUserCardModerate(
      payload.ok === true
        ? { ok: true }
        : { ok: false, reason: typeof payload.reason === "string" && /^[a-z_]{1,32}$/.test(payload.reason) ? payload.reason : "rejected" },
    );
  });

  ipcMain.on("userDialog:invalidate", (e, payload) => {
    if (!userCardOpenerEvent(e, payload)) return;
    dismissUserCard();
  });

  // Only the dialog's own renderer may close it (close button, Escape).
  ipcMain.on("userDialog:close", (e) => {
    if (userDialog && !userDialog.isDestroyed() && e.sender === userDialog.webContents) dismissUserCard();
  });

  ipcMain.handle("userDialog:pin", async (e, forcePinState) => {
    if (userDialog && !userDialog.isDestroyed() && userDialogOpen) {
      const newPinState = forcePinState !== undefined ? forcePinState : !userDialog.isAlwaysOnTop();

      if (isDev && newPinState) {
        // userDialog.webContents.openDevTools();
      }

      // Don't persist pin state - it should reset when dialog closes
      await userDialog.setAlwaysOnTop(newPinState);
      await userDialog.setVisibleOnAllWorkspaces(newPinState);
    }
  });

  // Auth Dialog Handler
  ipcMain.handle("authDialog:open", (e) => {
    const mainWindowPos = mainWindow.getPosition();
    const currentDisplay = screen.getDisplayNearestPoint({
      x: mainWindowPos[0],
      y: mainWindowPos[1],
    });
    const newX = currentDisplay.bounds.x + Math.round((currentDisplay.bounds.width - 600) / 2);
    const newY = currentDisplay.bounds.y + Math.round((currentDisplay.bounds.height - 750) / 2);

    if (authDialog && !authDialog.isDestroyed()) {
      authDialog.focus();
      return;
    }

    const dialog = new BrowserWindow({
      width: 600,
      minHeight: 400,
      x: newX,
      y: newY,
      show: true,
      resizable: false,
      frame: false,
      transparent: true,
      roundedCorners: true,
      parent: mainWindow,
      icon: iconPath,
      webPreferences: {
        devtools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/dialog.js"),
        sandbox: false,
      },
    });
    authDialog = dialog;
    metrics.incrementOpenWindows();
    allWindows.add(dialog);

    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      dialog.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/auth.html`);
    } else {
      dialog.loadFile(join(mainDir, "../renderer/auth.html"));
    }

    dialog.once("ready-to-show", () => {
      if (dialog.isDestroyed() || authDialog !== dialog) return;
      dialog.show();
      if (devToolsEnabled) {
        dialog.webContents.openDevTools();
      }
    });

    const forgetDialog = () => {
      if (authDialog === dialog) authDialog = null;
    };
    dialog.on("close", forgetDialog);
    dialog.on("closed", () => {
      allWindows.delete(dialog);
      forgetDialog();
      metrics.decrementOpenWindows();
    });
  });

  ipcMain.handle("authDialog:auth", async (e, { data }) => {
    if (data.type) {
      const dialog = authDialog;
      const result = await loginToKick(data.type, dialog);
      if (result) {
        if (dialog && !dialog.isDestroyed()) dialog.close();
        if (authDialog === dialog) authDialog = null;
      }
    }
  });

  ipcMain.handle("authDialog:close", () => {
    const dialog = authDialog;
    authDialog = null;
    if (dialog && !dialog.isDestroyed()) dialog.close();
  });

  ipcMain.handle("alwaysOnTop", () => {
    if (mainWindow) {
      mainWindow.setAlwaysOnTop(!mainWindow.isAlwaysOnTop());
    }
  });

  // Window Controls
  ipcMain.on("minimize", () => {
    if (mainWindow) {
      mainWindow.minimize();
    }
  });

  ipcMain.on("maximize", () => {
    if (mainWindow) {
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    }
  });

  ipcMain.on("close", () => {
    if (mainWindow) {
      mainWindow.close();
    }
  });

  // Get App Info
  ipcMain.handle("get-app-info", () => {
    return {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
    };
  });

  // Telemetry handlers
  ipcMain.handle("telemetry:recordSendOutcome", (event, payload) => {
    const fromReplyThread = replyThreadDialog &&
      !replyThreadDialog.isDestroyed() && event.sender === replyThreadDialog.webContents &&
      event.senderFrame === replyThreadDialog.webContents.mainFrame;
    if (!fromReplyThread) requireMainRendererSender(event);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new TypeError('Invalid send outcome');
    }
    for (const key of Object.keys(payload)) {
      if (key !== 'outcome' && key !== 'messageType' && key !== 'duration' && key !== 'cause') {
        throw new TypeError('Invalid send outcome field');
      }
    }
    const { outcome, messageType, duration, cause } = payload;
    switch (outcome) {
      case 'attempted':
      case 'api_accepted':
      case 'rejected':
      case 'confirmed':
      case 'unconfirmed':
        break;
      default:
        throw new TypeError('Invalid send outcome');
    }
    if ((messageType !== 'regular' && messageType !== 'reply') ||
        typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 ||
        (cause !== undefined && (typeof cause !== 'string' ||
          (!Object.hasOwn(CHAT_ERROR_CODES, cause) && cause !== 'SEND_TIMEOUT' && cause !== 'UNKNOWN_SEND_ERROR')))) {
      throw new TypeError('Invalid send outcome payload');
    }
    if (isTelemetryEnabled()) {
      metrics.recordSendOutcome({ outcome, messageType, duration, platform: 'kick', ...(cause === undefined ? {} : { cause }) });
    }
  });

  ipcMain.handle("telemetry:recordError", (e, { error, context = {} }) => {
    if (isTelemetryEnabled()) {
      const errorObj = new Error(error.message || error);
      errorObj.name = error.name || 'RendererError';
      errorObj.stack = error.stack;
      metrics.recordError(errorObj, context);
    }
  });

  // Fixed operational categories only. Main owns consent and export even before renderer tracing initializes.
  ipcMain.handle("telemetry:runtime-event", (event, payload) => {
    requireMainRendererSender(event);
    const telemetryEnabled = isTelemetryEnabled();
    if (!telemetryEnabled || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    if (payload.kind === 'failure') {
      return runtimeTelemetry.recordFailure({
        source: payload.source, errorType: payload.errorType,
        hmrUpdates: payload.hmrUpdates, hmrMsSinceUpdate: payload.hmrMsSinceUpdate,
      }, telemetryEnabled);
    }
    if (payload.kind === 'auth') {
      return runtimeTelemetry.recordAuth(
        { outcome: payload.outcome, failureType: payload.failureType, status: payload.status }, telemetryEnabled);
    }
    if (payload.kind === 'transport') {
      return runtimeTelemetry.recordTransport({
        transport: payload.transport, state: payload.state, attempt: payload.attempt,
        delayMs: payload.delayMs, code: payload.code, reason: payload.reason,
      }, telemetryEnabled);
    }
    if (payload.kind === 'twitch_hydrate_failure') {
      const { broadcasterId, part, attempt, exhausted, errorType } = payload;
      // Only a room main has open is attributed, so the renderer cannot label a span with any other ID.
      if (!twitch.hasRoom(broadcasterId)) return false;
      return twitchTelemetry?.recordHydrateFailure(
        { broadcasterId, part, attempt, exhausted, errorType }, telemetryEnabled) ?? false;
    }
    if (payload.kind === 'stv_route_anomaly') {
      const { result, setKind, matchCount, action } = payload;
      return runtimeTelemetry.recordStvRouteAnomaly({ result, setKind, matchCount, action }, telemetryEnabled);
    }
    if (payload.kind === 'follow_stopped') {
      const { cause, distance, list } = payload;
      return runtimeTelemetry.recordFollowStopped({ cause, distance, list }, telemetryEnabled);
    }
    return false;
  });

  const isDetachedDialogSender = (event, dialog, page) => {
    if (!dialog || dialog.isDestroyed() || (dialog === userDialog && !userDialogOpen) ||
        event.sender !== dialog.webContents ||
        !event.senderFrame || event.senderFrame !== dialog.webContents.mainFrame) return false;
    const actual = URL.parse(event.senderFrame.url);
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      const expected = new URL(`${process.env.ELECTRON_RENDERER_URL.replace(/\/$/, '')}/${page}`);
      return actual?.protocol === expected.protocol && actual.host === expected.host && actual.pathname === expected.pathname;
    }
    return isAppFileUrl(actual, join(mainDir, '../renderer', page));
  };

  ipcMain.handle("telemetry:asset-load-failed", (event, payload) => {
    if (mainWindow && event.sender === mainWindow.webContents) {
      requireMainRendererSender(event);
    } else {
      const cosmetic = ['emote', 'badge', 'paint'].includes(payload?.role);
      const fromUser = (cosmetic || payload?.role === 'user_profile') && isDetachedDialogSender(event, userDialog, 'user.html');
      const fromThread = (cosmetic || payload?.role === 'emote_channel_icon') &&
        isDetachedDialogSender(event, replyThreadDialog, 'replyThread.html');
      if (!fromUser && !fromThread) throw new Error('Invalid image telemetry sender');
    }
    return runtimeTelemetry.recordAssetFailure(payload);
  });

  // Chat messages render in the main window and the user, reply-thread and search dialogs.
  const linkPreviews = createLinkPreviewFetcher({ net, resolveHost: (host) => session.defaultSession.resolveHost(host) });
  ipcMain.handle("linkPreview:get", (event, url) => {
    if (mainWindow && event.sender === mainWindow.webContents) {
      requireMainRendererSender(event);
    } else if (!isDetachedDialogSender(event, userDialog, 'user.html') &&
        !isDetachedDialogSender(event, replyThreadDialog, 'replyThread.html') &&
        !isDetachedDialogSender(event, searchDialog, 'search.html')) {
      throw new Error('Invalid link preview sender');
    }
    return linkPreviews.get(url);
  });

  ipcMain.handle("telemetry:recordRendererSnapshot", (e, snapshot) => {
    if (isTelemetryEnabled()) {
      metrics.recordRendererSnapshot(snapshot);
    }
  });

  ipcMain.handle("telemetry:recordConnectionError", (e, { chatroomId, errorType }) => {
    if (isTelemetryEnabled()) {
      metrics.recordConnectionError(errorType, chatroomId);
    }
  });

  ipcMain.handle("telemetry:recordMessageReceived", (e, { chatroomId, messageType, streamerName }) => {
    if (isTelemetryEnabled()) {
      metrics.recordMessageReceived(chatroomId, messageType, streamerName);
    }
  });

  ipcMain.handle("telemetry:recordReconnection", (e, { chatroomId, reason }) => {
    if (isTelemetryEnabled()) {
      metrics.recordReconnection(chatroomId, reason);
    }
  });

  ipcMain.handle("telemetry:recordAPIRequest", (e, { endpoint, method, statusCode, duration }) => {
    if (isTelemetryEnabled()) {
      metrics.recordAPIRequest(endpoint, method, statusCode, duration);
    }
  });

  ipcMain.handle("telemetry:recordSevenTVConnectionHealth", (e, { chatroomsCount, connectionsCount, state }) => {
    if (isTelemetryEnabled()) {
      metrics.recordSevenTVConnectionHealth(chatroomsCount, connectionsCount, state);
    }
  });

  ipcMain.handle("telemetry:recordSevenTVWebSocketCreated", (e, { chatroomId, emoteSets }) => {
    if (isTelemetryEnabled()) {
      metrics.recordSevenTVWebSocketCreated(chatroomId, emoteSets);
    }
  });

  ipcMain.handle("telemetry:recordSevenTVEmoteUpdate", (e, { chatroomId, pulled, pushed, updated, duration }) => {
    if (isTelemetryEnabled()) {
      metrics.recordSevenTVEmoteUpdate(chatroomId, pulled, pushed, updated, duration);
    }
  });

  ipcMain.handle("telemetry:recordSevenTVEmoteChanges", (e, { chatroomId, added, removed, updated, setType }) => {
    if (isTelemetryEnabled()) {
      metrics.recordSevenTVEmoteChanges(chatroomId, added, removed, updated, setType);
    }
  });

  ipcMain.handle("telemetry:recordChatroomSwitch", (e, { fromChatroomId, toChatroomId, duration }) => {
    if (isTelemetryEnabled()) {
      metrics.recordChatroomSwitch(fromChatroomId, toChatroomId, duration);
    }
  });

  // Phase 4: User Analytics IPC handlers
  ipcMain.handle("telemetry:startUserSession", (e, { sessionId, userId = null }) => {
    if (isTelemetryEnabled()) {
      return metrics.startUserSession(sessionId, userId);
    }
    return {};
  });

  ipcMain.handle("telemetry:endUserSession", (e, { sessionId }) => {
    if (isTelemetryEnabled()) {
      metrics.endUserSession(sessionId);
    }
  });

  ipcMain.handle("telemetry:recordUserAction", (e, { sessionId, actionType, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.recordUserAction(sessionId, actionType, context);
    }
  });

  ipcMain.handle("telemetry:recordFeatureUsage", (e, { sessionId, featureName, action, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.recordFeatureUsage(sessionId, featureName, action, context);
    }
  });

  ipcMain.handle("telemetry:recordChatEngagement", (e, { sessionId, engagementSeconds }) => {
    if (isTelemetryEnabled()) {
      return metrics.recordChatEngagement(sessionId, engagementSeconds);
    }
  });

  ipcMain.handle("telemetry:recordConnectionQuality", (e, { sessionId, quality, eventType }) => {
    if (isTelemetryEnabled()) {
      return metrics.recordConnectionQuality(sessionId, quality, eventType);
    }
  });

  ipcMain.handle("telemetry:getUserAnalyticsData", (e) => {
    if (isTelemetryEnabled()) {
      return metrics.getUserAnalyticsData();
    }
    return {};
  });

  ipcMain.handle("telemetry:getUserActionTypes", (e) => {
    if (isTelemetryEnabled()) {
      return metrics.getUserActionTypes();
    }
    return {};
  });

  // Phase 4: Performance Budget IPC handlers
  ipcMain.handle("telemetry:monitorUIInteraction", (e, { interactionType, executionTime, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.monitorUIInteraction(interactionType, executionTime, context);
    }
    return 'good';
  });

  ipcMain.handle("telemetry:monitorComponentRender", (e, { componentName, renderTime, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.monitorComponentRender(componentName, renderTime, context);
    }
    return 'good';
  });

  ipcMain.handle("telemetry:monitorWebSocketLatency", (e, { latency, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.monitorWebSocketLatency(latency, context);
    }
    return 'good';
  });

  ipcMain.handle("telemetry:monitorMemoryUsage", (e, { memoryMB, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.monitorMemoryUsage(memoryMB, context);
    }
    return 'good';
  });

  ipcMain.handle("telemetry:monitorCPUUsage", (e, { cpuPercent, context = {} }) => {
    if (isTelemetryEnabled()) {
      return metrics.monitorCPUUsage(cpuPercent, context);
    }
    return 'good';
  });

  ipcMain.handle("telemetry:monitorBundleSize", (e, { bundleName, sizeKB }) => {
    if (isTelemetryEnabled()) {
      return metrics.monitorBundleSize(bundleName, sizeKB);
    }
    return 'good';
  });

  ipcMain.handle("telemetry:getPerformanceData", (e) => {
    if (isTelemetryEnabled()) {
      return metrics.getPerformanceData();
    }
    return {};
  });

  // Memory management IPC handlers
  ipcMain.handle("telemetry:cleanupOldSessions", (e, { maxAgeMs = 24 * 60 * 60 * 1000 } = {}) => {
    if (isTelemetryEnabled()) {
      return metrics.cleanupOldSessions(maxAgeMs);
    }
    return { cleaned: 0, remaining: {} };
  });

  ipcMain.handle("telemetry:forceCleanupSessions", (e) => {
    if (isTelemetryEnabled()) {
      return metrics.forceCleanupSessions();
    }
    return {};
  });

  ipcMain.handle("telemetry:getAnalyticsMemoryStats", (e) => {
    if (isTelemetryEnabled()) {
      return metrics.getAnalyticsMemoryStats();
    }
    return { total_estimated_bytes: 0 };
  });

  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q.
  app.on("window-all-closed", async () => {
    if (process.platform !== "darwin") {
      // Shutdown telemetry before quitting
      try {
        if (isTelemetryEnabled()) {
          if (allWindows.size > 0) {
            const openWindowTitles = getSafeOpenWindowTitles();
            console.error(`[ProcessExit] Closing with ${allWindows.size} windows still open: ${openWindowTitles.join(", ")}`);
            metrics.recordError(new Error("Lingering windows on exit"), { openWindows: openWindowTitles });
          }
          if (shutdownTelemetry) {
            try {
              await shutdownTelemetry();
            } catch (error) {
              console.warn('[Telemetry]: Failed to shutdown telemetry:', error.message);
            }
          }
        }
      } catch (e) {
        console.warn('[WindowAllClosed]: Graceful shutdown encountered an error:', e?.message || e);
      } finally {
        app.quit();
      }
    }
  });

  // A fresh session ID for every open keeps late updates for a previous room or layout out of the singleton window.
  const notifyChattersOpenerClosed = () => {
    if (chattersDialogOpener && !chattersDialogOpener.isDestroyed() && chattersDialogSession) {
      chattersDialogOpener.send("chattersDialog:closed", chattersDialogSession.id);
    }
    chattersDialogOpener = null;
    chattersDialogSession = null;
  };

  // The opener resends a full snapshot when main or the dialog could not prove its base list.
  const requestChattersResync = () => {
    if (chattersDialogOpener && !chattersDialogOpener.isDestroyed() && chattersDialogSession) {
      chattersDialogOpener.send("chattersDialog:resync", { sessionId: chattersDialogSession.id });
    }
  };

  ipcMain.on("chattersDialog:update", (e, payload) => {
    if (!chattersDialog || e.sender !== chattersDialogOpener || !isTrustedFrame(e, mainWindow, "index.html")) return;
    if (!chattersDialogSession || payload?.sessionId !== chattersDialogSession.id) return;
    const update = chattersUpdatePayload(payload, chattersDialogSession);
    if (!update) {
      if (Number.isSafeInteger(payload?.sequence) && payload.sequence > chattersDialogSession.sequence) {
        requestChattersResync();
      }
      return;
    }
    commitChattersUpdate(chattersDialogSession, update);
    if (pendingChattersData) {
      applyChattersUpdate(pendingChattersData, update);
    } else {
      chattersDialog.webContents.send("chattersDialog:update", { sessionId: chattersDialogSession.id, ...update });
    }
  });

  ipcMain.on("chattersDialog:requestResync", (e, payload) => {
    if (!isTrustedFrame(e, chattersDialog, "chatters.html")) return;
    if (!chattersDialogSession || payload?.sessionId !== chattersDialogSession.id) return;
    requestChattersResync();
  });

  ipcMain.handle("chattersDialog:open", (e, input) => {
    if (!isTrustedFrame(e, mainWindow, "index.html")) return false;
    const data = chattersOpenPayload(input?.data);
    if (!data) return false;
    notifyChattersOpenerClosed();
    chattersDialogOpener = e.sender;
    chattersDialogSession = createChattersSession(data);
    if (chattersDialog) {
      if (pendingChattersData) pendingChattersData = data;
      else chattersDialog.webContents.send("chattersDialog:data", { ...data, sequence: chattersDialogSession.sequence });
      chattersDialog.focus();
      return true;
    }
    pendingChattersData = data;

    const mainWindowPos = mainWindow.getPosition();
    const newX = mainWindowPos[0] + 100;
    const newY = mainWindowPos[1] + 100;

    chattersDialog = new BrowserWindow({
      width: 350,
      minWidth: 350,
      height: 600,
      minHeight: 400,
      x: newX,
      y: newY,
      show: false,
      resizable: true,
      frame: false,
      transparent: true,
      roundedCorners: true,
      parent: mainWindow,
      icon: iconPath,
      webPreferences: {
        devtools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/dialog.js"),
        sandbox: false,
      },
    });
    metrics.incrementOpenWindows();
    allWindows.add(chattersDialog);

    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      chattersDialog.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/chatters.html`);
    } else {
      chattersDialog.loadFile(join(mainDir, "../renderer/chatters.html"));
    }

    chattersDialog.once("ready-to-show", () => {
      chattersDialog.show();
      if (devToolsEnabled) {
        chattersDialog.webContents.openDevTools();
      }
      chattersDialog.webContents.send("chattersDialog:data", {
        ...pendingChattersData,
        sequence: chattersDialogSession?.sequence ?? 0,
      });
      pendingChattersData = null;
    });

    chattersDialog.on("closed", () => {
      allWindows.delete(chattersDialog);
      chattersDialog = null;
      pendingChattersData = null;
      notifyChattersOpenerClosed();
      metrics.decrementOpenWindows();
    });
    return true;
  });

  // The Chatters window cannot build a Twitch card; the opener's renderer holds the rows it needs.
  ipcMain.on("chattersDialog:openTwitchUser", (e, payload) => {
    relayChattersTwitchUser(
      {
        fromDialog: isTrustedFrame(e, chattersDialog, "chatters.html"),
        session: chattersDialogSession,
        opener: chattersDialogOpener && !chattersDialogOpener.isDestroyed() ? chattersDialogOpener : null,
        payload,
      },
      (opener, request) => opener.send("chattersDialog:twitchUser", request),
    );
  });

  ipcMain.handle("chattersDialog:close", (e) => {
    if (isTrustedFrame(e, chattersDialog, "chatters.html")) chattersDialog.close();
  });

  // Search Dialog Handler
  let pendingSearchData = null;
  let searchDialogReady = false;

  ipcMain.handle("searchDialog:open", (e, { data }) => {
    if (searchDialog && !searchDialog.isDestroyed()) {
      searchDialog.focus();
      if (data && !searchDialogReady) pendingSearchData = data;
      else searchDialog.webContents.send("searchDialog:data", data);
      return;
    }

    const mainWindowPos = mainWindow.getPosition();
    const newX = mainWindowPos[0] + 100;
    const newY = mainWindowPos[1] + 100;

    const dialog = new BrowserWindow({
      width: 650,
      minWidth: 650,
      height: 600,
      minHeight: 600,
      x: newX,
      y: newY,
      show: false,
      resizable: true,
      frame: false,
      transparent: true,
      roundedCorners: true,
      parent: mainWindow,
      icon: iconPath,
      webPreferences: {
        devtools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/dialog.js"),
        sandbox: false,
      },
    });
    searchDialog = dialog;
    searchDialogReady = false;
    pendingSearchData = data ?? null;
    metrics.incrementOpenWindows();
    allWindows.add(dialog);

    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      dialog.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/search.html`);
    } else {
      dialog.loadFile(join(mainDir, "../renderer/search.html"));
    }

    dialog.once("ready-to-show", () => {
      if (dialog.isDestroyed() || searchDialog !== dialog) return;
      searchDialogReady = true;
      dialog.show();
      if (devToolsEnabled) {
        dialog.webContents.openDevTools({ mode: "detach" });
      }

      if (pendingSearchData) {
        dialog.webContents.send("searchDialog:data", pendingSearchData);
        pendingSearchData = null;
        dialog.webContents.setWindowOpenHandler((details) => {
          shell.openExternal(details.url);
          return { action: "deny" };
        });
      }
    });

    const forgetDialog = () => {
      if (searchDialog === dialog) {
        searchDialog = null;
        pendingSearchData = null;
        searchDialogReady = false;
      }
    };
    dialog.on("close", forgetDialog);
    dialog.on("closed", () => {
      allWindows.delete(dialog);
      forgetDialog();
      metrics.decrementOpenWindows();
    });
  });

  ipcMain.handle("searchDialog:close", () => {
    const dialog = searchDialog;
    searchDialog = null;
    pendingSearchData = null;
    searchDialogReady = false;
    try {
      if (dialog && !dialog.isDestroyed()) dialog.close();
    } catch (error) {
      console.error("[Search Dialog]: Error closing dialog:", error);
    }
  });

  // Settings Dialog Handler
  ipcMain.handle("settingsDialog:open", async (e, { data }) => {
    await openSettingsDialog(data);
  });

  ipcMain.handle("settingsDialog:close", () => {
    const dialog = settingsDialog;
    settingsDialog = null;
    pendingSettingsData = null;
    settingsDialogReady = false;
    try {
      if (dialog && !dialog.isDestroyed()) dialog.close();
    } catch (error) {
      console.error("[Settings Dialog]: Error closing dialog:", error);
    }
  });

  // Reply Input Handler
  ipcMain.handle("reply:open", (e, payload) => {
    forwardReplyOpen(payload?.data, (reply) => mainWindow.webContents.send("reply:data", reply));
  });

  // A reply composed in the detached window goes through the main renderer's chat store.
  // Twitch also uses its own live thread rows, without touching Kick's reply logs.
  let twitchThreadOpener = null;
  let twitchThreadSession = null;
  let twitchThreadSend = null;
  let pendingReplyThreadData = null;
  // The send itself times out after 10 seconds; this only bounds a main window that never answers.
  const TWITCH_THREAD_SEND_TIMEOUT = 45_000;
  // Leave time for the main renderer's 30-second confirmation deadline to answer first.
  const KICK_THREAD_SEND_TIMEOUT = 45_000;
  const kickFailure = (code = "UNKNOWN_SEND_ERROR") => ({ ok: false, code });

  const isKickId = (id) => {
    if (typeof id === "string" && /^[1-9]\d{0,15}$/.test(id)) id = Number(id);
    return Number.isSafeInteger(id) && id > 0;
  };

  // Historical replies can still name their root even when it isn't in the main window's current scrollback.
  const kickThreadTarget = ({ chatroomId, originalMessageId, messages }) => {
    if (!Array.isArray(messages)) return null;
    let target = null;
    for (const row of messages) {
      if (row?.chatroom_id != null && String(row.chatroom_id) !== String(chatroomId)) continue;
      if (row?.id === originalMessageId && row.deleted) return null;
      const root = row?.metadata?.original_message;
      if (root?.id !== originalMessageId) continue;
      if (root.deleted) return null;
      const username = row.metadata.original_sender?.username;
      if (!target && typeof root.content === "string" && typeof username === "string" && username.trim()) {
        target = {
          original_message: { id: root.id, content: root.content },
          original_sender: { username },
        };
      }
    }
    return target;
  };

  const settleKickThreadSend = (thread, result) => {
    const send = thread.send;
    if (!send) return;
    thread.send = null;
    clearTimeout(send.timer);
    send.resolve(result);
  };

  const endKickThreadSession = () => {
    const thread = kickThreadSession;
    kickThreadSession = null;
    // Once dispatched the old renderer may have sent the reply, even if it can't report the outcome.
    if (thread?.send) settleKickThreadSend(thread, kickFailure("SEND_TIMEOUT"));
  };

  const closeKickThreadFor = (contents) => {
    if (kickThreadSession?.opener !== contents) return;
    const previousKickRoom = kickThreadSession.chatroomId;
    endKickThreadSession();
    if (replyThreadDialog && !replyThreadDialog.isDestroyed()) replyThreadDialog.close();
    releaseExpiredKickRoom(previousKickRoom);
  };

  const settleTwitchThreadSend = (result) => {
    const send = twitchThreadSend;
    if (!send) return;
    twitchThreadSend = null;
    clearTimeout(send.timer);
    send.resolve(result);
  };

  const endTwitchThreadSession = () => {
    const opener = twitchThreadOpener;
    const session = twitchThreadSession;
    twitchThreadOpener = null;
    twitchThreadSession = null;
    if (!session) return;
    session.detach();
    settleTwitchThreadSend({ ok: false, reason: "closed" });
    if (!opener.isDestroyed()) opener.send("replyThreadDialog:twitch-closed", session.id);
  };

  const closeTwitchThread = () => {
    endTwitchThreadSession();
    replyThreadDialog?.close();
  };

  // A reloaded main window has lost the thread's session, so nothing could answer a reply any more.
  const watchTwitchThreadOpener = (opener, session) => {
    const onNavigate = (details) => {
      if (twitchThreadSession === session && details?.isMainFrame && !details.isSameDocument) closeTwitchThread();
    };
    opener.on("did-start-navigation", onNavigate);
    session.detach = () => opener.removeListener("did-start-navigation", onNavigate);
  };

  ipcMain.handle("replyThreadDialog:open", (e, { data } = {}) => {
    const previousKickRoom = kickThreadSession?.chatroomId;
    let dialogData;
    const twitch = data?.platform === "twitch";
    if (twitch) {
      if (!isTrustedFrame(e, mainWindow, "index.html")) return false;
      const thread = twitchReplyThreadOpenPayload(data);
      if (!thread) return false;
      endKickThreadSession();
      endTwitchThreadSession();
      twitchThreadOpener = e.sender;
      twitchThreadSession = thread.session;
      watchTwitchThreadOpener(e.sender, thread.session);
      dialogData = thread.data;
    } else {
      if (!mainWindow || mainWindow.isDestroyed() || !data ||
          (data.platform !== undefined && data.platform !== "kick") ||
          !isKickId(data.chatroomId) || typeof data.originalMessageId !== "string" ||
          !data.originalMessageId.trim() || data.originalMessageId.length > 128) return false;
      const fromUserCard = isTrustedFrame(e, userDialog, "user.html") &&
        String(dialogInfo?.chatroomId) === String(data.chatroomId);
      if (!fromUserCard && !isTrustedFrame(e, mainWindow, "index.html")) return false;

      endKickThreadSession();
      endTwitchThreadSession();
      const sessionId = randomUUID();
      kickThreadSession = {
        id: sessionId,
        opener: mainWindow.webContents,
        openerFrame: mainWindow.webContents.mainFrame,
        chatroomId: data.chatroomId,
        accountId: isKickId(data.accountId) ? data.accountId : null,
        originalMessageId: data.originalMessageId,
        metadata: kickThreadTarget(data),
        send: null,
      };
      dialogData = { ...data, sessionId };
    }
    const opened = twitch ? true : undefined;
    releaseExpiredKickRoom(previousKickRoom);
    // Until the window is first shown, the latest data waits for it instead of reaching a page that is still loading.
    if (replyThreadDialog) {
      replyThreadDialog.focus();
      if (pendingReplyThreadData) pendingReplyThreadData = dialogData;
      else replyThreadDialog.webContents.send("replyThreadDialog:data", dialogData);
      return opened;
    }
    pendingReplyThreadData = dialogData;

    const mainWindowPos = mainWindow.getPosition();
    const newX = mainWindowPos[0] + 100;
    const newY = mainWindowPos[1] + 100;

    replyThreadDialog = new BrowserWindow({
      width: 550,
      height: 500,
      x: newX,
      y: newY,
      show: false,
      resizable: false,
      frame: false,
      transparent: true,
      parent: mainWindow,
      webPreferences: {
        devtools: true,
        nodeIntegration: false,
        contextIsolation: true,
        preload: join(mainDir, "../preload/dialog.js"),
        sandbox: false,
      },
    });
    metrics.incrementOpenWindows();
    allWindows.add(replyThreadDialog);

    if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
      replyThreadDialog.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/replyThread.html`);
    } else {
      replyThreadDialog.loadFile(join(mainDir, "../renderer/replyThread.html"));
    }

    replyThreadDialog.once("ready-to-show", () => {
      replyThreadDialog.show();

      if (pendingReplyThreadData) {
        replyThreadDialog.webContents.send("replyThreadDialog:data", pendingReplyThreadData);
      }
      pendingReplyThreadData = null;

      if (devToolsEnabled) {
        replyThreadDialog.webContents.openDevTools();
      }
    });

    replyThreadDialog.on("closed", () => {
      const previousKickRoom = kickThreadSession?.chatroomId;
      pendingReplyThreadData = null;
      endKickThreadSession();
      endTwitchThreadSession();
      allWindows.delete(replyThreadDialog);
      replyThreadDialog = null;
      metrics.decrementOpenWindows();
      releaseExpiredKickRoom(previousKickRoom);
    });
    return opened;
  });

  ipcMain.handle("replyThreadDialog:close", (e) => {
    if (!isTrustedFrame(e, replyThreadDialog, "replyThread.html")) return;
    const previousKickRoom = kickThreadSession?.chatroomId;
    endKickThreadSession();
    try {
      replyThreadDialog.close();
    } catch (error) {
      console.error("[Reply Thread Dialog]: Error closing dialog:", error);
    } finally {
      releaseExpiredKickRoom(previousKickRoom);
    }
  });

  ipcMain.handle("replyThreadDialog:kick-send", (e, payload) => {
    if (!isTrustedFrame(e, replyThreadDialog, "replyThread.html")) throw new Error("Invalid reply thread sender");
    const thread = kickThreadSession;
    if (!thread || payload?.sessionId !== thread.id || !thread.metadata || thread.send ||
        mainWindow?.isDestroyed() || thread.opener !== mainWindow?.webContents || thread.opener.isDestroyed() ||
        thread.openerFrame !== thread.opener.mainFrame || !isTrustedPage(thread.openerFrame, "index.html")) {
      return kickFailure();
    }
    if (thread.accountId == null) return kickFailure("Unauthorized");
    const input = payload.text;
    if (typeof input !== "string" || input.length > 1000) return kickFailure();
    let length = 0;
    for (const _ of input) {
      if (++length > 500) return kickFailure();
    }
    const text = input.trim();
    if (!text) return kickFailure();

    return new Promise((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => settleKickThreadSend(thread, kickFailure("SEND_TIMEOUT")), KICK_THREAD_SEND_TIMEOUT);
      thread.send = { requestId, timer, resolve };
      try {
        thread.opener.send("replyThreadDialog:kick-send-request", {
          sessionId: thread.id,
          requestId,
          chatroomId: thread.chatroomId,
          accountId: thread.accountId,
          metadata: thread.metadata,
          text,
        });
      } catch {
        settleKickThreadSend(thread, kickFailure("SEND_TIMEOUT"));
      }
    });
  });

  ipcMain.on("replyThreadDialog:kick-send-result", (e, payload) => {
    const thread = kickThreadSession;
    if (!thread?.send || payload?.sessionId !== thread.id || payload.requestId !== thread.send.requestId ||
        e?.sender !== thread.opener || e.senderFrame !== thread.openerFrame ||
        !isTrustedFrame(e, mainWindow, "index.html")) return;
    const result = payload.result;
    if (result?.ok === true) {
      settleKickThreadSend(thread, { ok: true });
    } else {
      const code = result?.code;
      const safe = result?.ok === false && typeof code === "string" &&
        (code === "SEND_TIMEOUT" || Object.hasOwn(CHAT_ERROR_CODES, code));
      settleKickThreadSend(thread, kickFailure(safe ? code : undefined));
    }
  });

  // Only the opener of the open Twitch thread may change, end or answer for it, and only through its own session ID.
  const twitchThreadOpenerEvent = (e, payload) =>
    replyThreadDialog && twitchThreadSession && e.sender === twitchThreadOpener &&
    payload?.sessionId === twitchThreadSession.id && isTrustedFrame(e, mainWindow, "index.html");

  ipcMain.on("replyThreadDialog:twitch-update", (e, payload) => {
    if (!twitchThreadOpenerEvent(e, payload)) return;
    const thread = twitchReplyThreadUpdate(payload.thread, twitchThreadSession);
    if (!thread) return;
    twitchThreadSession.target = thread.target?.id ?? null;
    if (pendingReplyThreadData) pendingReplyThreadData.thread = thread;
    else replyThreadDialog.webContents.send("replyThreadDialog:twitch-update", { sessionId: twitchThreadSession.id, thread });
  });

  ipcMain.on("replyThreadDialog:twitch-invalidate", (e, payload) => {
    if (!twitchThreadOpenerEvent(e, payload)) return;
    closeTwitchThread();
  });

  // A reply composed in the thread window. Main relays it to the main window only while it still names the thread's
  // current target, one at a time, and answers with the outcome the main window reports.
  ipcMain.handle("replyThreadDialog:twitch-send", (e, payload) => {
    if (!isDetachedDialogSender(e, replyThreadDialog, "replyThread.html")) throw new Error("Invalid reply thread sender");
    const session = twitchThreadSession;
    if (!session || payload?.sessionId !== session.id || twitchThreadOpener.isDestroyed()) return { ok: false, reason: "closed" };
    const request = twitchReplyThreadSendRequest(payload, session);
    if (!request.ok) return request;
    if (twitchThreadSend) return { ok: false, reason: "busy" };
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(
        () => settleTwitchThreadSend({ ok: false, reason: "network", uncertain: true }),
        TWITCH_THREAD_SEND_TIMEOUT,
      );
      twitchThreadSend = { requestId, resolve, timer };
      twitchThreadOpener.send("replyThreadDialog:twitch-send-request", {
        sessionId: session.id,
        requestId,
        text: request.text,
        targetId: request.targetId,
      });
    });
  });

  ipcMain.on("replyThreadDialog:twitch-send-result", (e, payload) => {
    if (!twitchThreadOpenerEvent(e, payload) || !twitchThreadSend || payload.requestId !== twitchThreadSend.requestId) return;
    settleTwitchThreadSend(twitchReplyThreadSendResult(payload.result));
  });

  // Streamlink Integration
  const findStreamlink = () => {
    const platform = process.platform;
    let possiblePaths = [];

    if (platform === "win32") {
      // Windows common installation paths
      const programFiles = process.env["PROGRAMFILES"] || "C:\\Program Files";
      const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
      const localAppData = process.env["LOCALAPPDATA"] || "C:\\Users\\%USERNAME%\\AppData\\Local";

      possiblePaths = [
        join(programFiles, "Streamlink", "bin", "streamlink.exe"),
        join(programFilesX86, "Streamlink", "bin", "streamlink.exe"),
        join(localAppData, "Programs", "Python", "Python*", "Scripts", "streamlink.exe"),
        "streamlink.exe" // Check PATH
      ];
    } else if (platform === "darwin") {
      // macOS common paths
      possiblePaths = [
        "/usr/local/bin/streamlink",
        "/opt/homebrew/bin/streamlink",
        "/usr/bin/streamlink",
        "streamlink" // Check PATH
      ];
    } else {
      // Linux and other Unix-like systems
      possiblePaths = [
        "/usr/bin/streamlink",
        "/usr/local/bin/streamlink",
        "/home/linuxbrew/.linuxbrew/bin/streamlink",
        "streamlink" // Check PATH
      ];
    }

    // Check each possible path
    for (const path of possiblePaths) {
      try {
        if (path === "streamlink" || path === "streamlink.exe") {
          // For PATH check, verify the command actually exists
          try {
            const result = spawnSync(path, ["--version"], {
              stdio: "pipe",
              timeout: 5000,
              windowsHide: true
            });
            if (result.status === 0) {
              return path;
            }
          } catch (pathError) {
            // Command not found in PATH, continue
            continue;
          }
        } else {
          // Check if file exists for absolute paths
          if (fs.existsSync(path)) {
            return path;
          }
        }
      } catch (error) {
        // Continue checking other paths
        continue;
      }
    }

    return null;
  };

  // A Kick channel slug or a Twitch login, validated so the IPC caller cannot shape the URL.
  const STREAMLINK_CHANNELS = {
    kick: { pattern: /^[a-zA-Z0-9_-]+$/, url: (channel) => `https://kick.com/${channel}` },
    twitch: { pattern: /^[a-zA-Z0-9_]{1,25}$/, url: (channel) => `https://www.twitch.tv/${channel.toLowerCase()}` },
  };

  const launchStreamlink = async (username, platform = "kick") => {
    if (!username) {
      throw new Error("Username is required to launch Streamlink");
    }
    const site = Object.hasOwn(STREAMLINK_CHANNELS, platform) ? STREAMLINK_CHANNELS[platform] : null;
    if (!site) {
      throw new Error("Unsupported Streamlink platform");
    }
    if (typeof username !== 'string' || !site.pattern.test(username)) {
      throw new Error("Invalid username provided for Streamlink");
    }

    // Get user settings
    const streamlinkSettings = store.get("streamlink", {
      enabled: false,
      quality: "best",
      player: "mpv",
      kickLowLatency: true,
      twitchLowLatency: true,
      customArgs: '--player-args="--cache=no --speed=1.01"'
    });

    // Check if Streamlink is enabled
    if (!streamlinkSettings.enabled) {
      throw new Error("Streamlink is disabled. Enable it in Settings > External Players.");
    }

    const streamlinkPath = findStreamlink();

    if (!streamlinkPath) {
      throw new Error("Streamlink not found. Please install Streamlink to use this feature.");
    }

    const streamUrl = site.url(username);
    const userQuality = streamlinkSettings.quality || "best";
    // Helper function to attempt launch with a specific quality
    const attemptLaunch = (quality, isFallback = false) => {
      const args = buildStreamlinkArgs(streamUrl, quality, streamlinkSettings, platform);

      console.log(`[Streamlink]: Attempting launch with quality "${quality}": ${streamlinkPath} ${args.join(" ")}`);

      return new Promise((resolve, reject) => {
        const child = spawn(streamlinkPath, args, {
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });

        let stderr = '';
        let hasResolved = false;

        // Capture stderr to detect quality-related errors
        if (child.stderr) {
          child.stderr.on('data', (data) => {
            stderr += data.toString();
          });
        }

        child.on('error', (error) => {
          if (!hasResolved) {
            hasResolved = true;
            console.error(`[Streamlink]: Launch failed for quality "${quality}":`, error);
            if (error.code === 'ENOENT') {
              reject(new Error("Streamlink not found. Please install Streamlink to use this feature."));
            } else {
              reject(new Error(`Failed to launch Streamlink: ${error.message}`));
            }
          }
        });

        child.on('exit', (code) => {
          console.log(`[Streamlink]: Process exited with code ${code} for quality "${quality}". stderr:`, stderr.trim());

          if (!hasResolved) {
            hasResolved = true;

            if (code === 0) {
              // Success case - process completed normally
              console.log(`[Streamlink]: Successfully completed for ${username} with quality "${quality}"`);
              resolve({
                success: true,
                username,
                streamUrl,
                quality,
                player: streamlinkSettings.player || "default",
                args: args.join(" ")
              });
            } else {
              // Error case - process failed
              const errorMessage = stderr.trim() || `Streamlink exited with code ${code}`;
              console.error(`[Streamlink]: Failed for quality "${quality}":`, errorMessage);

              // Check if error is likely quality-related
              const isQualityError = stderr.includes('Unable to find') ||
                                   stderr.includes('No playable streams found') ||
                                   stderr.includes('quality') ||
                                   code === 1;

              reject(new Error(isQualityError ? `Quality "${quality}" not available` : errorMessage));
            }
          }
        });

        child.on('spawn', () => {
          console.log(`[Streamlink]: Process spawned with PID ${child.pid} for quality "${quality}"`);
          child.unref(); // Allow the parent process to exit independently

          // For successful launches, Streamlink often keeps running to manage the stream
          // Wait a bit to see if it exits immediately with an error, otherwise assume success
          setTimeout(() => {
            if (!hasResolved && child.pid && !child.killed) {
              hasResolved = true;
              console.log(`[Streamlink]: Successfully launched for ${username} with quality "${quality}" (process still running)`);
              resolve({
                success: true,
                username,
                streamUrl,
                quality,
                player: streamlinkSettings.player || "default",
                args: args.join(" ")
              });
            }
          }, 5000); // 5 second delay to catch immediate failures
        });

        // Overall timeout to prevent hanging - longer timeout for fallback attempts
        const timeoutMs = isFallback ? 25000 : 20000;
        setTimeout(() => {
          if (!hasResolved) {
            hasResolved = true;
            reject(new Error(`Streamlink launch timeout for quality "${quality}" after ${timeoutMs/1000}s`));
          }
        }, timeoutMs);
      });
    };

    // First attempt: Try user's preferred quality
    try {
      const result = await attemptLaunch(userQuality);
      return result;
    } catch (error) {
      // Check if this was a quality-related error and user didn't already select "best"
      const isQualityError = error.message.includes('not available') ||
                            error.message.includes('Unable to find') ||
                            error.message.includes('No playable streams found');

      if (isQualityError && userQuality !== 'best' && userQuality !== 'worst') {
        console.log(`[Streamlink]: Quality "${userQuality}" failed, attempting fallback to "best"`);

        try {
          // Second attempt: Fallback to "best" quality with longer timeout
          const result = await attemptLaunch('best', true);
          console.log(`[Streamlink]: Successfully fell back to "best" quality for ${username}`);
          return {
            ...result,
            quality: 'best',
            fallback: true,
            originalQuality: userQuality
          };
        } catch (fallbackError) {
          // If even "best" fails, throw the original error with context
          throw new Error(`Failed to launch stream with quality "${userQuality}" and fallback "best" also failed: ${fallbackError.message}`);
        }
      } else {
        // Re-throw the original error if it wasn't quality-related or user selected "best"
        throw error;
      }
    }
  };

  // Streamlink IPC Handlers
  ipcMain.handle("streamlink:launch", async (event, { username, platform = "kick" } = {}) => {
    try {
      const result = await launchStreamlink(username, platform);
      return { success: true, ...result };
    } catch (error) {
      console.error("[Streamlink IPC]: Error launching:", error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle("streamlink:checkAvailable", async () => {
    try {
      const streamlinkPath = findStreamlink();
      return { available: !!streamlinkPath, path: streamlinkPath };
    } catch (error) {
      console.error("[Streamlink IPC]: Error checking availability:", error);
      return { available: false, error: error.message };
    }
  });

  ipcMain.handle("utils:showNotification", async (event, options) => {
    try {
      const result = await dialog.showMessageBox(mainWindow, {
        type: options.type || "info",
        title: options.title || "KickTalk",
        message: options.message || "",
        detail: options.detail,
        buttons: options.buttons || ["OK"],
        defaultId: 0,
        cancelId: options.buttons ? options.buttons.length - 1 : 0,
      });
      return result;
    } catch (error) {
      console.error("[Utils IPC]: Error showing notification:", error);
      return { response: 0 };
    }
  });

  const sendToMainRenderer = (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(channel, payload);
    }
  };

  return {
    twitch,
    createWindow,
    createTray,
    setupLocalShortcuts,
    sendToMainRenderer,
    getMainWindow: () => mainWindow,
  };
}

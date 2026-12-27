import { contextBridge, ipcRenderer, shell } from "electron";
import { resolve } from "node:path";
import { createDialogPreload, dialogPageForUrl } from "./dialogApi.js";

const loadKick = () => import("../../utils/services/kick/kickAPI.js");
const loadStv = () => import("../../utils/services/seventv/stvAPI.js");

let authStore;
const readCredentials = async () => {
  if (!authStore) {
    const { default: Store } = await import("electron-store");
    authStore ??= new Store({ fileExtension: "env" });
  }
  return { token: authStore.get("SESSION_TOKEN"), session: authStore.get("KICK_SESSION") };
};

if (process.contextIsolated && process.isMainFrame) {
  const rendererDir = resolve(__dirname, "../renderer");
  const devUrl = process.env.NODE_ENV === "development" ? process.env.ELECTRON_RENDERER_URL : undefined;
  const page = dialogPageForUrl(window.location.href, rendererDir, devUrl);
  if (page) {
    const { globals, start } = createDialogPreload(page, {
      ipc: ipcRenderer,
      shell,
      win: window,
      storage: localStorage,
      readCredentials,
      loadKick,
      loadStv,
    });
    for (const [name, api] of Object.entries(globals)) contextBridge.exposeInMainWorld(name, api);
    void start();
  }
}

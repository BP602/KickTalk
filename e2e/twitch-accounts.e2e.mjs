import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { REPO } from "../scripts/lib/isolated-gui-smoke.mjs";
import { expect, test, windowMatching } from "./support/fixtures.mjs";

const SHOTS = path.join(REPO, ".scratch", "twitch");
const CALLBACK_PORT = 17653;
const TWITCH_HOST = "(^|\\.)(twitch\\.tv|ttvnw\\.net|jtvnw\\.net|twitchcdn\\.net)$";
const STATUS_KEYS = new Set(["configured", "account", "sessionOnly", "pending", "elevated", "error"]);
const SECRETISH = /token|secret|verifier|credential|authorization|refresh/i;
const SYNTHETIC_ACCOUNT = { id: "424242", login: "synthetic_viewer" };
const TWITCH_URL_ALERT = "Sign in to Twitch in Settings → Accounts to add a Twitch channel.";

const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name) });

// Resolves 'refused' when nothing listens on the loopback port the Twitch PKCE callback would use.
const probePort = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve("listening");
    });
    socket.once("error", (error) => resolve(error.code === "ECONNREFUSED" ? "refused" : error.code));
  });

// Main-process observers. They only watch; the real twitch:* handlers stay in place until installSynthetic().
const installProbe = (electronApp) =>
  electronApp.evaluate(({ shell, session }, hostSource) => {
    const host = new RegExp(hostSource, "i");
    const probe = { blocked: [], external: [] };
    globalThis.__ktTwitchProbe = probe;
    session.defaultSession.webRequest.onErrorOccurred((details) => {
      try {
        if (host.test(new URL(details.url).hostname)) probe.blocked.push(details.url);
      } catch {
        /* not a URL */
      }
    });
    const record = async (url) => {
      probe.external.push(String(url));
    };
    Object.defineProperty(shell, "openExternal", { value: record, writable: true, configurable: true });
    if (shell.openExternal !== record) throw new Error("shell.openExternal override did not take effect");
    return true;
  }, TWITCH_HOST);

const readProbe = (electronApp) => electronApp.evaluate(() => ({ ...globalThis.__ktTwitchProbe }));

// Synthetic stand-ins for the main-process twitch:* handlers, so the OAuth browser flow is never started. Each action
// broadcasts twitch:statusChanged to every window exactly as the real service does; the test completes or fails the
// pending sign-in with publish().
const installSynthetic = (electronApp, initial) =>
  electronApp.evaluate(({ ipcMain, BrowserWindow }, first) => {
    const state = { status: first, calls: [] };
    globalThis.__ktTwitchSynthetic = state;
    state.publish = (next) => {
      state.status = next;
      for (const win of BrowserWindow.getAllWindows())
        if (!win.isDestroyed()) win.webContents.send("twitch:statusChanged", next);
      return next;
    };
    const clean = ({ error, ...rest }) => rest;
    const actions = {
      status: () => state.status,
      login: () => state.publish({ ...clean(state.status), pending: true }),
      cancel: () => state.publish({ ...clean(state.status), pending: false }),
      logout: () => state.publish({ ...clean(state.status), account: null, pending: false, elevated: false }),
      elevated: (enabled) => state.publish({
        ...clean(state.status),
        pending: enabled,
        elevated: false,
      }),
    };
    for (const [method, run] of Object.entries(actions)) {
      ipcMain.removeHandler(`twitch:${method}`);
      ipcMain.handle(`twitch:${method}`, (_event, ...args) => {
        state.calls.push(method);
        return run(...args);
      });
    }
    return true;
  }, initial);

const publish = (electronApp, status) =>
  electronApp.evaluate((_electron, next) => globalThis.__ktTwitchSynthetic.publish(next), status);
const syntheticCalls = (electronApp) =>
  electronApp.evaluate(() => globalThis.__ktTwitchSynthetic.calls.filter((call) => call !== "status"));

test("twitch accounts stay opt-in, independent of Kick, and never expose tokens", async ({ app }) => {
  const { electronApp, page, profile } = app;
  mkdirSync(SHOTS, { recursive: true });
  const kickSignIn = page.getByRole("button", { name: "Sign in to Kick", exact: true });
  const mentionsButton = page.getByRole("button", { name: "Mentions", exact: true });
  await expect(page.locator(".chatPageContainer")).toBeVisible();
  await expect(kickSignIn).toBeVisible();
  await expect(mentionsButton).toHaveCount(0);
  await installProbe(electronApp);

  const rendererTwitchRequests = [];
  const trackRequests = (target) =>
    target.on("request", (request) => {
      if (new RegExp(TWITCH_HOST, "i").test(new URL(request.url()).hostname))
        rendererTwitchRequests.push(request.url());
    });
  trackRequests(page);

  // --- Opt-in: a fresh profile has no Twitch session, no pending login and no callback listener. ---------------------
  const baseline = await page.evaluate(() => window.app.twitch.status());
  expect(Object.keys(baseline).filter((key) => !STATUS_KEYS.has(key))).toEqual([]);
  expect(baseline).toMatchObject({ account: null, pending: false });
  expect(typeof baseline.configured).toBe("boolean");
  expect(typeof baseline.sessionOnly).toBe("boolean");
  if (baseline.error !== undefined) expect(baseline.error).toBe("not_configured");
  expect(JSON.stringify(baseline)).not.toMatch(SECRETISH);
  expect(await probePort(CALLBACK_PORT)).toBe("refused");

  // --- The bridge exposes public account and chat operations, never Twitch credentials. ---------------------------
  const bridge = await page.evaluate(() => {
    const names = [];
    const walk = (value, trail, depth) => {
      if (!value || (typeof value !== "object" && typeof value !== "function") || depth > 3) return;
      for (const key of Object.keys(value)) {
        names.push([...trail, key].join("."));
        walk(value[key], [...trail, key], depth + 1);
      }
    };
    walk(window.app, [], 0);
    return { twitch: Object.keys(window.app.twitch).sort(), names };
  });
  // Inspect the public bridge in the main window: account authorization and chat operations,
  // with no credential-bearing API exposed.
  expect(bridge.twitch).toEqual([
    "badges",
    "cancel",
    "chatSettings",
    "emotes",
    "history",
    "login",
    "logout",
    "onEvent",
    "onStatus",
    "resolve",
    "retry",
    "send",
    "setElevated",
    "setRooms",
    "status",
  ]);
  expect(bridge.names.filter((name) => /twitch/i.test(name) && SECRETISH.test(name))).toEqual([]);

  await page.evaluate(() => {
    window.__twitchEvents = [];
    window.__twitchUnsubscribe = window.app.twitch.onStatus((status) => window.__twitchEvents.push(status));
  });

  // --- Add Chatroom, signed out of Twitch: show only the Kick field and refuse a pasted Twitch URL. ----------------
  const addButton = page.locator(".titleBarAddChatroomBtn");
  const dialog = page.locator(".navbarDialog");
  await addButton.click();
  await expect(dialog).toHaveClass(/open/);
  await expect(page.getByRole("textbox", { name: "Enter streamer name..." })).toBeVisible();
  await expect(page.locator("#navbar-twitch-name")).toHaveCount(0);
  await shot(page, "e2e-01-add-chatroom-signed-out.png");

  await page.locator("#navbar-streamer-name").fill("https://twitch.tv/synthetic_channel");
  await page.locator("#navbar-streamer-name").press("Enter");
  await expect(dialog.getByRole("alert").filter({ hasText: TWITCH_URL_ALERT })).toHaveText(TWITCH_URL_ALERT);
  await expect(page.locator(".chatroomStreamer")).toHaveCount(0);
  await shot(page, "e2e-02-add-chatroom-twitch-url-refused.png");
  await page.locator("#navbar-streamer-name").fill("");
  await page.keyboard.press("Escape");
  await expect(dialog).not.toHaveClass(/open/);

  // --- Settings > Accounts: Kick and Twitch are separate sections; neither signs in on open. -----------------------
  await page.locator(".titleBarSettingsBtn").click();
  const settings = await windowMatching(electronApp, "settings.html");
  trackRequests(settings);
  await expect(settings.locator(".settingsDialogHeader")).toContainText("Settings");
  await settings.getByRole("button", { name: "Accounts", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Accounts" })).toBeVisible();

  const kick = settings.getByRole("region", { name: "Kick", exact: true });
  const twitch = settings.getByRole("region", { name: "Twitch", exact: true });
  await expect(kick.getByText("Not signed in")).toBeVisible();
  await expect(kick.getByRole("button", { name: "Sign in to Kick" })).toBeVisible();
  await expect(twitch.getByRole("status")).toHaveText(/This build has no Twitch Client ID\.|Not signed in/);
  await expect(twitch.getByRole("alert")).toHaveCount(0);
  await expect(twitch.getByRole("button", { name: "Cancel Twitch sign-in" })).toHaveCount(0);
  await expect(twitch.getByRole("button", { name: "Sign out of Twitch" })).toHaveCount(0);
  await shot(settings, "e2e-03-accounts-initial.png");

  // Nothing above may have reached Twitch or opened a browser.
  expect(await probePort(CALLBACK_PORT)).toBe("refused");
  expect(await readProbe(electronApp)).toEqual({ blocked: [], external: [] });
  expect(rendererTwitchRequests).toEqual([]);

  // --- From here the OAuth service is replaced by synthetic handlers; real login/logout would open a browser. -------
  await installSynthetic(electronApp, { configured: true, account: null, sessionOnly: true, pending: false });
  await publish(electronApp, { configured: true, account: null, sessionOnly: true, pending: false });
  await expect(twitch.getByRole("status")).toHaveText("Not signed in");
  const signIn = twitch.getByRole("button", { name: "Sign in to Twitch" });
  await expect(signIn).toBeEnabled();

  // Sign-in starts only on click, shows a pending state, and can be cancelled.
  expect(await syntheticCalls(electronApp)).toEqual([]);
  await signIn.click();
  await expect(twitch.getByRole("status")).toHaveText("Finish signing in in your browser, then return to KickTalk.");
  await expect(twitch.getByRole("button", { name: "Sign in to Twitch" })).toHaveCount(0);
  await shot(settings, "e2e-04-accounts-pending.png");
  await twitch.getByRole("button", { name: "Cancel Twitch sign-in" }).click();
  await expect(twitch.getByRole("status")).toHaveText("Not signed in");
  await expect(twitch.getByRole("button", { name: "Cancel Twitch sign-in" })).toHaveCount(0);
  await expect(twitch.getByRole("alert")).toHaveCount(0);

  // A declined sign-in surfaces a readable error and leaves the account signed out.
  await twitch.getByRole("button", { name: "Sign in to Twitch" }).click();
  await expect(twitch.getByRole("button", { name: "Cancel Twitch sign-in" })).toBeVisible();
  await publish(electronApp, { configured: true, account: null, sessionOnly: true, pending: false, error: "denied" });
  await expect(twitch.getByRole("alert")).toHaveText(
    "Twitch sign-in was declined. Try again if you want to connect Twitch.",
  );
  await expect(twitch.getByRole("status")).toHaveText("Not signed in");
  await shot(settings, "e2e-05-accounts-denied.png");

  // Retrying clears the error; completing sign-in shows the account without touching Kick.
  await twitch.getByRole("button", { name: "Sign in to Twitch" }).click();
  await expect(twitch.getByRole("alert")).toHaveCount(0);
  await expect(twitch.getByRole("button", { name: "Cancel Twitch sign-in" })).toBeVisible();
  await publish(electronApp, { configured: true, account: SYNTHETIC_ACCOUNT, sessionOnly: true, pending: false });
  await expect(twitch.getByRole("status")).toHaveText("Signed in as synthetic_viewer");
  await expect(twitch.getByText(/Secure storage is unavailable/)).toBeVisible();
  await expect(twitch.getByRole("button", { name: "Sign out of Twitch" })).toBeEnabled();
  await expect(kick.getByText("Not signed in")).toBeVisible();
  await expect(kick.getByRole("button", { name: "Sign in to Kick" })).toBeVisible();
  await shot(settings, "e2e-06-accounts-twitch-signed-in.png");

  const elevated = twitch.getByLabel("Streamer & moderator events", { exact: true });
  const cancel = twitch.getByRole("button", { name: "Cancel Twitch sign-in" });
  const toggleElevated = async () => {
    await expect(elevated).toBeEnabled();
    await elevated.press("Space");
  };
  await expect(elevated).not.toBeChecked();
  await toggleElevated();
  await expect(cancel).toBeVisible();
  await expect(elevated).toBeDisabled();
  const signedIn = { configured: true, account: SYNTHETIC_ACCOUNT, sessionOnly: true, pending: false };
  await publish(electronApp, { ...signedIn, elevated: false, error: "elevated_scope_missing" });
  await expect(twitch.getByRole("alert")).toContainText("Twitch did not grant all event permissions");
  await expect(twitch.getByRole("status")).toHaveText("Signed in as synthetic_viewer");
  await expect(elevated).not.toBeChecked();

  await toggleElevated();
  await expect(cancel).toBeVisible();
  await expect(elevated).toBeDisabled();
  await publish(electronApp, { ...signedIn, elevated: true });
  await expect(elevated).toBeChecked();
  await toggleElevated();
  await expect(elevated).not.toBeChecked();
  await expect(twitch.getByRole("status")).toHaveText("Signed in as synthetic_viewer");

  // A Twitch-only session can open and close Mentions without signing in to Kick.
  await expect(kickSignIn).toBeVisible();
  await expect(mentionsButton).toBeVisible();
  await mentionsButton.click();
  const mentionsHeading = page.getByRole("heading", { name: "All Mentions" });
  await expect(mentionsHeading).toBeVisible();
  await expect(mentionsButton).toHaveAttribute("aria-pressed", "true");
  await mentionsButton.click();
  await expect(mentionsHeading).toHaveCount(0);
  await expect(mentionsButton).toHaveAttribute("aria-pressed", "false");

  // Add Chatroom now offers a separate Twitch field next to the Kick one.
  await addButton.click();
  await expect(dialog).toHaveClass(/open/);
  await expect(page.locator("#navbar-streamer-name")).toBeVisible();
  await expect(page.getByLabel("Twitch channel")).toBeVisible();
  await expect(page.locator("#navbar-twitch-name")).toBeVisible();
  await shot(page, "e2e-07-add-chatroom-twitch-signed-in.png");
  await page.keyboard.press("Escape");
  await expect(dialog).not.toHaveClass(/open/);

  // Sign out clears only Twitch.
  await twitch.getByRole("button", { name: "Sign out of Twitch" }).click();
  await expect(twitch.getByRole("status")).toHaveText("Not signed in");
  await expect(twitch.getByRole("button", { name: "Sign in to Twitch" })).toBeEnabled();
  await expect(twitch.getByText(/Secure storage/)).toHaveCount(0);
  await expect(kickSignIn).toBeVisible();
  await expect(mentionsButton).toHaveCount(0);
  await shot(settings, "e2e-08-accounts-signed-out.png");

  await addButton.click();
  await expect(dialog).toHaveClass(/open/);
  await expect(page.locator("#navbar-twitch-name")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toHaveClass(/open/);

  expect(await syntheticCalls(electronApp)).toEqual([
    "login", "cancel", "login", "login", "elevated", "elevated", "elevated", "logout",
  ]);

  // The main window received the same broadcasts, carrying only public status fields.
  const events = await page.evaluate(() => window.__twitchEvents);
  expect(events.length).toBeGreaterThanOrEqual(8);
  for (const event of events) {
    expect(Object.keys(event).filter((key) => !STATUS_KEYS.has(key))).toEqual([]);
    if (event.account) expect(Object.keys(event.account).sort()).toEqual(["id", "login"]);
    expect(JSON.stringify(event)).not.toMatch(SECRETISH);
  }
  expect(events.some((event) => event.pending === true)).toBe(true);
  expect(events.some((event) => event.account?.login === "synthetic_viewer")).toBe(true);
  expect(events.at(-1)).toMatchObject({ account: null, pending: false });

  // The unsubscribe function returned by onStatus stops delivery.
  await page.evaluate(() => window.__twitchUnsubscribe());
  await publish(electronApp, { configured: true, account: SYNTHETIC_ACCOUNT, sessionOnly: true, pending: false });
  await expect(twitch.getByRole("status")).toHaveText("Signed in as synthetic_viewer");
  expect(await page.evaluate(() => window.__twitchEvents.length)).toBe(events.length);

  // --- Nothing leaked: no browser launch, no Twitch network, no stored tokens. -------------------------------------
  expect(await readProbe(electronApp)).toEqual({ blocked: [], external: [] });
  expect(rendererTwitchRequests).toEqual([]);
  expect(await probePort(CALLBACK_PORT)).toBe("refused");
  const stored = readdirSync(profile)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readFileSync(path.join(profile, name), "utf8"))
    .join("\n");
  expect(stored).not.toMatch(/access_?token|refresh_?token|client_?secret|synthetic_viewer/i);
  const local = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(local).not.toMatch(/twitch[^"]*(token|secret)|synthetic_viewer/i);
});

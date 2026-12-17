import { mkdirSync } from "node:fs";
import path from "node:path";
import { exposeChatStore, REPO } from "../scripts/lib/isolated-gui-smoke.mjs";
import { expect, test } from "./support/fixtures.mjs";

// Paired draft locking and the Kick timeout retry guard on synthetic data. The Kick room's realtime registration is
// stubbed, the main process fakes the public twitch:<method> IPC channels, and Kick sends are recorded at the store's
// sendMessage action, so nothing leaves the app. The entry's request guard keeps it offline.
const SHOTS = path.join(REPO, ".scratch", "chat-actions");
mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => {
  await expect(page.locator(".loaderContainer")).toHaveCSS("opacity", "0");
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

const KICK_ID = 9501;
const TWITCH_BROADCASTER = "4401";
const TWITCH_ID = `twitch:${TWITCH_BROADCASTER}`;
const ACCOUNT = { id: "777", login: "signed_viewer" };
const KICK_ACCOUNT = { id: 9999, username: "kick_viewer", identity: { color: "#4a8", badges: [] } };
const TWITCH_CHANNEL = {
  id: TWITCH_BROADCASTER,
  login: "twitch_pal",
  displayName: "TwitchPal",
  avatar: null,
  title: "Synthetic Twitch stream",
  viewers: 12,
  live: false,
};
const KICK_CHANNEL = {
  id: KICK_ID,
  user_id: KICK_ID,
  slug: "kick-pal",
  chatroom: { id: KICK_ID },
  user: { id: KICK_ID, username: "kick-pal", profile_pic: null },
  livestream: null,
  subscriber_badges: [],
};
const KICK_DRAFT = "Kick draft in progress";
const TWITCH_DRAFT = "Twitch draft in progress";
const CONFIRM = "This message may already be visible. Send again?";
const TIMEOUT = { id: "failed-timeout", content: "Maybe delivered already" };
const DEFINITE = { id: "failed-definite", content: "Definitely not delivered" };

// Replaces the twitch:<method> handlers in the main process with a signed-in synthetic account that never sends.
const installTwitchFake = (electronApp) =>
  electronApp.evaluate(
    ({ ipcMain, BrowserWindow }, seed) => {
      const fake = { account: null, rooms: [], sends: 0 };
      globalThis.__ktTwitchFake = fake;
      const status = () => ({ configured: true, account: fake.account, pending: false, sessionOnly: false });
      const broadcast = (channel, payload) => {
        for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(channel, payload);
      };
      const connectAll = () => {
        if (!fake.account) return;
        for (const id of fake.rooms) {
          broadcast("twitch:event", { kind: "state", broadcasterId: id, state: "connecting" });
          setTimeout(() => broadcast("twitch:event", { kind: "state", broadcasterId: id, state: "connected" }), 20);
        }
      };
      const handle = (method, fn) => {
        ipcMain.removeHandler(`twitch:${method}`);
        ipcMain.handle(`twitch:${method}`, (_event, ...args) => fn(...args));
      };
      handle("status", status);
      handle("login", () => {
        fake.account = seed.account;
        broadcast("twitch:statusChanged", status());
        connectAll();
        return status();
      });
      handle("resolve", () => seed.channel);
      handle("badges", () => ({}));
      handle("emotes", () => []);
      handle("chatSettings", () => null);
      handle("history", () => ({ ok: false, reason: "disabled" }));
      handle("setRooms", (rooms) => {
        fake.rooms = [...rooms];
        connectAll();
      });
      handle("send", () => {
        fake.sends += 1;
        return { ok: false, reason: "Synthetic fixture never sends." };
      });
    },
    { account: ACCOUNT, channel: TWITCH_CHANNEL },
  );

const composerToggle = (scope) => scope.getByRole("button", { name: /^(Sending to|Replying on) / });
const sendingTo = (platform) => new RegExp(`^Sending to ${platform}\\.`);
const drafts = (page) => page.evaluate(() => Object.fromEntries(window.__fixtureStore.getState().draftMessages));

// Changes which platforms are live, then waits two frames so a target that was going to follow has done so.
const setLive = (page, kickLive, twitchLive) =>
  page.evaluate(
    ({ kickId, twitchId, kickLive, twitchLive }) => {
      window.__fixtureStore.setState((state) => ({
        chatrooms: state.chatrooms.map((room) =>
          room.id === kickId
            ? { ...room, isStreamerLive: kickLive }
            : room.id === twitchId
              ? { ...room, live: twitchLive }
              : room,
        ),
      }));
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    { kickId: KICK_ID, twitchId: TWITCH_ID, kickLive, twitchLive },
  );

test("paired drafts hold their platform until cleared, and a Kick timeout asks before sending again", async ({
  app,
}) => {
  const { electronApp, page } = app;
  const mainPane = page.locator("#chatPane-main");
  const toggle = composerToggle(mainPane);
  const kickEditor = mainPane.locator(".chatInput[contenteditable]");
  const twitchEditor = mainPane.getByLabel("Twitch message");
  const twitchSends = () => electronApp.evaluate(() => globalThis.__ktTwitchFake.sends);
  const kickSends = () => page.evaluate(() => window.__kickSends);

  await test.step("a combined pair is open on a signed-in synthetic Twitch account with Kick sends recorded", async () => {
    await installTwitchFake(electronApp);
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator(".chatPageContainer")).toBeVisible();
    await exposeChatStore(page, path.join(REPO, "out"));
    const added = await page.evaluate(
      ({ kick, twitch, kickAccount }) => {
        const store = window.__fixtureStore;
        window.__kickSends = [];
        // The seam for Kick sends: a retry reaches this action and nothing beyond it.
        store.setState({
          registerKickRoom: async () => {},
          currentUser: kickAccount,
          sendMessage: async (chatroomId, content) => {
            window.__kickSends.push({ chatroomId, content });
            return true;
          },
        });
        return store.getState().addRooms({ kick, twitch, combined: true });
      },
      { kick: KICK_CHANNEL, twitch: TWITCH_CHANNEL, kickAccount: KICK_ACCOUNT },
    );
    expect(added).toEqual({ id: KICK_ID });
    await page.locator(".chatroomStreamer").filter({ hasText: "kick-pal" }).click();
    await page.evaluate(() => window.app.twitch.login());
    await expect
      .poll(() => page.evaluate((id) => window.__fixtureStore.getState().twitchStates[id]?.state, TWITCH_ID))
      .toBe("connected");
  });

  const switchTo = async (platform) => {
    if (!sendingTo(platform).test(await toggle.getAttribute("aria-label"))) await toggle.click();
    await expect(toggle).toHaveAccessibleName(sendingTo(platform));
  };
  // Live changes leave the one accessible control as it was: same name, enabled, the only one in the tree.
  const expectHeld = async (platform, label) => {
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toBeEnabled();
    await expect(toggle).toHaveAttribute("aria-label", label);
    await expect(toggle).toHaveAccessibleName(sendingTo(platform));
    expect(await drafts(page)).toEqual({ [KICK_ID]: KICK_DRAFT, [TWITCH_ID]: TWITCH_DRAFT });
    if (platform === "Kick") await expect(kickEditor).toHaveText(KICK_DRAFT);
    else await expect(twitchEditor).toHaveValue(TWITCH_DRAFT);
  };

  await test.step("a draft holds its platform against live changes, an explicit switch moves it, clearing releases it", async () => {
    await setLive(page, false, false);
    await switchTo("Kick");
    await kickEditor.click();
    await kickEditor.pressSequentially(KICK_DRAFT);
    await switchTo("Twitch");
    await expect(twitchEditor).toBeEnabled();
    await twitchEditor.fill(TWITCH_DRAFT);
    await expect.poll(() => drafts(page)).toEqual({ [KICK_ID]: KICK_DRAFT, [TWITCH_ID]: TWITCH_DRAFT });

    const twitchLabel = await toggle.getAttribute("aria-label");
    for (const [kickLive, twitchLive] of [
      [true, false],
      [false, true],
      [true, true],
      [false, false],
    ]) {
      await setLive(page, kickLive, twitchLive);
      await expectHeld("Twitch", twitchLabel);
    }
    await setLive(page, true, false);
    await shot(page, "01-draft-holds-twitch-while-kick-live");

    // Switching on purpose still works; the platform switched to holds because it has a draft.
    await setLive(page, false, false);
    await toggle.click();
    await expect(toggle).toHaveAccessibleName(sendingTo("Kick"));
    const kickLabel = await toggle.getAttribute("aria-label");
    expect(kickLabel).not.toBe(twitchLabel);
    for (const [kickLive, twitchLive] of [
      [false, true],
      [true, true],
      [true, false],
      [false, false],
    ]) {
      await setLive(page, kickLive, twitchLive);
      await expectHeld("Kick", kickLabel);
    }

    // Clearing the visible draft releases it at once, even though the other platform still has a draft; the target
    // follows the live platform, and the Twitch draft then holds it in turn until it is cleared as well.
    await kickEditor.click();
    await kickEditor.press("Control+A");
    await kickEditor.press("Delete");
    await expect.poll(() => drafts(page)).toEqual({ [TWITCH_ID]: TWITCH_DRAFT });
    await setLive(page, false, true);
    await expect(toggle).toHaveAccessibleName(sendingTo("Twitch"));
    await setLive(page, true, false);
    await expect(toggle).toHaveAccessibleName(sendingTo("Twitch"));
    await expect(twitchEditor).toHaveValue(TWITCH_DRAFT);
    await twitchEditor.fill("");
    await expect.poll(() => drafts(page)).toEqual({});
    await expect(toggle).toHaveAccessibleName(sendingTo("Kick"));
    await setLive(page, false, true);
    await expect(toggle).toHaveAccessibleName(sendingTo("Twitch"));
    await expect(toggle).toBeEnabled();
    await shot(page, "02-drafts-cleared-target-follows-live");
    expect(await twitchSends()).toBe(0);
    expect(await kickSends()).toEqual([]);
  });

  await test.step("a Kick send timeout asks before sending again while a definite failure retries in one click", async () => {
    const row = (id) => mainPane.locator(`[data-message-id="${id}"]`);
    const retry = (id) => row(id).getByRole("button", { name: "Retry sending message", exact: true });
    const copy = (id) => row(id).getByRole("button", { name: "Copy message", exact: true });
    const sendAgain = mainPane.getByRole("button", { name: "Send again", exact: true });
    const cancel = mainPane.getByRole("button", { name: "Cancel", exact: true });
    const failure = (id) =>
      page.evaluate(
        ({ roomId, id }) => {
          const found = window.__fixtureStore.getState().messages[roomId]?.find((message) => message.id === id);
          return found && { state: found.state, failureCode: found.failureCode };
        },
        { roomId: KICK_ID, id },
      );
    const seedFailed = ({ id, content }, failure) =>
      page.evaluate(
        ({ roomId, id, content, failure, sender }) => {
          const store = window.__fixtureStore.getState();
          store.addMessage(roomId, {
            id,
            tempId: id,
            content,
            type: "message",
            sender,
            metadata: {},
            created_at: new Date().toISOString(),
            state: "optimistic",
            isOptimistic: true,
          });
          store.updateMessageState(roomId, id, "failed", failure);
        },
        { roomId: KICK_ID, id, content, failure, sender: KICK_ACCOUNT },
      );

    await seedFailed(TIMEOUT, {
      code: "SEND_TIMEOUT",
      reason: "Delivery could not be confirmed. Your message may have been sent; check chat before retrying.",
    });
    await seedFailed(DEFINITE, { code: "UNKNOWN_SEND_ERROR", reason: "An error occurred while sending your message." });
    await expect(retry(TIMEOUT.id)).toBeVisible();
    await expect(retry(DEFINITE.id)).toBeVisible();

    // Opening the question sends nothing, and Copy stays.
    await retry(TIMEOUT.id).click();
    await expect(mainPane.getByText(CONFIRM)).toBeVisible();
    await expect(sendAgain).toBeVisible();
    await expect(cancel).toBeVisible();
    await expect(copy(TIMEOUT.id)).toBeVisible();
    await shot(page, "03-timeout-retry-confirmation");
    expect(await kickSends()).toEqual([]);

    // Cancel leaves the failed row to retry later.
    await cancel.click();
    await expect(mainPane.getByText(CONFIRM)).toHaveCount(0);
    await expect(retry(TIMEOUT.id)).toBeVisible();
    await expect(copy(TIMEOUT.id)).toBeVisible();
    expect(await failure(TIMEOUT.id)).toEqual({ state: "failed", failureCode: "SEND_TIMEOUT" });
    expect(await kickSends()).toEqual([]);

    // Send again sends exactly once.
    await retry(TIMEOUT.id).click();
    await sendAgain.click();
    await expect.poll(kickSends).toEqual([{ chatroomId: KICK_ID, content: TIMEOUT.content }]);
    await expect(row(TIMEOUT.id)).toHaveCount(0);
    await expect(mainPane.getByText(CONFIRM)).toHaveCount(0);

    // A definite failure retries in one click without asking.
    await retry(DEFINITE.id).click();
    await expect.poll(kickSends).toEqual([
      { chatroomId: KICK_ID, content: TIMEOUT.content },
      { chatroomId: KICK_ID, content: DEFINITE.content },
    ]);
    await expect(row(DEFINITE.id)).toHaveCount(0);
    await expect(mainPane.getByText(CONFIRM)).toHaveCount(0);
    expect(await twitchSends()).toBe(0);
  });
});

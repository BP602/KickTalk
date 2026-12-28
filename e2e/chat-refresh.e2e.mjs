import path from "node:path";
import { exposeChatStore, REPO } from "../scripts/lib/isolated-gui-smoke.mjs";
import { closeDialog, expect, readStore, test, windowMatching } from "./support/fixtures.mjs";

test("paired chat follows bursts through history rollover and respects paused reading", async ({ app }) => {
  const { page, electronApp, profile } = app;
  await expect(page.locator(".chatPageContainer")).toBeVisible();
  await exposeChatStore(page, path.join(REPO, "out"));
  await electronApp.evaluate(({ ipcMain, BrowserWindow }) => {
    // Every scroll below is either the reader's or the list following, so none may be reported as a failure.
    globalThis.followStops = [];
    ipcMain.removeHandler("telemetry:runtime-event");
    ipcMain.handle("telemetry:runtime-event", (_event, payload) => {
      if (payload?.kind === "follow_stopped") globalThis.followStops.push(payload);
      return false;
    });
    for (const method of ["resolve", "setRooms", "badges"]) {
      ipcMain.removeHandler(`twitch:${method}`);
      ipcMain.handle(`twitch:${method}`, () => ({}));
    }
    BrowserWindow.getAllWindows()[0].webContents.send("twitch:statusChanged", {
      configured: true, account: { id: "77", login: "viewer" },
    });
  });
  await page.evaluate(() => {
    const store = window.__fixtureStore;
    store.setState({ registerKickRoom: async () => {}, chatHistorySettings: { chatHistoryLength: 80 } });
    store.getState().addRooms({
      kick: { id: 42, user_id: 42, slug: "fixture", chatroom: { id: 42 }, user: { id: 42, username: "fixture" } },
      twitch: { id: "43", login: "other" },
    });
  });
  await page.locator(".chatroomStreamer").first().click();
  const scroller = page.locator('.chatContainer[data-twitch-room-id="twitch:43"] .chatMessageScroller');
  await expect(scroller).toBeVisible();
  const burst = async (prefix, count, { tall = false } = {}) => {
    await Promise.all([
      page.evaluate(async ({ prefix, count, tall }) => {
        const store = window.__fixtureStore;
        const start = performance.now();
        for (let i = 0; i < count; i++) {
          const id = `${prefix}-kick-${i}`;
          void store.getState().handleKickMessage(42, {
            event: "ChatMessageEvent",
            data: JSON.stringify({ id, type: "message", content: tall ? `${id} ${"word ".repeat((i * 17) % 40)}` : id, created_at: new Date().toISOString(),
              sender: { id: 55, username: "listener", identity: { badges: [] } } }),
          });
          if (i % 4 === 3) await new Promise(resolve => setTimeout(resolve, Math.max(0, start + (i + 1) * 5 - performance.now())));
        }
      }, { prefix, count, tall }),
      electronApp.evaluate(async ({ BrowserWindow }, { prefix, count }) => {
        const target = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes("index.html"));
        const start = performance.now();
        for (let i = 0; i < count; i++) {
          const text = `${prefix}-twitch-${i}`;
          target.webContents.send("twitch:event", { kind: "notification", broadcasterId: "43", type: "channel.chat.message",
            event: { message_id: text, chatter_user_id: "88", chatter_user_login: "reader", message: { text, fragments: [{ type: "text", text }] } },
          });
          if (i % 4 === 3) await new Promise(resolve => setTimeout(resolve, Math.max(0, start + (i + 1) * 5 - performance.now())));
        }
      }, { prefix, count }),
    ]);
  };
  const performancePanel = async () => {
    await page.locator(".titleBarSettingsBtn").click();
    const settings = await windowMatching(electronApp, "settings.html");
    await settings.getByRole("button", { name: "Performance", exact: true }).click();
    return settings;
  };
  const refresh = settings => settings.getByRole("slider", { name: "Chat FPS limit" });
  const choose = async (settings, key, mode, label = `${mode} FPS`) => {
    await refresh(settings).press(key);
    await expect(refresh(settings)).toHaveAttribute("aria-valuetext", label);
    await expect.poll(() => readStore(profile).chatrooms?.refreshMode).toBe(mode);
  };
  const close = async settings => {
    // Once the dialog is gone, the display server can report its own pointer, which rests over the messages, to the main
    // window. Move away only after that; otherwise chat stays held as if the reader were hovering a message.
    const pointerBack = page.evaluate(() => new Promise(resolve => {
      const timeout = setTimeout(resolve, 1000);
      document.addEventListener("pointerover", () => { clearTimeout(timeout); resolve(); }, { once: true, capture: true });
    }));
    await closeDialog(settings);
    await pointerBack;
    await page.mouse.move(2, 2);
  };
  const settings = await performancePanel();
  await expect(refresh(settings)).toHaveAttribute("aria-valuetext", "60 FPS");
  await choose(settings, "Home", "custom", "Custom");
  await expect(settings.getByText("Batching Interval", { exact: true }).first()).toBeVisible();
  await choose(settings, "ArrowRight", 15);
  await choose(settings, "ArrowRight", 20);
  await settings.locator("#settings-show-chat-performance-label").click();
  await expect(settings.getByRole("switch", { name: "Show chat performance" })).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => readStore(profile).chatrooms.showChatPerformance).toBe(true);
  await settings.screenshot({ path: path.join(profile, "..", "settings.png") });
  const kickLimit = settings.getByRole("spinbutton", { name: "Kick chatroom limit" });
  await expect(kickLimit).toHaveValue("20");
  await expect(settings.getByRole("spinbutton", { name: "Twitch chatroom limit" })).toHaveValue("20");
  await kickLimit.fill("30");
  await expect.poll(() => readStore(profile).chatrooms.maxKickRooms).toBe(30);
  await expect.poll(() => page.evaluate(() => window.__fixtureStore.getState().roomLimits)).toEqual({ kick: 30, twitch: 20 });
  const limits = settings.locator(".settingsItem").filter({ has: settings.locator("#settings-kick-room-limit, #settings-twitch-room-limit") });
  await limits.last().scrollIntoViewIfNeeded();
  await settings.screenshot({ path: path.join(profile, "..", "room-limits.png") });
  await close(settings);
  const meter = page.locator(".chatPerformance");
  const activeRates = /In [1-9]\d*(?:\.\d+)? msg\/s.*Mounted [1-9]\d*(?:\.\d+)?\/s.*p95 \d+ ms/;
  await expect(meter).toBeVisible();
  await burst("economy", 32);
  await expect(meter).toHaveText(activeRates);
  // Either platform's burst can finish last, and the other one's rows may then be out of view.
  await expect.poll(() => page.evaluate(() => [42, "twitch:43"].map(id => window.__fixtureStore.getState().messages[id]?.at(-1)?.id))).toEqual(["economy-kick-31", "economy-twitch-31"]);
  const newest = () => page.evaluate(() => [42, "twitch:43"].map(id => window.__fixtureStore.getState().messages[id].at(-1))
    .sort((a, b) => b.arrival - a.arrival)[0].id);
  await expect(scroller.locator(`[data-message-id="${await newest()}"]`)).toBeVisible();
  const reopened = await performancePanel();
  await expect(refresh(reopened)).toHaveAttribute("aria-valuetext", "20 FPS");
  await choose(reopened, "End", "display", "Uncapped");
  await choose(reopened, "ArrowLeft", 360);
  await close(reopened);

  // Independent check: count each live ID once on its first insertion into the real virtualized DOM.
  await page.evaluate(() => {
    const arrivals = new Map();
    const delays = [];
    const start = performance.now();
    const off = window.__fixtureStore.subscribe(({ messages }) => {
      for (const id of [42, "twitch:43"]) {
        const row = messages[id]?.at(-1);
        if (row?.id.startsWith("live-") && !arrivals.has(row.id)) arrivals.set(row.id, performance.now());
      }
    });
    const seen = new Set();
    const observer = new MutationObserver(() => {
      for (const { dataset: { messageId } } of document.querySelectorAll(".chatBody [data-message-id]")) {
        if (arrivals.has(messageId) && !seen.has(messageId)) {
          seen.add(messageId);
          delays.push(performance.now() - arrivals.get(messageId));
        }
      }
    });
    observer.observe(document.querySelector(".chatBody"), { childList: true, subtree: true });
    window.stopSample = () => {
      off();
      observer.disconnect();
      delays.sort((a, b) => a - b);
      return { elapsed: Math.round(performance.now() - start), received: arrivals.size, mounted: seen.size,
        p95ms: Math.round(delays[Math.floor(delays.length * 0.95)]), paused: !!document.querySelector(".scrollToBottomBtn") };
    };
  });
  await burst("live", 160);
  await expect.poll(() => page.evaluate(() => [42, "twitch:43"].map(id => window.__fixtureStore.getState().messages[id]?.at(-1)?.id))).toEqual(["live-kick-159", "live-twitch-159"]);
  const retained = await page.evaluate(() => [42, "twitch:43"].map(id => window.__fixtureStore.getState().messages[id].length));
  expect(retained).toEqual([80, 80]);
  const atTail = () => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(atTail).toBeLessThan(2);
  const latest = await newest();
  await expect.poll(() => page.evaluate(id => {
    const row = document.querySelector(`[data-message-id="${id}"]`);
    const composer = document.querySelector(".chatBoxContainer");
    return row && row.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top + 1;
  }, latest)).toBe(true);
  const sample = await page.evaluate(() => window.stopSample());
  console.log("Paired replay", sample);
  expect(sample).toMatchObject({ received: 320, paused: false });
  await expect(meter).toHaveText(activeRates);
  await page.screenshot({ path: path.join(profile, "..", "meter.png") });
  // History is full here, so every batch replaces rows instead of adding them. Rows of different heights must not leave
  // the newest one below the fold.
  for (let i = 0; i < 6; i++) {
    await burst(`tall${i}`, 20, { tall: true });
    await expect.poll(() => page.evaluate(id => window.__fixtureStore.getState().messages[42].at(-1).id === id, `tall${i}-kick-19`)).toBe(true);
    await expect.poll(atTail).toBeLessThan(2);
  }
  // The key press marks the jump as the reader's; without input, a list that is still settling moves back to its end.
  const scrollBack = () => scroller.evaluate(el => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    el.scrollTop = 100;
  });
  await scrollBack();
  const resume = page.getByRole("button", { name: "Scroll to bottom" });
  await expect(resume).toBeVisible();
  await burst("later", 4);
  await expect(meter).toHaveText("Chat performance paused");
  await expect(resume).toBeVisible();
  await resume.click();
  await page.mouse.move(2, 2);
  await expect.poll(atTail).toBeLessThan(2);
  await expect(scroller.locator('[data-message-id^="later-"][data-message-id$="-3"]')).toHaveCount(2);
  // After resume the earlier burst must not drown out a single quiet chat line.
  await page.evaluate(() => window.__fixtureStore.getState().handleKickMessage(42, {
    event: "ChatMessageEvent",
    data: JSON.stringify({ id: "quiet", type: "message", content: "quiet", created_at: new Date().toISOString(),
      sender: { id: 55, username: "listener", identity: { badges: [] } } }),
  }));
  await expect(meter).toHaveText(/In 0\.\d+ msg\/s.*Mounted 0\.\d+\/s/);
  await page.screenshot({ path: path.join(profile, "..", "quiet.png") });

  const quietRow = scroller.locator('[data-message-id="quiet"]');
  const replyAction = quietRow.getByRole("button", { name: "Reply to listener" });
  await replyAction.hover();
  await expect(meter).toHaveText("Chat performance paused");
  const rowY = async () => (await quietRow.boundingBox())?.y;
  const beforeHover = await rowY();
  await burst("hover", 6);
  await expect.poll(atTail).toBeGreaterThan(100);
  expect(await rowY()).toBeCloseTo(beforeHover, 0);
  await expect(resume).toHaveCount(0);
  await replyAction.click();
  await expect(page.locator(".replyInputBoxHead")).toContainText("Replying to @listener");
  await page.locator(".replyInputBoxHead .replyInputCloseButton").click();
  await expect(page.locator(".replyInputBoxHead")).toHaveCount(0);
  await page.mouse.move(2, 2);
  await expect.poll(atTail).toBeLessThan(2);

  const text = scroller.getByText("hover-kick-5", { exact: true });
  const box = await text.boundingBox();
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  try {
    await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 4 });
    await burst("drag", 6);
    await expect.poll(atTail).toBeGreaterThan(100);
  } finally {
    await page.mouse.up();
  }
  await page.mouse.move(2, 2);
  const selected = () => page.evaluate(() => getSelection().toString());
  await expect.poll(selected).toBe("hover-kick-5");
  await burst("selected", 6);
  await expect.poll(atTail).toBeGreaterThan(200);
  expect(await selected()).toBe("hover-kick-5");
  await text.click();
  await page.mouse.move(2, 2);
  await expect.poll(selected).toBe("");
  await expect.poll(atTail).toBeLessThan(2);

  // Moving away from an older row must not override a manual scrollback.
  await scrollBack();
  await expect(resume).toBeVisible();
  await scroller.hover({ position: { x: 120, y: 180 } });
  await page.mouse.move(2, 2);
  await expect(resume).toBeVisible();
  await expect.poll(atTail).toBeGreaterThan(250);
  await resume.click();
  await page.mouse.move(2, 2);
  await expect.poll(atTail).toBeLessThan(2);
  expect(await electronApp.evaluate(() => globalThis.followStops)).toEqual([]);
});

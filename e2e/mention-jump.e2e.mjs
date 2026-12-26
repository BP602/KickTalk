import { mkdirSync } from "node:fs";
import path from "node:path";
import { exposeChatStore, REPO } from "../scripts/lib/isolated-gui-smoke.mjs";
import { expect, test } from "./support/fixtures.mjs";

// Mentions -> "Jump to message" on synthetic, offline history. Kick rows enter through the real store handler and
// Twitch rows through the faked twitch:event push. Mentions are seeded against those retained rows. Every jump is a
// real click on the real Mentions list.
const SHOTS = path.join(REPO, ".scratch", "chat-actions");
mkdirSync(SHOTS, { recursive: true });

const KICK = 42; // combined with Twitch 43
const COMBINED_TWITCH = "twitch:43";
const SOLO_KICK = 44;
const SOLO_TWITCH = "twitch:47";
const COMBINED_ROWS = 120; // per platform, under the 160 row history limit
const SOLO_ROWS = 90;
const CHUNK = 20;

const CENTER_TOLERANCE = 48; // px from the centre of the free band between header and composer
const MIN_ROWS_AROUND = 20; // rows above and below a row before it must be centred; fewer cannot be
const HOLD_TOLERANCE = 4; // px a held row may drift while chat keeps arriving
const VISIBLE_LIMIT_MS = 5000;
const HIGHLIGHT_MS = [1200, 3500]; // the highlight lasts about two seconds
const MIN_SUCCESS_RATE = 0.95;
const MAX_MEDIAN_MS = 2000;
const ROUNDS = 2;

const sender = { id: 55, username: "listener", identity: { badges: [] } };
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PANE = { [KICK]: String(KICK), [COMBINED_TWITCH]: String(KICK) };
const mention = (name, room, platform, id, text = `Line ${id}`) => ({
  name,
  room,
  platform,
  id,
  text,
  pane: PANE[room] ?? String(room),
});
const ENTRIES = [
  ...[25, 45, 85].map((n) => mention(`combined Kick ${n}`, KICK, "kick", `ck-${n}`)),
  ...[25, 45, 85].map((n) => mention(`combined Twitch ${n}`, COMBINED_TWITCH, "twitch", `ct-${n}`)),
  mention("combined Kick id collision", KICK, "kick", "dup", "Line dup kick"),
  mention("combined Twitch id collision", COMBINED_TWITCH, "twitch", "dup", "Line dup twitch"),
  ...[20, 45, 65, 1].map((n) => mention(`Kick only ${n}`, SOLO_KICK, "kick", `sk-${n}`)),
  ...[20, 45, 65, 1].map((n) => mention(`Twitch only ${n}`, SOLO_TWITCH, "twitch", `st-${n}`)),
];
const named = (name) => ENTRIES.find((candidate) => candidate.name === name);
// Mentions whose row has left the retained history.
const EXPIRED = [
  mention("expired combined Kick", KICK, "kick", "exp-ck"),
  mention("expired Twitch only", SOLO_TWITCH, "twitch", "exp-st"),
];

const rowsFor = (prefix, count, dup) =>
  Array.from({ length: count }, (_, index) =>
    dup && index === dup.at
      ? { id: "dup", text: dup.text }
      : { id: `${prefix}-${index}`, text: `Line ${prefix}-${index}` },
  );

const rowIds = (page, room) =>
  page.evaluate((id) => window.__fixtureStore.getState().messages[id]?.map((row) => row.id) ?? [], room);

const push = async (page, electronApp, room, rows) => {
  if (typeof room === "number") {
    await page.evaluate(
      ({ room, rows, sender }) => {
        for (const { id, text } of rows) {
          void window.__fixtureStore.getState().handleKickMessage(room, {
            event: "ChatMessageEvent",
            data: JSON.stringify({ id, type: "message", content: text, created_at: new Date().toISOString(), sender }),
          });
        }
      },
      { room, rows, sender },
    );
  } else {
    await electronApp.evaluate(
      ({ BrowserWindow }, { broadcasterId, rows }) => {
        const target = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes("index.html"));
        for (const { id, text } of rows) {
          target.webContents.send("twitch:event", {
            kind: "notification",
            broadcasterId,
            type: "channel.chat.message",
            timestamp: new Date().toISOString(),
            event: {
              broadcaster_user_id: broadcasterId,
              broadcaster_user_login: "twitch_pal",
              broadcaster_user_name: "TwitchPal",
              chatter_user_id: "88",
              chatter_user_login: "reader",
              chatter_user_name: "reader",
              message_id: id,
              message: { text, fragments: [{ type: "text", text, cheermote: null, emote: null, mention: null }] },
              color: "#ff7f50",
              badges: [],
              message_type: "text",
              cheer: null,
              reply: null,
              channel_points_custom_reward_id: null,
              source_broadcaster_user_id: null,
              source_message_id: null,
              source_badges: null,
            },
          });
        }
      },
      { broadcasterId: room.slice("twitch:".length), rows },
    );
  }
  const last = rows.at(-1).id;
  await expect.poll(async () => (await rowIds(page, room)).includes(last)).toBe(true);
};

// Mentions point at rows the store retains: Kick through its own addMention, Twitch in the shape appendTwitchMessage
// stores. Expired mentions then lose their row, as when history rolls over. Returns, per entry, how many rows sit
// above and below it in the pane's real arrival order (both platforms in a combined room).
const seedMentions = (page, entries, expired) =>
  page.evaluate(
    ({ entries, expired }) => {
      const store = window.__fixtureStore;
      for (const spec of [...entries, ...expired]) {
        const state = store.getState();
        const row = state.messages[spec.room].find((candidate) => candidate.id === spec.id);
        if (!row) throw new Error(`fixture row missing: ${spec.room} ${spec.id}`);
        if (spec.platform === "kick") {
          state.addMention(spec.room, row, "mention");
        } else {
          const room = state.chatrooms.find((candidate) => candidate.id === spec.room);
          const entry = {
            platform: "twitch",
            id: `${spec.room}:${row.id}`,
            chatroomId: spec.room,
            chatroomInfo: { slug: room.slug, displayName: room.displayName, streamerUsername: room.username },
            type: "mention",
            timestamp: row.created_at,
            message: row,
            isRead: false,
          };
          store.setState((current) => ({
            mentions: { ...current.mentions, [spec.room]: [...(current.mentions[spec.room] || []), entry] },
          }));
        }
      }
      const { messages, pairs } = store.getState();
      const around = entries.map((spec) => {
        const pair = pairs.find(
          (candidate) => candidate.combined && [candidate.kickId, candidate.twitchId].includes(spec.room),
        );
        const rooms = pair ? [pair.kickId, pair.twitchId] : [spec.room];
        const timeline = rooms
          .flatMap((room) => messages[room].map((row) => ({ room, row })))
          .sort((a, b) => a.row.arrival - b.row.arrival);
        const index = timeline.findIndex((item) => item.room === spec.room && item.row.id === spec.id);
        return { above: index, below: timeline.length - index - 1 };
      });
      const gone = new Set(expired.map((spec) => `${spec.room}/${spec.id}`));
      store.setState((current) => ({
        messages: Object.fromEntries(
          Object.entries(current.messages).map(([room, rows]) => [
            room,
            rows.filter((row) => !gone.has(`${room}/${row.id}`)),
          ]),
        ),
      }));
      return around;
    },
    { entries, expired },
  );

// Page-side probe, installed once. `measure` finds a row by identity (platform included) and reports where it is in
// the main pane. `arm` is armed before a click: it records the click time on the page's clock, then follows frames
// until the highlighted row is fully inside the list (visible) and, when asked, centred in the free band between
// header and composer and not covered (centred), and notes when the highlight is gone.
const installProbe = (page) =>
  page.evaluate(
    ({ tolerance }) => {
      const platformOf = (element) =>
        element.closest("[data-source]")?.dataset.source ?? (element.dataset.platform === "twitch" ? "twitch" : "kick");
      const shown = (element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const measure = (id, platform) => {
        const root = document.querySelector("#chatPane-main");
        const highlights = document.querySelectorAll(".mentionJumpTarget").length;
        const element = [...(root?.querySelectorAll("[data-message-id]") ?? [])].find(
          (candidate) => candidate.dataset.messageId === id && platformOf(candidate) === platform,
        );
        if (!element) return { found: false, highlights };
        const scroller = element.closest(".chatMessageScroller");
        const pane = element.closest(".chatBody")?.parentElement ?? root;
        const header = [...pane.querySelectorAll(".chatStreamerInfo")].find(shown)?.getBoundingClientRect();
        const composer = [...pane.querySelectorAll(".chatBoxContainer")].find(shown)?.getBoundingClientRect();
        const list = scroller.getBoundingClientRect();
        const listBottom = list.top + scroller.clientHeight;
        const top = Math.max(list.top, header?.bottom ?? list.top);
        const bottom = Math.min(listBottom, composer?.top ?? Infinity);
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {
          found: true,
          highlights,
          highlighted: element.closest(".mentionJumpTarget") !== null,
          chatroomId: element.closest(".chatContainer")?.dataset.chatroomId,
          text: element.textContent,
          offset: Math.round(rect.top + rect.height / 2 - (top + bottom) / 2),
          inList: rect.height > 0 && rect.top >= list.top - 1 && rect.bottom <= listBottom + 1,
          inBand: rect.top >= top - 1 && rect.bottom <= bottom + 1,
          topmost: Boolean(hit && element.contains(hit)),
          covering: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className).slice(0, 80)}` : null,
        };
      };
      const arm = ({ id, platform, centered, limit }) => {
        const state = {
          clickedAt: null,
          visibleAt: null,
          settledAt: null,
          clearedAt: null,
          mismatch: null,
          final: null,
        };
        window.__mjDone = new Promise((resolve) => {
          const finish = () => {
            state.final = measure(id, platform);
            resolve(state);
          };
          const onClick = () => {
            document.removeEventListener("click", onClick, true);
            state.clickedAt = performance.now();
            const watchCleared = () => {
              if (document.querySelector(".mentionJumpTarget")) requestAnimationFrame(watchCleared);
              else state.clearedAt = performance.now();
            };
            const tick = () => {
              const now = performance.now();
              const targets = document.querySelectorAll(".mentionJumpTarget");
              if (state.visibleAt != null && !targets.length) return finish(); // expired before it was centred
              if (targets.length) {
                const found = {
                  count: targets.length,
                  id: targets[0].querySelector("[data-message-id]")?.dataset.messageId,
                  platform:
                    targets[0].querySelector("[data-source]")?.dataset.source ??
                    (targets[0].querySelector('[data-platform="twitch"]') ? "twitch" : "kick"),
                };
                if (found.count > 1 || found.id !== id || found.platform !== platform) {
                  state.mismatch = found;
                  return finish();
                }
                const row = measure(id, platform);
                if (state.visibleAt == null && row.inList) {
                  state.visibleAt = now;
                  watchCleared();
                }
                if (
                  state.visibleAt != null &&
                  (centered ? Math.abs(row.offset) <= tolerance && row.inBand && row.topmost : row.inBand)
                ) {
                  state.settledAt = now;
                  return finish();
                }
              }
              if (now - state.clickedAt > limit) return finish();
              requestAnimationFrame(tick);
            };
            tick();
          };
          document.addEventListener("click", onClick, true);
        });
        window.__mjState = state;
      };
      window.__mj = { measure, arm };
    },
    { tolerance: CENTER_TOLERANCE },
  );

const measureRow = (page, spec) => page.evaluate(({ id, platform }) => window.__mj.measure(id, platform), spec);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2
    ? sorted[sorted.length >> 1]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
};

test("Jump to message from Mentions centers the retained row, keeps context and falls back to the channel", async ({
  app,
}) => {
  test.setTimeout(150_000);
  const { page, electronApp } = app;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await expect(page.locator(".chatPageContainer")).toBeVisible();
  await exposeChatStore(page, path.join(REPO, "out"));
  await electronApp.evaluate(({ ipcMain, BrowserWindow }) => {
    for (const method of ["resolve", "setRooms", "badges"]) {
      ipcMain.removeHandler(`twitch:${method}`);
      ipcMain.handle(`twitch:${method}`, () => ({}));
    }
    BrowserWindow.getAllWindows()[0].webContents.send("twitch:statusChanged", {
      configured: true,
      account: { id: "77", login: "viewer" },
    });
  });
  await page.evaluate(
    ({ KICK, SOLO_KICK }) => {
      const store = window.__fixtureStore;
      store.setState({ registerKickRoom: async () => {}, chatHistorySettings: { chatHistoryLength: 160 } });
      const kick = (id, slug) => ({ id, user_id: id, slug, chatroom: { id }, user: { id, username: slug } });
      store.getState().addRooms({ kick: kick(KICK, "paired-kick"), twitch: { id: "43", login: "paired_tw" } });
      store.getState().addRooms({ kick: kick(SOLO_KICK, "solo-kick") });
      store.getState().addRooms({ twitch: { id: "47", login: "solo_tw" } });
    },
    { KICK, SOLO_KICK },
  );
  await expect(page.locator(".chatroomStreamer")).toHaveCount(3);
  await installProbe(page);

  await test.step("synthetic history and mentions are seeded", async () => {
    const kickRows = rowsFor("ck", COMBINED_ROWS, { at: 60, text: "Line dup kick" });
    const twitchRows = rowsFor("ct", COMBINED_ROWS, { at: 61, text: "Line dup twitch" });
    // Alternate chunks so the combined timeline really interleaves; the arrival order is read back below.
    for (let start = 0; start < COMBINED_ROWS; start += CHUNK) {
      await push(page, electronApp, KICK, kickRows.slice(start, start + CHUNK));
      await push(page, electronApp, COMBINED_TWITCH, twitchRows.slice(start, start + CHUNK));
    }
    await push(page, electronApp, KICK, [{ id: "exp-ck", text: "Line exp-ck" }]);
    await push(page, electronApp, SOLO_KICK, rowsFor("sk", SOLO_ROWS));
    await push(page, electronApp, SOLO_TWITCH, [...rowsFor("st", SOLO_ROWS), { id: "exp-st", text: "Line exp-st" }]);
    const around = await seedMentions(page, ENTRIES, EXPIRED);
    // Centring is required only where the arrival order leaves enough rows on both sides to centre on.
    ENTRIES.forEach((spec, index) => {
      spec.center = around[index].above >= MIN_ROWS_AROUND && around[index].below >= MIN_ROWS_AROUND;
    });
    expect(ENTRIES.filter((spec) => !spec.center).map((spec) => spec.name)).toEqual(["Kick only 1", "Twitch only 1"]);
    expect(await page.evaluate(() => Object.values(window.__fixtureStore.getState().mentions).flat().length)).toBe(
      ENTRIES.length + EXPIRED.length,
    );
  });

  const mentionsDialog = page.locator(".mentionsDialog");
  const openMentions = async () => {
    if (!(await mentionsDialog.isVisible())) await page.getByRole("button", { name: "Mentions", exact: true }).click();
    await expect(mentionsDialog).toBeVisible();
  };
  // The Mentions list renders only the rows near the viewport, so walk it from the top. `visit` sees the rendered
  // rows at each position; returning true stops there.
  const walkMentions = async (visit) => {
    const scroller = mentionsDialog.locator(".mentionsList");
    await scroller.evaluate((el) => el.scrollTo(0, 0));
    for (;;) {
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      if (await visit()) return true;
      const moved = await scroller.evaluate((el) => {
        const from = el.scrollTop;
        el.scrollTop += el.clientHeight / 2;
        return el.scrollTop > from;
      });
      if (!moved) return false;
    }
  };
  const mentionRow = (spec) =>
    page.locator(".mentionItem").filter({ hasText: new RegExp(`\\b${escapeRe(spec.text)}\\b`) });
  const jumpButton = (spec) => mentionRow(spec).getByRole("button", { name: "Jump to message", exact: true });

  // One real click on Jump to message. Returns what a user would see: whether the right row came into view, how
  // fast, and whether it ended up centred, uncovered and alone in carrying the highlight.
  let failureShot = false;
  const jump = async (spec) => {
    await openMentions();
    expect(await walkMentions(async () => (await mentionRow(spec).count()) === 1), spec.name).toBe(true);
    await page.evaluate((arm) => window.__mj.arm(arm), {
      id: spec.id,
      platform: spec.platform,
      centered: spec.center,
      limit: VISIBLE_LIMIT_MS,
    });
    await jumpButton(spec).click();
    await page.mouse.move(2, 2); // a hovered row's action bar must not count as an overlay
    const state = await page.evaluate(() => window.__mjDone);
    const { final } = state;
    const problems = [];
    if (state.mismatch) problems.push(`wrong highlight ${JSON.stringify(state.mismatch)}`);
    else if (state.visibleAt == null) problems.push(`not visible within ${VISIBLE_LIMIT_MS} ms`);
    else if (!final.found) problems.push("row left the list");
    else {
      if (final.chatroomId !== spec.pane) problems.push(`pane ${final.chatroomId}, expected ${spec.pane}`);
      if (!final.text.includes(spec.text)) problems.push(`row text ${JSON.stringify(final.text)}`);
      if (!final.highlighted || final.highlights !== 1) {
        problems.push(`highlight on ${final.highlights} rows, target highlighted=${final.highlighted}`);
      }
      // Rows near the top of the history cannot be centred (the list clamps), but must still settle clear of the header and composer.
      if (state.settledAt == null) {
        problems.push(
          `${spec.center ? "not centred and uncovered" : "not inside the free band"}: ${JSON.stringify(final)}`,
        );
      }
    }
    if (problems.length && !failureShot) {
      failureShot = true;
      await page.screenshot({ path: path.join(SHOTS, "mention-jump-failure.png") });
    }
    const ms = state.visibleAt == null ? null : state.visibleAt - state.clickedAt;
    return { spec, state, ms, problems };
  };

  const paneRoot = page.locator("#chatPane-main");
  const holdButton = paneRoot.getByRole("button", { name: "Scroll to bottom" });

  await test.step("Jump to message sits beside Go to channel on every mention", async () => {
    await openMentions();
    for (const spec of [...ENTRIES, ...EXPIRED]) {
      expect(await walkMentions(async () => (await mentionRow(spec).count()) === 1), spec.name).toBe(true);
      await expect(jumpButton(spec)).toHaveCount(1);
      await expect(mentionRow(spec).getByRole("button", { name: "Go to channel", exact: true })).toHaveCount(1);
    }
  });

  await test.step("a combined Kick mention centers its row, holds it while chat arrives, clears and resumes", async () => {
    const spec = named("combined Kick 45");
    expect(spec.center).toBe(true);
    const result = await jump(spec);
    expect(result.problems).toEqual([]);
    expect(result.ms).toBeLessThan(MAX_MEDIAN_MS);
    await expect(holdButton).toBeVisible(); // the pane moved, so the reading position is held
    await expect(page.locator(".mentionJumpTarget")).toHaveCount(1);
    await page.screenshot({ path: path.join(SHOTS, "mention-jump.png") });

    const before = await measureRow(page, spec);
    await push(
      page,
      electronApp,
      KICK,
      Array.from({ length: 6 }, (_, i) => ({ id: `live-k${i}`, text: `Live Kick ${i}` })),
    );
    await push(
      page,
      electronApp,
      COMBINED_TWITCH,
      Array.from({ length: 6 }, (_, i) => ({ id: `live-t${i}`, text: `Live Twitch ${i}` })),
    );
    const after = await measureRow(page, spec);
    expect(after.found).toBe(true);
    expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(HOLD_TOLERANCE);
    expect(Math.abs(after.offset)).toBeLessThanOrEqual(CENTER_TOLERANCE);
    await expect(holdButton).toBeVisible();

    await expect.poll(() => page.evaluate(() => window.__mjState.clearedAt), { timeout: 5000 }).not.toBeNull();
    const lasted = await page.evaluate(() => window.__mjState.clearedAt - window.__mjState.visibleAt);
    expect(lasted).toBeGreaterThanOrEqual(HIGHLIGHT_MS[0]);
    expect(lasted).toBeLessThanOrEqual(HIGHLIGHT_MS[1]);
    await expect(page.locator(".mentionJumpTarget")).toHaveCount(0);
    expect((await measureRow(page, spec)).found).toBe(true);

    await holdButton.click();
    await expect(paneRoot.locator('[data-message-id="live-t5"]')).toBeVisible();
    await expect(holdButton).toHaveCount(0);
    await push(page, electronApp, KICK, [{ id: "after-resume", text: "Line after resume" }]);
    await expect(paneRoot.locator('[data-message-id="after-resume"]')).toBeVisible();
  });

  await test.step("each platform and layout lands on its own row, including shared ids in a combined tab", async () => {
    const names = [
      "combined Twitch 45",
      "combined Kick id collision",
      "combined Twitch id collision",
      "Kick only 45",
      "Twitch only 45",
      "Kick only 1",
      "Twitch only 1",
    ];
    for (const name of names) expect((await jump(named(name))).problems, name).toEqual([]);
  });

  await test.step("a mention whose row is gone opens the channel without a highlight or an error", async () => {
    for (const spec of EXPIRED) {
      await openMentions();
      await expect(page.locator(".mentionJumpTarget")).toHaveCount(0);
      await page.evaluate(() => {
        window.__sawHighlight = false;
        window.__highlightWatch?.disconnect();
        window.__highlightWatch = new MutationObserver(() => {
          if (document.querySelector(".mentionJumpTarget")) window.__sawHighlight = true;
        });
        window.__highlightWatch.observe(document.body, { subtree: true, childList: true, attributes: true });
      });
      expect(await walkMentions(async () => (await mentionRow(spec).count()) === 1), spec.name).toBe(true);
      await jumpButton(spec).click();
      await expect(paneRoot.locator(".chatMessageScroller")).toBeVisible();
      // The outer pane container has no id attribute; the message list's does.
      await expect(paneRoot.locator(".chatContainer[data-chatroom-id]")).toHaveAttribute("data-chatroom-id", spec.pane);
      await expect(mentionsDialog).toHaveCount(0);
      await expect(holdButton).toHaveCount(0);
      expect((await measureRow(page, spec)).found).toBe(false);
      const sawHighlight = await page.evaluate(() => {
        window.__highlightWatch.disconnect();
        return window.__sawHighlight || Boolean(document.querySelector(".mentionJumpTarget"));
      });
      expect(sawHighlight).toBe(false);
    }
  });

  await test.step("jumps are reliable and fast across repeated trials", async () => {
    const results = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const spec of ENTRIES) results.push(await jump(spec));
    }
    const passed = results.filter((result) => result.problems.length === 0 && result.ms != null);
    const times = passed.map((result) => result.ms);
    const rate = passed.length / results.length;
    const middle = median(times);
    const summary =
      `[mention-jump] ${passed.length}/${results.length} jumps succeeded (${(rate * 100).toFixed(1)}%), ` +
      `median click-to-visible ${middle.toFixed(0)} ms, max ${Math.max(...times).toFixed(0)} ms`;
    console.log(summary);
    test.info().annotations.push({ type: "mention-jump", description: summary });
    for (const result of results) {
      if (result.problems.length)
        console.log(`[mention-jump] failed: ${result.spec.name}: ${result.problems.join("; ")}`);
    }
    expect(results.length).toBeGreaterThanOrEqual(20);
    expect(rate).toBeGreaterThanOrEqual(MIN_SUCCESS_RATE);
    expect(middle).toBeLessThan(MAX_MEDIAN_MS);
  });

  expect(errors).toEqual([]);
});

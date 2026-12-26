import { mkdirSync } from "node:fs";
import path from "node:path";
import { exposeChatStore, REPO, startMediaServer } from "../scripts/lib/isolated-gui-smoke.mjs";
import { expect, readStore, test, windowMatching, windowVisible } from "./support/fixtures.mjs";

// Mixed Kick + Twitch workflow on synthetic data. The Kick room's realtime registration is stubbed, Playwright
// fulfills the Add Chatroom fixture requests, and the main process fakes the public twitch:<method> IPC channels
// and their twitch:statusChanged and twitch:event pushes. The entry's request guard keeps the app offline.
const SHOTS = path.join(REPO, ".scratch", "twitch");
mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

const KICK_ID = 9501;
const TWITCH_BROADCASTER = "4401";
const TWITCH_ID = `twitch:${TWITCH_BROADCASTER}`;
const SOLO_BROADCASTER = "4402";
const SOLO_ID = `twitch:${SOLO_BROADCASTER}`;
const ACCOUNT = { id: "777", login: "signed_viewer" };
const KICK_ACCOUNT = { id: 9999, username: "kick_viewer" };
const fixtureAvatar = (color) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="${color}"/><circle cx="24" cy="21" r="13" fill="#ddd"/></svg>`,
)}`;
const KICK_AVATAR = fixtureAvatar("#276951");
const TWITCH_AVATAR = fixtureAvatar("#5726ae");

const CHANNELS = [
  {
    id: TWITCH_BROADCASTER,
    login: "twitch_pal",
    displayName: "TwitchPal",
    avatar: TWITCH_AVATAR,
    title: "Synthetic Twitch stream",
    viewers: 12,
    // Offline like the Kick channel, so the composer starts on the pair's remembered platform.
    live: false,
  },
  {
    id: SOLO_BROADCASTER,
    login: "solo_tw",
    displayName: "SoloTw",
    avatar: null,
    title: "Solo Twitch stream",
    viewers: 3,
    live: true,
  },
];

const KICK_CHANNEL = {
  id: KICK_ID,
  user_id: KICK_ID,
  slug: "kick-pal",
  chatroom: { id: KICK_ID },
  user: { id: KICK_ID, username: "kick-pal", profile_pic: KICK_AVATAR },
  livestream: null,
  subscriber_badges: [],
};

const kickMessage = (id, content) => ({
  id: `kick-${id}`,
  chatroom_id: KICK_ID,
  type: "message",
  content,
  sender: { id: 9601, username: "kick_viewer_a", slug: "kick_viewer_a", identity: { color: "#4a8", badges: [] } },
  metadata: {},
  created_at: new Date(0).toISOString(),
  is_old: false,
});

const twitchReplyTo = (parent) => ({
  parent_message_id: parent.message_id,
  parent_message_body: parent.message.text,
  parent_user_id: parent.chatter_user_id,
  parent_user_name: parent.chatter_user_name,
  parent_user_login: parent.chatter_user_login,
  thread_message_id: parent.reply?.thread_message_id ?? parent.message_id,
  thread_user_id: parent.reply?.thread_user_id ?? parent.chatter_user_id,
});

const twitchChat = ({ id, text, login = "tw_viewer_a", userId = "5101", reply = null }) => ({
  broadcaster_user_id: TWITCH_BROADCASTER,
  broadcaster_user_login: "twitch_pal",
  broadcaster_user_name: "TwitchPal",
  chatter_user_id: userId,
  chatter_user_login: login,
  chatter_user_name: login,
  message_id: id,
  message: { text, fragments: [{ type: "text", text, cheermote: null, emote: null, mention: null }] },
  color: "#ff7f50",
  badges: [],
  message_type: "text",
  cheer: null,
  reply,
  channel_points_custom_reward_id: null,
  source_broadcaster_user_id: null,
  source_message_id: null,
  source_badges: null,
});

// Replaces the twitch:<method> handlers in the main process. Everything lives in globalThis.__ktTwitchFake so later
// evaluate calls can drive and inspect it. The recorded calls hold method names and send arguments only.
const installTwitchFake = (electronApp, channels) =>
  electronApp.evaluate(
    ({ ipcMain, BrowserWindow }, seed) => {
      const fake = {
        status: { configured: true, account: null, pending: false, sessionOnly: false },
        account: seed.account,
        channels: seed.channels,
        calls: [],
        sends: [],
        rooms: [],
        emoteReads: [],
        messages: new Map(),
        echo: 0,
      };
      globalThis.__ktTwitchFake = fake;
      const broadcast = (channel, payload) => {
        if (channel === "twitch:event" && payload.type === "channel.chat.message") {
          fake.messages.set(`${payload.broadcasterId}/${payload.event.message_id}`, payload.event);
        }
        for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(channel, payload);
      };
      fake.broadcast = broadcast;
      const emitState = (broadcasterId, state, extra = {}) =>
        broadcast("twitch:event", { kind: "state", broadcasterId, state, ...extra });
      const connectAll = () => {
        if (!fake.status.account) return;
        for (const id of fake.rooms) {
          emitState(id, "connecting");
          setTimeout(() => fake.status.account && emitState(id, "connected"), 20);
        }
      };
      let notifyAuth;
      const contentsFor = (file) => BrowserWindow.getAllWindows().find((win) =>
        !win.isDestroyed() && win.webContents.getURL().endsWith(`/${file}`),
      )?.webContents;
      // Use the real local-mute IPC with the same synthetic sign-in as the provider-facing fixture.
      // Other handlers still use the deterministic events and send echoes below.
      const { registerTwitchIpc, TWITCH_CHANNELS } = process.mainModule.require(seed.ipcSource);
      const localMuteMethods = new Set([TWITCH_CHANNELS.muted, TWITCH_CHANNELS.mutedPublish, TWITCH_CHANNELS.unmute]);
      registerTwitchIpc({
        ipcMain: {
          handle(channel, handler) {
            if (!localMuteMethods.has(channel)) return;
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, handler);
          },
        },
        getMainContents: () => contentsFor("index.html"),
        getSettingsContents: () => contentsFor("settings.html"),
        authorize(event, scope) {
          const isOwnFrame = event.sender?.mainFrame === event.senderFrame;
          if (!isOwnFrame || (event.sender !== contentsFor("index.html") &&
            (scope !== "main+settings" || event.sender !== contentsFor("settings.html")))) {
            throw new Error("Untrusted Twitch fixture window");
          }
        },
        services: {
          createAuth: ({ onChange }) => {
            notifyAuth = onChange;
            return { status: () => fake.status };
          },
        },
      });
      const setStatus = (status) => {
        fake.status = { configured: true, pending: false, sessionOnly: false, ...status };
        notifyAuth(fake.status);
      };
      const handle = (method, fn) => {
        ipcMain.removeHandler(`twitch:${method}`);
        ipcMain.handle(`twitch:${method}`, (_event, ...args) => {
          fake.calls.push(method);
          return fn(...args);
        });
      };
      handle("status", () => fake.status);
      handle("login", () => {
        setStatus({ account: fake.account });
        connectAll();
        return fake.status;
      });
      handle("cancel", () => fake.status);
      handle("logout", () => {
        setStatus({ account: null });
        for (const id of fake.rooms) emitState(id, "disconnected");
        return fake.status;
      });
      handle("resolve", (query) => {
        const found = fake.channels.find((channel) =>
          query?.id != null
            ? channel.id === String(query.id)
            : channel.login === String(query?.login ?? "").toLowerCase(),
        );
        return found ?? null;
      });
      handle("badges", () => ({}));
      handle("history", (query) => query.after && fake.gapHistory
        ? fake.gapHistory.promise
        : { ok: false, reason: "disabled" });
      handle("emotes", ({ broadcasterId }) => {
        fake.emoteReads.push(broadcasterId);
        return [];
      });
      handle("chatSettings", () => ({
        emote_mode: false,
        follower_mode: false,
        follower_mode_duration_minutes: null,
        slow_mode: false,
        slow_mode_wait_time_seconds: null,
        subscriber_mode: false,
        unique_chat_mode: false,
      }));
      handle("setRooms", (rooms) => {
        fake.rooms = [...rooms];
        connectAll();
      });
      handle("retry", () => undefined);
      handle("send", (payload) => {
        if (!fake.status.account) return { ok: false, reason: "Sign in to Twitch first." };
        fake.sends.push({
          broadcasterId: payload.broadcasterId,
          accountId: payload.accountId,
          text: payload.text,
          replyId: payload.replyId,
        });
        fake.echo += 1;
        const messageId = `sent-${fake.echo}`;
        const parent = fake.messages.get(`${payload.broadcasterId}/${payload.replyId}`);
        const reply = parent ? {
          parent_message_id: parent.message_id,
          parent_message_body: parent.message.text,
          parent_user_id: parent.chatter_user_id,
          parent_user_name: parent.chatter_user_name,
          parent_user_login: parent.chatter_user_login,
          thread_message_id: parent.reply?.thread_message_id ?? parent.message_id,
          thread_user_id: parent.reply?.thread_user_id ?? parent.chatter_user_id,
        } : null;
        // Twitch echoes an accepted message back through EventSub.
        setTimeout(
          () =>
            broadcast("twitch:event", {
              kind: "notification",
              broadcasterId: payload.broadcasterId,
              type: "channel.chat.message",
              timestamp: new Date().toISOString(),
              event: {
                broadcaster_user_id: payload.broadcasterId,
                broadcaster_user_login: "twitch_pal",
                broadcaster_user_name: "TwitchPal",
                chatter_user_id: fake.account.id,
                chatter_user_login: fake.account.login,
                chatter_user_name: fake.account.login,
                message_id: messageId,
                message: {
                  text: payload.text,
                  fragments: [{ type: "text", text: payload.text, cheermote: null, emote: null, mention: null }],
                },
                color: "#9146ff",
                badges: [],
                message_type: "text",
                cheer: null,
                reply,
                channel_points_custom_reward_id: null,
              },
            }),
          60,
        );
        return { ok: true, messageId };
      });
    },
    { account: ACCOUNT, channels, ipcSource: path.join(REPO, "src/main/services/twitch/ipc.js") },
  );

async function withEmoteRefreshAssets(electronApp, revision, run, { preServeSolo = false } = {}) {
  const stvSet = (id, name) => ({ id, name, emotes: [] });
  const fixtures = new Map([
    [`https://kick.com/emotes/${KICK_CHANNEL.slug}`, [{ name: `Kick ${revision}`, emotes: [] }]],
    ["https://7tv.io/v3/emote-sets/global", stvSet("global", "7TV Global")],
    [`https://7tv.io/v3/users/kick/${KICK_ID}`, { emote_set: stvSet("kick", `Kick 7TV ${revision}`) }],
    [`https://7tv.io/v3/users/twitch/${TWITCH_BROADCASTER}`, { emote_set: stvSet("paired", `Paired 7TV ${revision}`) }],
    [`https://7tv.io/v3/users/twitch/${SOLO_BROADCASTER}`, { emote_set: stvSet("solo", `Solo 7TV ${revision}`) }],
  ]);
  const urls = [...fixtures.keys()];
  const paths = new Map(urls.map((url) => [new URL(url).pathname, url]));
  const requests = [];
  const pending = Promise.withResolvers();
  const server = await startMediaServer(0, async (request, response) => {
    const url = paths.get(request.url);
    requests.push(url);
    // The solo room's hydrate retry (5s, 15s, ...) must not race the held
    // /v3/users/ requests: serve it from the start when preServeSolo is set.
    if (url?.includes("/v3/users/") && !(preServeSolo && url === `https://7tv.io/v3/users/twitch/${SOLO_BROADCASTER}`))
      await pending.promise;
    response.writeHead(url ? 200 : 404, { "content-type": "application/json", "access-control-allow-origin": "*" })
      .end(JSON.stringify(fixtures.get(url) ?? {}));
  });
  const updateRedirects = (port) => electronApp.evaluate((_, { urls, port }) => {
    for (const url of urls) {
      if (port) globalThis.__ktE2eLoopbackRedirects.set(url, `http://127.0.0.1:${port}${new URL(url).pathname}`);
      else globalThis.__ktE2eLoopbackRedirects.delete(url);
    }
  }, { urls, port });
  try {
    await updateRedirects(server.address().port);
    await run(requests, pending.resolve);
  } finally {
    pending.resolve();
    await updateRedirects(null);
    await new Promise((resolve) => server.close(resolve));
  }
}

const fakeState = (electronApp) =>
  electronApp.evaluate(() => {
    const { calls, sends, rooms, status } = globalThis.__ktTwitchFake;
    return { calls: [...calls], sends: structuredClone(sends), rooms: [...rooms], account: status.account };
  });

const pushTwitchEvent = (electronApp, payload) =>
  electronApp.evaluate((_, event) => globalThis.__ktTwitchFake.broadcast("twitch:event", event), payload);

const pushTwitch = (electronApp, event) =>
  pushTwitchEvent(electronApp, {
    kind: "notification",
    broadcasterId: event.broadcaster_user_id,
    type: "channel.chat.message",
    timestamp: new Date().toISOString(),
    event,
  });

// The renderer's own handle on the store: the built module is already loaded by the app, so this is the same store.
const openStore = async (page) => {
  await expect(page.locator(".chatPageContainer")).toBeVisible();
  await exposeChatStore(page, path.join(REPO, "out"));
};

const reload = async (page) => {
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  await openStore(page);
};

const pushKick = (page, id, content) =>
  page.evaluate(
    ({ roomId, message }) => {
      window.__fixtureStore.getState().addMessage(roomId, message);
      return true;
    },
    { roomId: KICK_ID, message: kickMessage(id, content) },
  );

const rowIds = (scope) =>
  scope.locator(".chatBody [data-message-id]").evaluateAll((rows) => rows.map((row) => row.dataset.messageId));
const tabs = (page) => page.locator(".chatroomStreamer");
const expectTabLogos = async (page, tab, platforms) => {
  const logos = tab.locator(".tabPlatformLogos");
  const image = tab.locator(".profileImage");
  await expect(image).toHaveCount(1);
  await page.mouse.move(0, 0);
  await expect(logos).toBeHidden();
  const width = (await tab.boundingBox()).width;
  await tab.hover();
  await expect(logos).toBeVisible();
  const overlay = await logos.boundingBox();
  const avatar = await image.boundingBox();
  expect(overlay.x).toBeGreaterThanOrEqual(avatar.x - LAYOUT_SLACK);
  expect(overlay.x + overlay.width).toBeLessThanOrEqual(avatar.x + avatar.width + LAYOUT_SLACK);
  expect(overlay.y).toBeGreaterThanOrEqual(avatar.y + avatar.height / 3);
  expect(Math.abs(overlay.y + overlay.height - (avatar.y + avatar.height))).toBeLessThanOrEqual(LAYOUT_SLACK);
  expect(await logos.locator(".platformLogo").evaluateAll((nodes) =>
    nodes.map((node) => node.className.split(" ").find((name) => name.startsWith("platformLogo-"))),
  )).toEqual(platforms.map((platform) => `platformLogo-${platform}`));
  expect((await tab.boundingBox()).width).toBe(width);
  await page.mouse.move(0, 0);
  await expect(logos).toBeHidden();
};
const pairs = (page) => page.evaluate(() => window.__fixtureStore.getState().pairs);
const saved = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("chatroomPairs")));
// The composer's platform toggle; only the visible editor's toggle is in the accessibility tree.
const composerToggle = (scope) => scope.getByRole("button", { name: /^(Sending to|Replying on) / });
const PLATFORM = { kick: "Kick", twitch: "Twitch" };
const sendingTo = (platform) => new RegExp(`^Sending to ${PLATFORM[platform]}\\.`);
const sendTo = async (scope, platform) => {
  const toggle = composerToggle(scope);
  if (!sendingTo(platform).test(await toggle.getAttribute("aria-label"))) await toggle.click();
  await expect(toggle).toHaveAccessibleName(sendingTo(platform));
};
const platformStatus = (scope, platform) => scope.locator(`.platformStatus[data-platform="${platform}"]`);
const connection = (page, id) =>
  page.evaluate((roomId) => window.__fixtureStore.getState().twitchStates[roomId]?.state, id);
// The store's rows for one room, oldest first: what its pane is expected to lay out.
const roomRowIds = (page, roomId) =>
  page.evaluate((id) => window.__fixtureStore.getState().messages[id]?.map((row) => row.id) ?? [], roomId);

// A row can be in the DOM and match every locator while it sits under the header or composer that float over the
// message list, or while Virtuoso is still placing it after a tab or pane remounts. These helpers read where rows and
// inputs really are, and only accept a layout that is the same on two consecutive polls. Nothing here scrolls: a row
// that is only reachable after a scroll jump fails.
const LAYOUT_SLACK = 1; // sub-pixel rounding only
const MIN_TEXT_WIDTH = 100;
const px = (value) => `${Math.round(value * 10) / 10}px`;

// Wraps a measurement into a poll body that also says whether it matches the previous poll's measurement.
const settling = (measure) => {
  let previous;
  return async () => {
    const value = await measure();
    const key = JSON.stringify(value);
    const settled = key === previous;
    previous = key;
    return { settled, value };
  };
};

const measureRows = (pane, ids) =>
  pane.evaluate((root, wanted) => {
    const rectOf = (element) => {
      const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
      return { top, bottom, left, right, width, height };
    };
    // Every pane, paired or not, has one native-style header.
    const header = root.querySelector(".chatStreamerInfo");
    const composer = root.querySelector(".chatBoxContainer");
    const scroller = root.querySelector(".chatMessageScroller");
    const elements = new Map();
    for (const element of root.querySelectorAll(".chatBody [data-message-id]")) {
      if (!elements.has(element.dataset.messageId)) elements.set(element.dataset.messageId, element);
    }
    return {
      header: header && rectOf(header),
      composer: composer && rectOf(composer),
      scroller: scroller && {
        ...rectOf(scroller),
        viewportRight: scroller.getBoundingClientRect().left + scroller.clientWidth,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
      },
      rows: wanted.map((id) => {
        const element = elements.get(id);
        if (!element) return { id, found: false };
        const rect = rectOf(element);
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {
          id,
          found: true,
          ...rect,
          visible: element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          topmost: Boolean(hit && element.contains(hit)),
        };
      }),
    };
  }, ids);

// What is wrong with a measured pane, as readable lines; empty when the expected rows are laid out and clear.
// The rows are expected oldest first. When all of them fit between the overlays every one must be clear, the first
// included. Rows too long for that band legitimately push the oldest ones up under the header, so only the newest
// must be clear then.
const rowProblems = ({ header, composer, scroller, rows }) => {
  const absent = [!header && "header", !composer && "composer", !scroller && "message list"].filter(Boolean);
  if (absent.length) return [`the pane has no ${absent.join(", ")}`];
  const unplaced = rows.filter((row) => !row.found).map((row) => row.id);
  if (unplaced.length) return [`not laid out: ${unplaced.join(", ")}`];

  const problems = [];
  const free = composer.top - header.bottom;
  if (free < 1) {
    problems.push(
      `the composer (top ${px(composer.top)}) leaves no list under the header (bottom ${px(header.bottom)})`,
    );
  }
  rows.forEach((row, index) => {
    const older = rows[index - 1];
    if (older && row.top < older.top - LAYOUT_SLACK) {
      problems.push(`${row.id} (top ${px(row.top)}) is laid out above ${older.id} (top ${px(older.top)})`);
    }
  });
  const fits = rows.at(-1).bottom - rows[0].top <= free + LAYOUT_SLACK;
  for (const row of fits ? rows : rows.slice(-1)) {
    if (row.width < 1 || row.height < 1) problems.push(`${row.id} has no size (${px(row.width)} x ${px(row.height)})`);
    if (row.top < header.bottom - LAYOUT_SLACK) {
      problems.push(`${row.id} starts at ${px(row.top)}, under the header that ends at ${px(header.bottom)}`);
    }
    if (row.bottom > composer.top + LAYOUT_SLACK) {
      problems.push(`${row.id} ends at ${px(row.bottom)}, under the composer that starts at ${px(composer.top)}`);
    }
    if (row.left < scroller.left - LAYOUT_SLACK || row.right > scroller.viewportRight + LAYOUT_SLACK) {
      problems.push(
        `${row.id} spans ${px(row.left)} to ${px(row.right)}, outside the list's ${px(scroller.left)} to ${px(scroller.viewportRight)}`,
      );
    }
    if (!row.visible) problems.push(`${row.id} is not visible`);
    else if (!row.topmost) problems.push(`${row.id} is covered by another element at its centre`);
  }
  return problems;
};

const expectRowsClear = (pane, ids, label) => {
  const sample = settling(() => measureRows(pane, ids));
  return expect
    .poll(
      async () => {
        const { settled, value } = await sample();
        return { settled, problems: rowProblems(value) };
      },
      { message: `${label}: ${ids.join(", ")} settle clear of the header and composer` },
    )
    .toEqual({ settled: true, problems: [] });
};

const expectUsableWidth = (locator, label, min = MIN_TEXT_WIDTH) => {
  const sample = settling(async () => (await locator.boundingBox())?.width ?? 0);
  return expect
    .poll(
      async () => {
        const { settled, value } = await sample();
        if (!settled) return `${px(value)} and still changing`;
        return value > min ? "usable" : `${px(value)}, no wider than ${min}px`;
      },
      { message: `${label} is wider than ${min}px` },
    )
    .toBe("usable");
};

test("a paired Kick and Twitch channel mixes, shows both connections, targets, separates, combines, survives a reload and isolates Twitch logout", async ({
  app,
}) => {
  const { electronApp, page, profile } = app;
  const mainPane = page.locator("#chatPane-main");
  // shell.openExternal is replaced in main, so opened channel pages are recorded and never reach a browser.
  await electronApp.evaluate(({ shell }) => {
    globalThis.__ktOpenedUrls = [];
    shell.openExternal = async (url) => {
      globalThis.__ktOpenedUrls.push(url);
    };
  });
  const openedUrls = () => electronApp.evaluate(() => globalThis.__ktOpenedUrls);
  const splitPane = page.locator("#chatPane-slot-1");
  const pairedTwitchTab = tabs(page).filter({ hasText: "TwitchPal" });

  await test.step("Twitch fake is in place before the renderer starts using it", async () => {
    await installTwitchFake(electronApp, CHANNELS);
    await reload(page);
    await expect.poll(async () => (await fakeState(electronApp)).calls).toContain("status");
    await expect
      .poll(() => page.evaluate(() => window.__fixtureStore.getState().twitchStatus))
      .toMatchObject({
        configured: true,
        account: null,
      });
    expect((await fakeState(electronApp)).calls).not.toContain("login");
  });

  await test.step("a Kick room and a Twitch room are added as one combined pair", async () => {
    const added = await page.evaluate(
      ({ kick, twitch, kickAccount }) => {
        const store = window.__fixtureStore;
        // Keeps the synthetic Kick room off the Kick realtime/REST transports; adding and pairing is the real code.
        store.setState({ registerKickRoom: async () => {}, currentUser: kickAccount });
        return store.getState().addRooms({ kick, twitch, combined: true });
      },
      { kick: KICK_CHANNEL, twitch: CHANNELS[0], kickAccount: KICK_ACCOUNT },
    );
    expect(added).toEqual({ id: KICK_ID });
    await tabs(page).filter({ hasText: "kick-pal" }).click();
    await expect(tabs(page)).toHaveCount(1);
    expect(await pairs(page)).toEqual([{ kickId: KICK_ID, twitchId: TWITCH_ID, combined: true, target: "kick" }]);
    // The live room list reaches the main process even before sign-in.
    await expect.poll(async () => (await fakeState(electronApp)).rooms).toEqual([TWITCH_BROADCASTER]);
    await expect(platformStatus(mainPane, "twitch")).toHaveAttribute("data-connection-state", "signed-out");
    await expect(platformStatus(mainPane, "kick")).toBeVisible();
    const combinedTab = tabs(page).filter({ hasText: "kick-pal" });
    const combinedAvatar = combinedTab.locator(".profileImage");
    const setKickAvatar = (src) => page.evaluate(({ id, src }) => {
      window.__fixtureStore.setState((state) => ({
        chatrooms: state.chatrooms.map((room) => room.id !== id ? room : {
          ...room,
          streamerData: { ...room.streamerData, user: { ...room.streamerData.user, profile_pic: src } },
        }),
      }));
    }, { id: KICK_ID, src });
    await expect(combinedAvatar).toHaveAttribute("src", KICK_AVATAR);
    for (const src of [null, "data:image/svg+xml,invalid"]) {
      await setKickAvatar(src);
      await expect(combinedAvatar).toHaveAttribute("src", TWITCH_AVATAR);
      await setKickAvatar(KICK_AVATAR);
      await expect(combinedAvatar).toHaveAttribute("src", KICK_AVATAR);
    }
    await expectTabLogos(page, combinedTab, ["kick", "twitch"]);
    await combinedTab.hover();
    await shot(page, "01-combined-signed-out");
    const setCompactTabs = (compactChatroomsList) => page.evaluate(async (compact) => {
      const general = await window.app.store.get("general");
      await window.app.store.set("general", { ...general, compactChatroomsList: compact });
    }, compactChatroomsList);
    await setCompactTabs(true);
    await expect(page.locator(".navbarContainer")).toHaveClass(/compactChatroomList/);
    await expectTabLogos(page, combinedTab, ["kick", "twitch"]);
    await combinedTab.hover();
    await shot(page, "01b-compact-tab-avatar-hover");
    await setCompactTabs(false);
    await expect(page.locator(".navbarContainer")).not.toHaveClass(/compactChatroomList/);
  });

  await test.step("opting in through the public login channel connects the room", async () => {
    const textarea = page.getByLabel("Twitch message");
    await page.evaluate(() => window.app.twitch.login());
    await expect
      .poll(() => page.evaluate(() => window.__fixtureStore.getState().twitchStatus.account?.login))
      .toBe(ACCOUNT.login);
    await expect.poll(() => connection(page, TWITCH_ID)).toBe("connected");
    await expect(platformStatus(mainPane, "twitch")).toHaveAttribute("data-connection-state", "connected");
    await expect(platformStatus(mainPane, "twitch")).toHaveAccessibleName(/^Twitch chat: Connected/);
    await sendTo(page, "twitch");
    await expect(textarea).toBeEnabled();
    await expect(textarea).toHaveAttribute("placeholder", "Message #twitch_pal on Twitch");
    await sendTo(page, "kick");
  });

  await test.step("header platform logos and browser actions open the channel on each platform", async () => {
    await platformStatus(mainPane, "kick").click();
    await platformStatus(mainPane, "twitch").click();
    await expect.poll(openedUrls).toEqual(["https://kick.com/kick-pal", "https://www.twitch.tv/twitch_pal"]);
    await expect(platformStatus(mainPane, "kick")).toHaveAccessibleName(/Click to open the channel on Kick$/);
    const menu = page.getByRole("menu");
    const streamActions = async (kickLive, twitchLive) => {
      await page.evaluate(({ kickId, twitchId, kickLive, twitchLive }) => {
        window.__fixtureStore.setState((state) => ({
          chatrooms: state.chatrooms.map((room) =>
            room.id === kickId ? { ...room, isStreamerLive: kickLive } : room.id === twitchId ? { ...room, live: twitchLive } : room,
          ),
        }));
      }, { kickId: KICK_ID, twitchId: TWITCH_ID, kickLive, twitchLive });
      await mainPane.locator(".chatStreamerLiveStatus").click({ button: "right" });
      await expect(menu).toBeVisible();
      return menu.getByRole("menuitem", { name: /(in Browser|in Streamlink)$/ });
    };
    // Stream actions follow each platform's live state; the logos above open the channel regardless.
    await expect(await streamActions(true, false)).toHaveText(["Open Kick Stream in Browser", "Open Kick Player in Browser"]);
    await page.keyboard.press("Escape");
    await expect(await streamActions(false, false)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(await streamActions(false, true)).toHaveText(["Open Twitch Stream in Browser"]);
    // With Kick offline the header carries the live Twitch stream's title.
    await expect(mainPane.locator(".chatStreamerLiveStatus")).toContainText("Synthetic Twitch stream");
    await menu.getByRole("menuitem", { name: "Open Twitch Stream in Browser" }).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(openedUrls).toEqual([
      "https://kick.com/kick-pal",
      "https://www.twitch.tv/twitch_pal",
      "https://www.twitch.tv/twitch_pal",
    ]);
    await electronApp.evaluate(() => globalThis.__ktOpenedUrls.splice(0));

    // With Streamlink enabled, each live platform also offers it. The launch is recorded, never spawned.
    await electronApp.evaluate(({ ipcMain }) => {
      const launches = (globalThis.__ktStreamlinkLaunches = []);
      ipcMain.removeHandler("streamlink:checkAvailable");
      ipcMain.handle("streamlink:checkAvailable", () => ({ available: true, path: "/synthetic/streamlink" }));
      ipcMain.removeHandler("streamlink:launch");
      ipcMain.handle("streamlink:launch", (_event, payload) => {
        launches.push(payload);
        return { success: true };
      });
    });
    const streamlinkSettings = await page.evaluate(() => window.app.store.get("streamlink"));
    await page.evaluate((saved) => window.app.store.set("streamlink", { ...saved, enabled: true }), streamlinkSettings);
    await expect(await streamActions(true, true)).toHaveText([
      "Open Kick Stream in Browser",
      "Open Kick Player in Browser",
      "Open Twitch Stream in Browser",
      "Open Kick Stream in Streamlink",
      "Open Twitch Stream in Streamlink",
    ]);
    await menu.getByRole("menuitem", { name: "Open Twitch Stream in Streamlink" }).click();
    await expect.poll(() => electronApp.evaluate(() => globalThis.__ktStreamlinkLaunches)).toEqual([
      { username: "twitch_pal", platform: "twitch" },
    ]);
    await page.evaluate((saved) => window.app.store.set("streamlink", saved), streamlinkSettings ?? { enabled: false });
  });

  await test.step("the composer sends where only one platform is live, otherwise to the remembered platform", async () => {
    const toggle = composerToggle(mainPane);
    const setLive = (kickLive, twitchLive) =>
      page.evaluate(({ kickId, twitchId, kickLive, twitchLive }) => {
        window.__fixtureStore.setState((state) => ({
          chatrooms: state.chatrooms.map((room) =>
            room.id === kickId ? { ...room, isStreamerLive: kickLive } : room.id === twitchId ? { ...room, live: twitchLive } : room,
          ),
        }));
      }, { kickId: KICK_ID, twitchId: TWITCH_ID, kickLive, twitchLive });

    await setLive(false, true);
    await expect(toggle).toHaveAccessibleName(sendingTo("twitch"));
    await setLive(true, false);
    await expect(toggle).toHaveAccessibleName(sendingTo("kick"));
    // Live on both: the remembered platform, which a switch now sets.
    await setLive(true, true);
    await expect(toggle).toHaveAccessibleName(sendingTo("kick"));
    await sendTo(mainPane, "twitch");
    await setLive(true, false);
    await expect(toggle).toHaveAccessibleName(sendingTo("kick"));
    // A switch under a one-platform default holds until the live state changes.
    await sendTo(mainPane, "twitch");
    await setLive(true, true);
    await expect(toggle).toHaveAccessibleName(sendingTo("twitch"));
    await setLive(false, false);
    await expect(toggle).toHaveAccessibleName(sendingTo("twitch"));
    await sendTo(mainPane, "kick");
  });

  await test.step("Add Chatroom shows the 7TV lookup and offers one or two tabs", async () => {
    // Start from the synthetic Twitch identity. Node-context Kick lookups stay behind the closed-port proxy.
    const twitch = CHANNELS[1];
    const linksUrl = `https://7tv.io/v3/users/twitch/${twitch.id}`;
    const gate = Promise.withResolvers();
    let checking = false;
    const server = await startMediaServer(0, async (_request, response) => {
      checking = true;
      await gate.promise;
      response.writeHead(404, { "access-control-allow-origin": "*" }).end();
    });
    try {
      await electronApp.evaluate((_electron, { linksUrl, port }) => {
        globalThis.__ktE2eLoopbackRedirects.set(linksUrl, `http://127.0.0.1:${port}/connections`);
      }, { linksUrl, port: server.address().port });
      const originalPairs = await pairs(page);
      await page.locator(".titleBarAddChatroomBtn").click();
      const dialog = page.getByRole("dialog", { name: "Add Chatroom", exact: true });
      const kickName = dialog.getByRole("textbox", { name: "Kick channel", exact: true });
      const twitchName = dialog.getByRole("textbox", { name: "Twitch channel", exact: true });
      const status = dialog.getByRole("status");
      await expect(status).toHaveCount(1);
      await expect(status).toHaveAttribute("data-state", "idle");
      await expect(status).toContainText("Enter either channel to check for a link");

      await twitchName.fill(twitch.login);
      await expect.poll(() => checking, { timeout: 3000, message: "the 7TV fixture request is held open" }).toBe(true);
      await expect(status).toHaveAttribute("data-state", "checking");
      await expect(status).toContainText("Looking for a linked Kick channel…");
      await expect(status.locator(".navbarMatchDot")).toHaveCSS("animation-name", "navbarMatchPulse");
      await expect(kickName).toHaveValue("");
      await shot(page, "01c-add-chatroom-checking");

      gate.resolve();
      await expect(status).toHaveAttribute("data-state", "available");
      await expect(status).toContainText("Online · No verified Kick match");
      await expect(status.locator(".navbarMatchDot")).toHaveCSS("animation-name", "none");
      await expect(kickName).toHaveValue("");

      await kickName.fill("kick-link-fixture");
      const combined = dialog.getByRole("radio", { name: "Combined", exact: true });
      const separate = dialog.getByRole("radio", { name: "Separate", exact: true });
      const combinedLabel = dialog.getByText("Combined", { exact: true });
      await expect(combined).toBeChecked();
      await expect(separate).not.toBeChecked();
      await expect(dialog.getByText("One tab", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Two tabs", { exact: true })).toBeVisible();
      await shot(page, "01d-add-chatroom-layout");

      await dialog.getByText("Separate", { exact: true }).click();
      await expect(separate).toBeChecked();
      await expect(combined).not.toBeChecked();
      await combinedLabel.click();
      await expect(combined).toBeChecked();

      // The form keeps its draft across closes; the later Twitch-only add must start with an empty Kick field.
      await kickName.fill("");
      await twitchName.fill("");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(tabs(page)).toHaveCount(1);
      expect(await pairs(page)).toEqual(originalPairs);
    } finally {
      gate.resolve();
      await new Promise((resolve) => server.close(resolve));
      await electronApp.evaluate((_electron, url) => globalThis.__ktE2eLoopbackRedirects.delete(url), linksUrl);
    }
  });

  await test.step("platform logos show brand color only on the active control", async () => {
    const header = platformStatus(mainPane, "twitch");
    const composer = composerToggle(mainPane);
    const headerLogo = header.locator(".platformLogo");
    const composerLogo = composer.locator(".platformLogo");
    const kick = "rgb(83, 252, 24)";
    const twitch = "rgb(145, 70, 255)";

    await page.mouse.move(0, 0);
    await expect(composerLogo).not.toHaveCSS("color", kick);
    await expect(headerLogo).not.toHaveCSS("color", twitch);
    await header.hover();
    await expect(headerLogo).toHaveCSS("color", twitch);
    await expect(composerLogo).not.toHaveCSS("color", kick);
    await composer.hover();
    await expect(composerLogo).toHaveCSS("color", kick);
    await expect(headerLogo).not.toHaveCSS("color", twitch);
    await page.mouse.move(0, 0);
  });

  const firstKick = "kick line one";
  const firstTwitch = "twitch line one";
  const secondKick = "kick line two";
  const secondTwitch = "twitch line two";

  await test.step("rows from both platforms interleave in arrival order", async () => {
    await pushKick(page, 1, firstKick);
    await expect(page.locator('[data-message-id="kick-1"]')).toContainText(firstKick);
    await pushTwitch(electronApp, twitchChat({ id: "tw-1", text: firstTwitch }));
    await expect(page.locator('[data-message-id="tw-1"]')).toContainText(firstTwitch);
    await expect(page.locator('[data-message-id="tw-1"]')).toContainText("tw_viewer_a");
    await pushKick(page, 2, secondKick);
    await expect(page.locator('[data-message-id="kick-2"]')).toContainText(secondKick);
    await pushTwitch(electronApp, twitchChat({ id: "tw-2", text: secondTwitch, login: "tw_viewer_b", userId: "5102" }));
    await expect(page.locator('[data-message-id="tw-2"]')).toContainText(secondTwitch);
    await expect.poll(() => rowIds(page)).toEqual(["kick-1", "tw-1", "kick-2", "tw-2"]);
    // All four fit between the paired header and the composer, the first one included.
    await expectRowsClear(mainPane, ["kick-1", "tw-1", "kick-2", "tw-2"], "combined mix");
    await shot(page, "02-combined-mixed");
  });

  await test.step("a Twitch reply shows its parent", async () => {
    await pushTwitch(
      electronApp,
      twitchChat({
        id: "tw-3",
        text: "a reply to line one",
        login: "tw_viewer_b",
        userId: "5102",
        reply: {
          parent_message_id: "tw-1",
          parent_message_body: firstTwitch,
          parent_user_id: "5101",
          parent_user_name: "tw_viewer_a",
          parent_user_login: "tw_viewer_a",
          thread_message_id: "tw-1",
          thread_user_id: "5101",
          thread_user_name: "tw_viewer_a",
          thread_user_login: "tw_viewer_a",
        },
      }),
    );
    const reply = page.locator('[data-message-id="tw-3"]');
    await expect(reply).toContainText("a reply to line one");
    await expect(reply).toContainText(firstTwitch);
  });

  await test.step("the combined pane has no filters and marks each row's platform", async () => {
    await expect(mainPane.getByRole("button", { name: "All", exact: true })).toHaveCount(0);
    await expect(mainPane.getByRole("button", { name: "Separate", exact: true })).toHaveCount(0);
    await expect.poll(() => rowIds(page)).toEqual(["kick-1", "tw-1", "kick-2", "tw-2", "tw-3"]);
    await expect(mainPane.locator('[data-source="kick"]', { has: page.locator('[data-message-id="kick-1"]') })).toHaveCount(1);
    await expect(mainPane.locator('[data-source="twitch"]', { has: page.locator('[data-message-id="tw-1"]') })).toHaveCount(1);
    await shot(page, "03-combined-reply");
  });

  await test.step("the destination decides where a message goes, and a Twitch reply carries its parent", async () => {
    await expect(composerToggle(page)).toHaveAccessibleName(sendingTo("kick"));
    await expect(page.locator(".chatInputPlaceholder:visible")).toHaveText("Message #kick-pal on Kick");
    await sendTo(page, "twitch");
    expect((await pairs(page))[0].target).toBe("twitch");
    const textarea = page.getByLabel("Twitch message");
    await expect(textarea).toBeVisible();
    await expect(textarea).toBeFocused();
    await textarea.fill("hello from the paired composer");
    await textarea.press("Enter");
    await expect
      .poll(async () => (await fakeState(electronApp)).sends)
      .toEqual([{ broadcasterId: TWITCH_BROADCASTER, accountId: ACCOUNT.id, text: "hello from the paired composer" }]);
    // Accepted once, shown once: the optimistic row and Twitch's echo are one row.
    await expect(
      page.locator(".chatBody [data-message-id]", { hasText: "hello from the paired composer" }),
    ).toHaveCount(1);
    await expect(textarea).toHaveValue("");

    // Replying from the row addresses the parent message.
    const parent = page.locator('[data-message-id="tw-2"]');
    await parent.hover();
    await parent.getByRole("button", { name: /reply/i }).first().click();
    await expect(page.locator(".replyInputBoxHead:visible")).toContainText("Replying to @tw_viewer_b");
    // The reply locks the destination: neither the toggle nor the shortcut can move it to Kick.
    await expect(composerToggle(page)).toHaveAccessibleName("Replying on Twitch");
    await expect(composerToggle(page)).toBeDisabled();
    await expect(mainPane.locator(".replyInputContainer:visible")).toHaveCSS("opacity", "1");
    await shot(page, "03b-twitch-reply-locked");
    await textarea.press("Control+Shift+S");
    expect((await pairs(page))[0].target).toBe("twitch");
    await expect(textarea).toBeVisible();
    await textarea.fill("answering tw_viewer_b");
    await textarea.press("Enter");
    await expect
      .poll(async () => (await fakeState(electronApp)).sends.at(-1))
      .toEqual({
        broadcasterId: TWITCH_BROADCASTER,
        accountId: ACCOUNT.id,
        text: "answering tw_viewer_b",
        replyId: "tw-2",
      });
    await expect(page.locator(".replyInputBoxHead:visible")).toHaveCount(0);
    await expect(composerToggle(page)).toHaveAccessibleName(sendingTo("twitch"));

    // Back to Kick with the shortcut: nothing more went to Twitch.
    await textarea.press("Control+Shift+S");
    await expect(composerToggle(page)).toHaveAccessibleName(sendingTo("kick"));
    await expect(page.locator(".chatInput[contenteditable]:visible")).toBeFocused();
    expect((await fakeState(electronApp)).sends).toHaveLength(2);
    expect((await pairs(page))[0].target).toBe("kick");
  });

  await test.step("the combined tab can prefer the Twitch profile icon or switch back", async () => {
    const combinedTab = tabs(page).filter({ hasText: "kick-pal" });
    const avatar = combinedTab.locator(".profileImage");
    const chooseIcon = async (platform, capture) => {
      await combinedTab.click({ button: "right" });
      const item = page.getByRole("menuitem", { name: `Use ${platform} Profile Icon`, exact: true });
      await expect(item).toBeVisible();
      if (capture) await shot(page, capture);
      await item.click();
    };
    await chooseIcon("Twitch", "03c-tab-profile-icon-menu");
    await expect(avatar).toHaveAttribute("src", TWITCH_AVATAR);
    const setTwitchAvatar = (src) => page.evaluate(({ id, src }) => {
      window.__fixtureStore.setState((state) => ({
        chatrooms: state.chatrooms.map((room) => room.id === id ? { ...room, avatar: src } : room),
      }));
    }, { id: TWITCH_ID, src });
    await setTwitchAvatar("data:image/svg+xml,invalid");
    await expect(avatar).toHaveAttribute("src", KICK_AVATAR);
    await setTwitchAvatar(TWITCH_AVATAR);
    await expect(avatar).toHaveAttribute("src", TWITCH_AVATAR);
    await chooseIcon("Kick");
    await expect(avatar).toHaveAttribute("src", KICK_AVATAR);
    await chooseIcon("Twitch");
    await expect(avatar).toHaveAttribute("src", TWITCH_AVATAR);
  });

  await test.step("Separate shows both rooms as their own tabs and keeps each room’s rows", async () => {
    await sendTo(page, "twitch");
    await tabs(page).filter({ hasText: "kick-pal" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Separate Kick and Twitch", exact: true }).click();
    await expect(tabs(page)).toHaveCount(2);
    expect(await pairs(page)).toEqual([{ kickId: KICK_ID, twitchId: TWITCH_ID, combined: false, target: "twitch", avatarPlatform: "twitch" }]);
    await expect(tabs(page).filter({ hasText: "kick-pal" }).locator(".profileImage")).toHaveAttribute("src", KICK_AVATAR);
    await expectTabLogos(page, tabs(page).filter({ hasText: "kick-pal" }), ["kick"]);
    await expectTabLogos(page, pairedTwitchTab, ["twitch"]);
    await pairedTwitchTab.click();
    await expect.poll(() => rowIds(page)).toEqual(expect.arrayContaining(["tw-1", "tw-2", "tw-3"]));
    expect(await rowIds(page)).not.toContain("kick-1");
    await expect(page.getByLabel("Twitch message")).toBeVisible();
    await expect(composerToggle(page)).toHaveCount(0);
    // The tab was just remounted: wait for its list to place every row of the room, the sent ones included.
    const twitchRows = await roomRowIds(page, TWITCH_ID);
    expect(twitchRows.slice(0, 3)).toEqual(["tw-1", "tw-2", "tw-3"]);
    await expectRowsClear(mainPane, twitchRows, "separate Twitch tab");
    await expectUsableWidth(mainPane.getByLabel("Twitch message"), "the separate Twitch tab's message box");
    await shot(page, "04-separate-twitch-tab");
    await tabs(page).filter({ hasText: "kick-pal" }).click();
    await expect.poll(() => rowIds(page)).toEqual(["kick-1", "kick-2"]);
    // The native Kick header is the overlay here.
    await expectRowsClear(mainPane, ["kick-1", "kick-2"], "separate Kick tab");
    await shot(page, "05-separate-kick-tab");
  });

  await test.step("the separate layout and the send target come back after a reload", async () => {
    expect(await saved(page)).toEqual([
      { kickKey: `kick:${KICK_ID}`, twitchKey: TWITCH_ID, combined: false, target: "twitch", avatarPlatform: "twitch" },
    ]);
    await reload(page);
    await expect(tabs(page)).toHaveCount(2);
    expect(await pairs(page)).toEqual([{ kickId: KICK_ID, twitchId: TWITCH_ID, combined: false, target: "twitch", avatarPlatform: "twitch" }]);
    // Opened again, the main process is given the room again and the account stays signed in.
    await expect.poll(async () => (await fakeState(electronApp)).rooms).toEqual([TWITCH_BROADCASTER]);
    await expect
      .poll(() => page.evaluate(() => window.__fixtureStore.getState().twitchStatus.account?.login))
      .toBe(ACCOUNT.login);
    await shot(page, "06-reloaded-separate");
  });

  await test.step("a Twitch-only channel is added from the dialog without a Kick channel", async () => {
    await page.keyboard.press("Control+t");
    const twitchName = page.locator("#navbar-twitch-name");
    await expect(twitchName).toBeVisible();
    await twitchName.fill("solo_tw");
    const submit = page.locator("form", { has: twitchName }).getByRole("button", { name: "Add Chatroom", exact: true });
    await expect(submit).toHaveAttribute("type", "submit");
    await submit.click();
    await expect(tabs(page).filter({ hasText: "SoloTw" })).toBeVisible();
    await expect(tabs(page)).toHaveCount(3);
    await expect(mainPane.getByRole("link", { name: "SoloTw", exact: true })).toHaveAttribute("href", "https://www.twitch.tv/solo_tw");
    await expect(platformStatus(mainPane, "kick")).toHaveCount(0);
    await expect(platformStatus(mainPane, "twitch")).toBeVisible();
    await platformStatus(mainPane, "twitch").click();
    await mainPane.locator(".twitchStreamerInfo .chatStreamerLiveStatus").click({ button: "right" });
    const twitchOnlyMenu = page.getByRole("menu");
    await expect(twitchOnlyMenu.getByRole("menuitem", { name: /in Browser$/ })).toHaveText(["Open Stream in Browser"]);
    await twitchOnlyMenu.getByRole("menuitem", { name: "Open Stream in Browser" }).click();
    await expect.poll(openedUrls).toEqual(["https://www.twitch.tv/solo_tw", "https://www.twitch.tv/solo_tw"]);
    await electronApp.evaluate(() => globalThis.__ktOpenedUrls.splice(0));
    await expect
      .poll(async () => (await fakeState(electronApp)).rooms.sort())
      .toEqual([TWITCH_BROADCASTER, SOLO_BROADCASTER]);
    expect(await pairs(page)).toEqual([{ kickId: KICK_ID, twitchId: TWITCH_ID, combined: false, target: "twitch", avatarPlatform: "twitch" }]);
    await shot(page, "07-twitch-only-added");
  });

  await test.step("a Twitch split becomes mixed when recombined, and reload restores the pane and target", async () => {
    await pairedTwitchTab.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open in Split Pane", exact: true }).click();
    await expect(splitPane.getByRole("link", { name: "TwitchPal", exact: true })).toBeVisible();
    await expect(composerToggle(splitPane)).toHaveCount(0);
    // Wait for the debounced main-pane selection to be saved before reloading the layout.
    await expect
      .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("splitPaneLayout"))?.mainChatroomKey))
      .toBe(SOLO_ID);

    await pushKick(page, 3, "kick before recombining");
    await expect.poll(() => connection(page, TWITCH_ID)).toBe("connected");
    await pushTwitch(electronApp, twitchChat({ id: "tw-4", text: "twitch before recombining" }));
    await expect.poll(() => rowIds(splitPane)).toEqual(["tw-4"]);

    await pairedTwitchTab.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Combine with kick-pal", exact: true }).click();
    await expect(tabs(page)).toHaveCount(2);
    await expect(composerToggle(splitPane)).toHaveAccessibleName(sendingTo("twitch"));
    await expect.poll(() => rowIds(splitPane)).toEqual(["kick-3", "tw-4"]);
    expect(await pairs(page)).toEqual([{ kickId: KICK_ID, twitchId: TWITCH_ID, combined: true, target: "twitch", avatarPlatform: "twitch" }]);
    const combinedAvatar = tabs(page).filter({ hasText: "kick-pal" }).locator(".profileImage");
    await expect(combinedAvatar).toHaveAttribute("src", TWITCH_AVATAR);

    await reload(page);
    await expect(tabs(page)).toHaveCount(2);
    await expect(combinedAvatar).toHaveCount(1);
    await expect(combinedAvatar).toHaveAttribute("src", TWITCH_AVATAR);
    await expect(mainPane.getByRole("link", { name: "SoloTw", exact: true })).toBeVisible();
    await expect(composerToggle(splitPane)).toHaveAccessibleName(sendingTo("twitch"));
    // The combined pane keeps the Kick header and shows both connections in it.
    await expect(platformStatus(splitPane, "kick")).toBeVisible();
    await expect(platformStatus(splitPane, "twitch")).toBeVisible();
    await expect.poll(() => connection(page, TWITCH_ID)).toBe("connected");
    await expect.poll(() => connection(page, SOLO_ID)).toBe("connected");
    await pushKick(page, 4, "kick after split reload");
    await expect(splitPane.locator('[data-message-id="kick-4"]')).toBeVisible();
    await pushTwitch(electronApp, twitchChat({ id: "tw-5", text: "twitch after split reload" }));
    await expect.poll(() => rowIds(splitPane)).toEqual(["kick-4", "tw-5"]);
    expect(await rowIds(mainPane)).toEqual([]);
    await expectRowsClear(splitPane, ["kick-4", "tw-5"], "split mixed pane");
    const splitInput = splitPane.getByLabel("Twitch message");
    await expectUsableWidth(splitInput, "the split pane's Twitch message box");
    const singleLineHeight = (await mainPane.getByLabel("Twitch message").boundingBox()).height;
    await expect.poll(async () => (await splitInput.boundingBox()).height).toBe(singleLineHeight);
    await splitInput.fill("first line\nsecond line");
    await expect.poll(async () => (await splitInput.boundingBox()).height).toBeGreaterThan(singleLineHeight);
    await splitInput.clear();
    await shot(page, "08-reloaded-mixed-split");
  });

  await test.step("signing out of Twitch clears its rows and connection without falling back to Kick", async () => {
    // The isolated profile has no real Kick login; reload resets the synthetic identity.
    await page.evaluate((currentUser) => window.__fixtureStore.setState({ currentUser }), KICK_ACCOUNT);
    const toggle = composerToggle(splitPane);
    const twitchForm = splitPane.locator(".twitchInput");
    const twitchInput = twitchForm.getByLabel("Twitch message");
    const kickStorage = () =>
      page.evaluate(() => ["chatrooms", "chatroomPairs", "splitPaneChatrooms"].map((key) => localStorage.getItem(key)));
    const twitchSendAttempts = async () =>
      (await fakeState(electronApp)).calls.filter((method) => method === "send").length;

    await sendTo(splitPane, "kick");
    await expect(toggle).toHaveAttribute("title", new RegExp(`as @${KICK_ACCOUNT.username}$`));
    await sendTo(splitPane, "twitch");
    await twitchInput.fill("unsent Twitch draft");
    await expect(twitchInput).toBeEnabled();
    const savedBefore = await kickStorage();
    const sendsBefore = await twitchSendAttempts();

    await page.evaluate(() => window.app.twitch.logout());
    await expect
      .poll(() =>
        page.evaluate(() => {
          const { twitchStatus, twitchStates } = window.__fixtureStore.getState();
          return { account: twitchStatus.account, rooms: Object.keys(twitchStates) };
        }),
      )
      .toEqual({ account: null, rooms: [] });
    await expect.poll(() => rowIds(splitPane)).toEqual(["kick-4"]);
    await expect(splitPane.getByRole("status").filter({ hasText: "Sign in to Twitch" })).toBeVisible();
    await expect(toggle).toHaveAccessibleName(sendingTo("twitch"));
    await expect(toggle).toHaveAttribute("title", /Not signed in$/);
    await expect(platformStatus(splitPane, "twitch")).toHaveAttribute("data-connection-state", "signed-out");
    await expect(twitchInput).toBeDisabled();
    await expect(twitchInput).toHaveValue("");
    await expect(twitchInput).toHaveAttribute("placeholder", "Sign in to Twitch in Settings to chat");
    await expect(splitPane.locator(".chatInput[contenteditable]")).toBeHidden();

    // Even an explicit submission cannot send to Twitch or spill a message into Kick.
    await twitchForm.evaluate((form) => form.requestSubmit());
    const blocked = await page.evaluate(
      (id) => window.__fixtureStore.getState().sendTwitch(id, "after logout"),
      TWITCH_ID,
    );
    expect(blocked).toEqual({ ok: false, reason: "unauthenticated" });
    expect(await twitchSendAttempts()).toBe(sendsBefore);
    expect(await rowIds(splitPane)).toEqual(["kick-4"]);
    expect(await kickStorage()).toEqual(savedBefore);

    await sendTo(splitPane, "kick");
    await expect(toggle).toHaveAttribute("title", new RegExp(`as @${KICK_ACCOUNT.username}$`));
    await expect(splitPane.locator(".chatInput[contenteditable]")).toBeVisible();
    await expectRowsClear(splitPane, ["kick-4"], "split pane after Twitch logout");
    await shot(page, "09-logged-out-kick-intact");

    // Signing back in reconnects the same rooms without a reload.
    await page.evaluate(() => window.app.twitch.login());
    await expect.poll(() => connection(page, TWITCH_ID)).toBe("connected");
    await expect.poll(() => connection(page, SOLO_ID)).toBe("connected");
    await sendTo(splitPane, "twitch");
    await expect(twitchInput).toBeEnabled();
    await expectUsableWidth(twitchInput, "the split pane's Twitch message box after signing back in");
  });

  await test.step("Twitch subs, gifts, raids, announcements and stream changes show as event rows", async () => {
    const notice = (id, type, extra = {}) =>
      pushTwitchEvent(electronApp, {
        kind: "notification",
        broadcasterId: TWITCH_BROADCASTER,
        type: "channel.chat.notification",
        timestamp: new Date().toISOString(),
        event: {
          broadcaster_user_id: TWITCH_BROADCASTER,
          message_id: id,
          chatter_user_id: "5101",
          chatter_user_login: "tw_viewer_a",
          chatter_user_name: "tw_viewer_a",
          color: "#9146ff",
          badges: [],
          message: { text: "", fragments: [] },
          notice_type: type,
          ...extra,
        },
      });
    await notice("ev-resub", "resub", {
      system_message: "tw_viewer_a subscribed at Tier 1. They've subscribed for 14 months!",
      message: { text: "still here", fragments: [{ type: "text", text: "still here" }] },
    });
    await notice("ev-gift", "community_sub_gift", {
      system_message: "tw_viewer_a is gifting 2 Tier 1 Subs to TwitchPal's community!",
      community_sub_gift: { id: "cg-e2e", total: 2, sub_tier: "1000" },
    });
    for (const [id, recipient] of [
      ["ev-g1", "tw_viewer_b"],
      ["ev-g2", ACCOUNT.login],
    ]) {
      await notice(id, "sub_gift", {
        system_message: `tw_viewer_a gifted a Tier 1 sub to ${recipient}!`,
        sub_gift: { community_gift_id: "cg-e2e", recipient_user_login: recipient, recipient_user_name: recipient },
      });
    }
    await notice("ev-raid", "raid", {
      chatter_user_id: "5199",
      chatter_user_login: "big_raider",
      chatter_user_name: "BigRaider",
      system_message: "120 raiders from BigRaider have joined!",
      raid: { user_id: "5199", user_login: "big_raider", user_name: "BigRaider", viewer_count: 120 },
    });
    await notice("ev-announce", "announcement", {
      system_message: "",
      announcement: { color: "PURPLE" },
      message: { text: "Giveaway at the top of the hour", fragments: [] },
    });
    await pushTwitchEvent(electronApp, {
      kind: "stream",
      broadcasterId: TWITCH_BROADCASTER,
      live: true,
      title: "Synthetic Twitch stream",
      viewers: 30,
    });

    const events = splitPane.locator(".twitchEventMessage");
    await expect
      .poll(() => events.evaluateAll((rows) => rows.map((row) => row.dataset.noticeType)))
      .toEqual(["resub", "community_sub_gift", "raid", "announcement", "stream_live"]);
    await expect(splitPane.locator('[data-message-id="ev-resub"]')).toContainText("still here");
    await expect(splitPane.locator('[data-message-id="ev-gift"]')).toContainText(`To tw_viewer_b, ${ACCOUNT.login}`);
    await expect(splitPane.locator('[data-message-id="ev-g1"]')).toHaveCount(0);
    await expect(splitPane.locator('[data-notice-type="raid"]')).toHaveText("120 raiders from BigRaider have joined!");
    await expect(splitPane.locator('[data-notice-type="stream_live"]')).toContainText("is now live: Synthetic Twitch stream");
    await expect
      .poll(() =>
        page.evaluate((id) => {
          const room = window.__fixtureStore.getState().chatrooms.find((entry) => entry.id === id);
          return { live: room.live, viewers: room.viewers };
        }, TWITCH_ID),
      )
      .toEqual({ live: true, viewers: 30 });
    await shot(page, "10-twitch-events");
  });

  await test.step("an opted-in Twitch room going live shows one notification, unless its combined Kick room is live", async () => {
    // Record notifications in main without showing them: the original show could reach a desktop notification daemon.
    await electronApp.evaluate(({ Notification }) => {
      globalThis.__ktShownNotifications = [];
      Notification.prototype.show = function show() {
        globalThis.__ktShownNotifications.push({ title: this.title, body: this.body });
      };
    });
    const shown = () => electronApp.evaluate(() => globalThis.__ktShownNotifications);
    const savedLive = await page.evaluate(() => window.app.store.get("liveNotifications"));
    await page.evaluate((id) => window.app.store.set("liveNotifications", { streamers: [id] }), TWITCH_ID);
    const setKickLive = (live) =>
      page.evaluate(
        ({ kickId, live }) =>
          window.__fixtureStore.setState((state) => ({
            chatrooms: state.chatrooms.map((room) => (room.id === kickId ? { ...room, isStreamerLive: live } : room)),
          })),
        { kickId: KICK_ID, live },
      );
    const goLive = async (streamId) => {
      await pushTwitchEvent(electronApp, { kind: "stream", broadcasterId: TWITCH_BROADCASTER, live: false });
      await pushTwitchEvent(electronApp, {
        kind: "stream",
        broadcasterId: TWITCH_BROADCASTER,
        live: true,
        title: `Broadcast ${streamId}`,
        viewers: 1,
        streamId,
        startedAt: new Date().toISOString(),
      });
    };

    await setKickLive(true);
    await goLive("7001");
    await expect(splitPane.locator('[data-notice-type="stream_live"]').last()).toContainText("Broadcast 7001");
    expect(await shown()).toEqual([]);

    await setKickLive(false);
    await goLive("7002");
    await expect.poll(shown).toEqual([{ title: "TwitchPal is live on Twitch", body: "Broadcast 7002" }]);
    await goLive("7002");
    await expect(splitPane.locator('[data-notice-type="stream_live"]').last()).toContainText("Broadcast 7002");
    await page.waitForTimeout(500);
    expect(await shown()).toHaveLength(1);
    await page.evaluate((saved) => window.app.store.set("liveNotifications", saved ?? { streamers: [] }), savedLive);
  });

  await test.step("Twitch mode changes and cheers reach the paired pane once", async () => {
    const mode = splitPane.locator(".chatModeIndicator");
    await expect(mode).toHaveCount(0);
    const setEmoteOnly = (enabled) => pushTwitchEvent(electronApp, {
      kind: "notification",
      broadcasterId: TWITCH_BROADCASTER,
      type: "channel.chat_settings.update",
      timestamp: new Date().toISOString(),
      event: { broadcaster_user_id: TWITCH_BROADCASTER, emote_mode: enabled },
    });
    await setEmoteOnly(true);
    await expect(mode).toBeVisible();

    await pushTwitch(electronApp, {
      ...twitchChat({ id: "ev-cheer", text: "Synthetic cheer" }),
      cheer: { bits: 42 },
    });
    const row = splitPane.locator('[data-message-id="ev-cheer"]');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("42 Bits");
    await shot(page, "11-twitch-mode-and-cheer");
    await setEmoteOnly(false);
    await expect(mode).toHaveCount(0);
  });

  await test.step("7TV cosmetics update the Twitch half without touching the same numeric Kick user ID", async () => {
    await pushKick(page, "cosmetic-fixture", "Kick user before 7TV entitlement");
    await pushTwitch(electronApp, twitchChat({ id: "tw-cosmetic-fixture", text: "Twitch user before 7TV entitlement", userId: "9601" }));
    const kick = splitPane.locator('[data-message-id="kick-cosmetic-fixture"]');
    const twitch = splitPane.locator('[data-message-id="tw-cosmetic-fixture"]');
    const badge = (row) => row.getByAltText("Fixture 7TV Badge");
    await expect(kick).toBeVisible();
    await expect(twitch).toBeVisible();
    await expect(badge(twitch)).toHaveCount(0);

    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"><circle cx="9" cy="9" r="8" fill="#6acfaf"/></svg>')}`;
    await page.evaluate(async (url) => {
      const deliver = window.__fixtureStore.getState().handleStvMessage;
      await deliver({
        type: "cosmetic.create",
        body: { object: { kind: "BADGE", data: { id: "fixture-badge", tooltip: "Fixture 7TV Badge", url } } },
      });
      const entitlement = {
        type: "entitlement.create",
        body: { object: {
          kind: "BADGE",
          ref_id: "fixture-badge",
          user: { id: "fixture-stv-user", connections: [{ platform: "TWITCH", id: "9601", username: "tw_viewer_a" }] },
        } },
      };
      await deliver(entitlement);
      await deliver(entitlement);
    }, image);
    await expect(badge(twitch)).toHaveCount(1);
    await expect(badge(twitch)).toBeVisible();
    await expect(badge(kick)).toHaveCount(0);
    await shot(page, "12-twitch-7tv-badge");
  });

  await test.step("a chat clear removes only the rows from the platform that sent it", async () => {
    const cleared = splitPane.getByText("Chat was cleared by a moderator", { exact: true });
    const kickRow = splitPane.getByText("Kick clear fixture", { exact: true });
    const twitchRow = splitPane.getByText("Twitch clear fixture", { exact: true });
    await pushKick(page, "clear-fixture", "Kick clear fixture");
    await pushTwitch(electronApp, twitchChat({ id: "tw-clear-fixture", text: "Twitch clear fixture" }));
    await expect(kickRow).toBeVisible();
    await expect(twitchRow).toBeVisible();

    await page.evaluate(
      (id) => window.__fixtureStore.getState().handleKickMessage(id, { event: "App\\Events\\ChatroomClearEvent" }),
      KICK_ID,
    );
    await expect(cleared).toHaveCount(1);
    await expect(cleared).toBeVisible();
    await expect(kickRow).toHaveCount(0);
    await expect(twitchRow).toBeVisible();

    await pushKick(page, "after-clear", "Kick chat after clear");
    await pushTwitchEvent(electronApp, {
      kind: "notification",
      broadcasterId: TWITCH_BROADCASTER,
      type: "channel.chat.clear",
      timestamp: new Date().toISOString(),
      event: { broadcaster_user_id: TWITCH_BROADCASTER },
    });
    await expect(cleared).toHaveCount(2);
    await expect(twitchRow).toHaveCount(0);
    await expect(splitPane.getByText("Kick chat after clear", { exact: true })).toBeVisible();
  });

  await test.step("search uses the selected pane and distinguishes Kick and Twitch rows with the same ID", async () => {
    await pushKick(page, "history-search", "needle in Kick");
    await expect(splitPane.getByText("needle in Kick", { exact: true })).toBeVisible();
    await pushTwitch(electronApp, twitchChat({ id: "kick-history-search", text: "needle in paired Twitch", userId: "5651" }));
    await expect(splitPane.getByText("needle in paired Twitch", { exact: true })).toBeVisible();
    await pushTwitch(electronApp, {
      ...twitchChat({ id: "solo-search", text: "needle in standalone Twitch", userId: "5651" }),
      broadcaster_user_id: SOLO_BROADCASTER,
    });
    await expect(mainPane.getByText("needle in standalone Twitch", { exact: true })).toBeVisible();

    await splitPane.locator("textarea").focus();
    await page.keyboard.press("Control+f");
    const combined = await windowMatching(electronApp, "search.html");
    await combined.getByRole("searchbox", { name: "Search messages" }).fill("NEEDLE");
    const results = combined.locator(".searchResultItem");
    await expect(results).toHaveCount(2);
    await expect(results.nth(0)).toContainText("needle in Kick");
    await expect(results.nth(0).locator(".searchResultPlatform")).toHaveText("Kick");
    await expect(results.nth(1)).toContainText("needle in paired Twitch");
    await expect(results.nth(1).locator(".searchResultPlatform")).toHaveText("Twitch");
    await expect(combined.getByText("needle in standalone Twitch", { exact: true })).toHaveCount(0);
    await combined.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => combined.isClosed()).toBe(true);

    await mainPane.getByRole("button", { name: "Search Chat History", exact: true }).click();
    const solo = await windowMatching(electronApp, "search.html");
    await solo.getByRole("searchbox", { name: "Search messages" }).fill("needle");
    await expect(solo.getByText("needle in standalone Twitch", { exact: true })).toBeVisible();
    await expect(solo.getByText("needle in paired Twitch", { exact: true })).toHaveCount(0);
    await expect(solo.getByText("needle in Kick", { exact: true })).toHaveCount(0);
    await solo.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => solo.isClosed()).toBe(true);
  });

  await test.step("a Twitch user card shows live local logs for only that user and room", async () => {
    const chatter = { login: "card_viewer", userId: "9601" };
    await pushKick(page, "card-other-platform", "same ID in Kick");
    await pushTwitch(electronApp, {
      ...twitchChat({ ...chatter, id: "card-other-room", text: "same sender in another room" }),
      broadcaster_user_id: SOLO_BROADCASTER,
    });
    await pushTwitch(electronApp, twitchChat({ id: "card-other-user", text: "different Twitch user", userId: "5051" }));
    await pushTwitch(electronApp, twitchChat({ ...chatter, id: "card-original", text: "Twitch card original" }));

    const row = splitPane.locator('[data-message-id="card-original"]');
    await row.locator(".twitchUsername").click();
    const card = await windowMatching(electronApp, "user.html");
    await expect(card.locator(".userDialogName")).toContainText("card_viewer");
    await expect(card.getByText("Twitch card original", { exact: true })).toBeVisible();
    for (const foreignText of ["same ID in Kick", "same sender in another room", "different Twitch user"]) {
      await expect(card.getByText(foreignText, { exact: true })).toHaveCount(0);
    }

    await pushTwitch(electronApp, twitchChat({ ...chatter, id: "card-follow-up", text: "Twitch card follow-up" }));
    await expect(card.getByText("Twitch card follow-up", { exact: true })).toBeVisible();
    await pushTwitchEvent(electronApp, {
      kind: "notification",
      broadcasterId: TWITCH_BROADCASTER,
      type: "channel.chat.message_delete",
      timestamp: new Date().toISOString(),
      event: { broadcaster_user_id: TWITCH_BROADCASTER, message_id: "card-original" },
    });
    await expect(card.getByText("Twitch card original", { exact: true })).toHaveCount(0);
    await expect(card.getByText("Twitch card follow-up", { exact: true })).toBeVisible();

    await card.getByRole("button", { name: "Mute", exact: true }).click();
    await expect(card.getByRole("button", { name: "Unmute", exact: true })).toBeEnabled();
    await expect(card.getByText("No messages from card_viewer seen yet.")).toBeVisible();
    await expect(splitPane.locator('[data-message-id="card-follow-up"]')).toHaveCount(0);
    await pushTwitch(electronApp, twitchChat({ ...chatter, id: "card-muted", text: "Hidden while muted" }));
    await pushTwitch(electronApp, twitchChat({ id: "card-muted-sync", text: "Follow-up from another chatter" }));
    await expect(splitPane.getByText("Follow-up from another chatter")).toBeVisible();
    await expect(splitPane.locator('[data-message-id="card-muted"]')).toHaveCount(0);

    await card.getByRole("button", { name: "Unmute", exact: true }).click();
    await expect(card.getByRole("button", { name: "Mute", exact: true })).toBeEnabled();
    await pushTwitch(electronApp, twitchChat({ ...chatter, id: "card-unmuted", text: "Visible after card unmute" }));
    await expect(card.getByText("Visible after card unmute")).toBeVisible();
    await expect(splitPane.locator('[data-message-id="card-unmuted"]')).toBeVisible();
    await expect(card.getByText("Hidden while muted")).toHaveCount(0);
    await card.getByRole("button", { name: "Close", exact: true }).click();
    // A closed user card stays hidden for a minute so the next one opens quickly.
    await expect.poll(() => windowVisible(electronApp, "user.html")).toBe(false);
  });

  await test.step("native Twitch GIFs render in both panes and the detached card, with caption fallbacks", async () => {
    const url = "https://media4.giphy.com/media/offline-fixture/giphy.gif?cid=fixture&rid=giphy.gif&ct=g";
    const missing = "https://media4.giphy.com/media/missing-fixture/giphy.gif";
    // A 16 × 12 GIF with two frames; all asset traffic in this test terminates on loopback.
    const animatedGif = Buffer.from(
      "R0lGODlhEAAMAPAAAGhGpwAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQADAAAACwAAAAAEAAMAAACDISPqcvtD6OctNprCgAh+QQADAAAACwAAAAAEAAMAIBT/BgAAAACDISPqcvtD6OctNprCgA7",
      "base64",
    );
    const requests = [];
    const server = await startMediaServer(0, (request, response) => {
      requests.push(request.url);
      if (request.url === "/media/offline-fixture/giphy.gif?cid=fixture&rid=giphy.gif&ct=g") {
        response.writeHead(200, { "content-type": "image/gif" }).end(animatedGif);
      } else {
        response.writeHead(404).end();
      }
    });
    const setRedirects = (port) => electronApp.evaluate((_, { urls, port }) => {
      for (const url of urls) {
        const { pathname, search } = new URL(url);
        if (port) globalThis.__ktE2eLoopbackRedirects.set(url, `http://127.0.0.1:${port}${pathname}${search}`);
        else globalThis.__ktE2eLoopbackRedirects.delete(url);
      }
    }, { urls: [url, missing], port });
    const previousGeneral = await page.evaluate(() => window.app.store.get("general"));
    const animate = (enabled) => page.evaluate((general) => window.app.store.set("general", general), {
      ...previousGeneral, animateEmotes: enabled,
    });
    const post = (id, caption, source, broadcaster = TWITCH_BROADCASTER) => pushTwitch(electronApp, {
      ...twitchChat({ id, text: caption, login: "gif_viewer", userId: "5057" }),
      broadcaster_user_id: broadcaster,
      message: { text: caption, fragments: [{ type: "gif", text: caption, gif: { id, url: source } }] },
    });
    const loaded = (image) => expect.poll(() => image.evaluate(node => node.complete && node.naturalWidth)).toBe(16);
    const caption = "[Wave GIF]";
    try {
      await setRedirects(server.address().port);
      await animate(false);
      await post("gif-paired", caption, url);
      await post("gif-solo", caption, url, SOLO_BROADCASTER);
      await expect(splitPane.getByText(caption, { exact: true })).toBeVisible();
      await expect(mainPane.getByText(caption, { exact: true })).toBeVisible();
      expect(requests).toEqual([]);

      await animate(true);
      const pairedImage = splitPane.getByRole("img", { name: caption, exact: true });
      await expect(pairedImage).toHaveAttribute("src", url);
      await loaded(pairedImage);
      await loaded(mainPane.getByRole("img", { name: caption, exact: true }));

      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(splitPane.getByText(caption, { exact: true })).toBeVisible();
      await expect(pairedImage).toHaveCount(0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await loaded(pairedImage);

      await splitPane.locator('[data-message-id="gif-paired"] .twitchUsername').click();
      const card = await windowMatching(electronApp, "user.html");
      await loaded(card.getByRole("img", { name: caption, exact: true }));
      await card.getByRole("button", { name: "Close", exact: true }).click();
      await expect.poll(() => windowVisible(electronApp, "user.html")).toBe(false);
      await page.mouse.move(2, 2);

      await post("gif-missing", "[Missing GIF]", missing);
      await expect(splitPane.getByText("[Missing GIF]", { exact: true })).toBeVisible();
      expect(requests).toContain("/media/missing-fixture/giphy.gif");
      await post("gif-unsafe", "[Unsupported GIF]", "https://media4.giphy.com.example.test/media/fixture/giphy.gif");
      await expect(splitPane.getByText("[Unsupported GIF]", { exact: true })).toBeVisible();
      await expect(splitPane.getByRole("img", { name: "[Unsupported GIF]", exact: true })).toHaveCount(0);
    } finally {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.evaluate((general) => window.app.store.set("general", general), previousGeneral);
      await setRedirects(null);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test.step("one switch controls message removal notices on Kick and Twitch", async () => {
    const removeMessages = (login, userId) => pushTwitchEvent(electronApp, {
      kind: "notification",
      broadcasterId: TWITCH_BROADCASTER,
      type: "channel.chat.clear_user_messages",
      timestamp: new Date().toISOString(),
      event: {
        broadcaster_user_id: TWITCH_BROADCASTER,
        target_user_id: userId,
        target_user_name: login,
        target_user_login: login,
      },
    });
    const removed = (login) => splitPane.getByText(`${login}'s messages were removed by a moderator`, { exact: true });
    const first = splitPane.locator('[data-message-id="moderated-first"] .chatMessageContent');
    await pushTwitch(electronApp, twitchChat({ id: "moderated-first", text: "First moderation fixture" }));
    await expect(first).toBeVisible();
    await removeMessages("tw_viewer_a", "5101");
    await expect(first).toHaveCSS("opacity", "0.25");
    await expect(removed("tw_viewer_a")).toHaveCount(0);

    const kickRow = splitPane.locator('[data-message-id="kick-moderated"]');
    const kickTimeout = splitPane.getByText("timed out", { exact: true });
    const kickNotice = removed("kick_viewer_a");
    await pushKick(page, "moderated", "Kick moderation fixture");
    await expect(kickRow).toBeVisible();
    await page.evaluate((id) => window.__fixtureStore.getState().handleKickMessage(id, {
      event: "App\\Events\\UserBannedEvent",
      data: JSON.stringify({
        user: { id: 9601, username: "kick_viewer_a" },
        banned_by: { username: "fixture_mod" },
        permanent: false,
        duration: 10,
      }),
    }), KICK_ID);
    await expect(kickRow).toHaveClass(/\bdeleted\b/);
    await expect(kickTimeout).toBeVisible();
    await expect(kickNotice).toHaveCount(0);

    await page.locator(".titleBarSettingsBtn").click();
    const settings = await windowMatching(electronApp, "settings.html");
    await settings.getByRole("button", { name: "Chat Events", exact: true }).click();
    const toggle = settings.getByRole("switch", { name: "Message Removal Notices", exact: true });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => readStore(profile).chatrooms?.eventVisibility?.messageRemovals).toBe(true);
    await expect(removed("tw_viewer_a")).toBeVisible();
    await expect(first).toHaveCount(0);
    await expect(kickRow).toHaveCount(0);
    await expect(kickTimeout).toBeVisible();
    await expect(kickNotice).toHaveCount(0);

    await settings.getByRole("switch", { name: "Timeouts", exact: true }).press("Space");
    await expect(kickTimeout).toHaveCount(0);
    await expect(kickNotice).toBeVisible();

    const second = splitPane.locator('[data-message-id="moderated-second"] .chatMessageContent');
    await pushTwitch(electronApp, twitchChat({
      id: "moderated-second", login: "tw_viewer_b", userId: "5102", text: "Second moderation fixture",
    }));
    await expect(second).toBeVisible();
    await removeMessages("tw_viewer_b", "5102");
    await expect(second).toHaveCount(0);
    await expect(removed("tw_viewer_b")).toBeVisible();

    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect.poll(() => readStore(profile).chatrooms?.eventVisibility?.messageRemovals).toBe(false);
    await expect(removed("tw_viewer_b")).toHaveCount(0);
    await expect(second).toHaveCSS("opacity", "0.25");
    await expect(kickNotice).toHaveCount(0);
    await expect(kickRow).toBeVisible();
    await expect(kickRow).toHaveClass(/\bdeleted\b/);
    await settings.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => settings.isClosed()).toBe(true);
  });

  const refreshFromHeader = async (pane) => {
    await pane.locator(".chatStreamerInfoContent").click({ button: "right" });
    const refresh = page.getByRole("menuitem", { name: /^Refresh.*Emotes$/ });
    await expect(refresh).toHaveText(["Refresh Emotes"]);
    await refresh.click();
  };
  const readEmoteRooms = () => electronApp.evaluate(() => [...globalThis.__ktTwitchFake.emoteReads]);
  const readKickSets = () => page.evaluate((id) => {
    const room = window.__fixtureStore.getState().chatrooms.find((candidate) => candidate.id === id);
    return [room.emotes?.[0]?.name, room.channel7TVEmotes?.find((set) => set.type === "channel")?.setInfo.name];
  }, KICK_ID);
  const readTwitchSet = (roomId) => page.evaluate((id) =>
    window.__fixtureStore.getState().twitchStvEmotes[id]?.find((set) => set.type === "channel")?.setInfo.name, roomId);
  await test.step("one header action refreshes both sides, while F5 honors the focused pane", async () => {
    await withEmoteRefreshAssets(electronApp, "combined", async (requests, finish) => {
      const before = await readEmoteRooms();
      const soloBefore = await readTwitchSet(SOLO_ID);
      const reconnectCalls = async () => (await fakeState(electronApp)).calls.filter((name) => name === "setRooms" || name === "retry");
      const beforeReconnectCalls = await reconnectCalls();
      const gapEvent = (state, extra) => pushTwitchEvent(electronApp, {
        kind: "state", broadcasterId: TWITCH_BROADCASTER, state, ...extra,
      });
      const reconnect = () => gapEvent("reconnecting", { reason: "connection-lost", gap: true });
      const progress = splitPane.locator(".systemMessage", { hasText: "Reconnecting to Twitch" });
      await reconnect();
      await expect(progress.locator(".systemMessageDots")).toBeVisible();
      const noticeId = await progress.evaluate((element) => element.closest("[data-message-id]").getAttribute("data-message-id"));
      await gapEvent("connected");
      for (let attempt = 0; attempt < 2; attempt++) {
        await reconnect();
        await gapEvent("connected");
      }
      const warning = splitPane.getByText("Twitch reconnected. Some messages may have been missed.", { exact: true });
      await expect(warning).toHaveCount(1);
      await refreshFromHeader(splitPane);
      const statuses = splitPane.locator(".chatBody .systemMessage[role=status]").filter({ hasText: /emotes/ });
      await expect(statuses).toHaveText(["Refreshing Kick emotes...", "Refreshing Twitch emotes..."]);
      const dots = statuses.locator(".systemMessageDots");
      await expect(dots.first()).toHaveCSS("animation-name", "systemMessageDots");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(dots.first()).toHaveCSS("animation-name", "none");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const statusIds = () => statuses.evaluateAll((nodes) => nodes.map((node) =>
        node.closest("[data-message-id]").getAttribute("data-message-id"),
      ));
      const progressIds = await statusIds();
      await refreshFromHeader(splitPane);
      await expect(statuses).toHaveCount(2);
      await pushKick(page, "during-emote-refresh", "Chat during the refresh");
      finish();
      await expect(statuses).toHaveText(["Kick emotes refreshed.", "Twitch emotes refreshed."]);
      expect(await statusIds()).toEqual(progressIds);
      await expect(dots).toHaveCount(0);
      await expect.poll(readKickSets).toEqual(["Kick combined", "Kick 7TV combined"]);
      await expect.poll(() => readTwitchSet(TWITCH_ID)).toBe("Paired 7TV combined");
      await expect.poll(readEmoteRooms).toEqual([...before, TWITCH_BROADCASTER]);
      expect(await readTwitchSet(SOLO_ID)).toBe(soloBefore);
      expect(await reconnectCalls()).toEqual(beforeReconnectCalls);
      await expect(warning).toHaveCount(1);

      // Opt in and exercise the same gap line as a delayed history response restores it.
      // History consent is only accepted from the Settings window, so enable it there.
      await page.locator(".titleBarSettingsBtn").click();
      const historySettings = await windowMatching(electronApp, "settings.html");
      await historySettings.getByRole("button", { name: "Accounts", exact: true }).click();
      const historyToggle = historySettings.getByRole("switch", { name: "Load Twitch chat history", exact: true });
      await expect(historyToggle).toHaveAttribute("aria-checked", "false");
      await historyToggle.press("Space");
      await expect(historyToggle).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => page.evaluate(() => window.app.store.get("twitch"))).toMatchObject({ recentMessages: true });
      await historySettings.getByRole("button", { name: "Close", exact: true }).click();
      await expect.poll(() => historySettings.isClosed()).toBe(true);
      await electronApp.evaluate(() => { globalThis.__ktTwitchFake.gapHistory = Promise.withResolvers(); });
      await reconnect();
      await gapEvent("connected");
      const recovery = splitPane.locator(`[data-message-id="${noticeId}"] .systemMessage`);
      await expect(recovery).toHaveText("Restoring missed Twitch chat...");
      await electronApp.evaluate(() => {
        globalThis.__ktTwitchFake.gapHistory.resolve({ ok: true, events: [], incomplete: false, truncated: false });
      });
      // Nothing was missed, so the notice goes away.
      await expect(recovery).toHaveCount(0);
      await page.locator(".titleBarSettingsBtn").click();
      const historySettingsOff = await windowMatching(electronApp, "settings.html");
      await historySettingsOff.getByRole("button", { name: "Accounts", exact: true }).click();
      const historyToggleOff = historySettingsOff.getByRole("switch", { name: "Load Twitch chat history", exact: true });
      await expect(historyToggleOff).toHaveAttribute("aria-checked", "true");
      await historyToggleOff.press("Space");
      await expect(historyToggleOff).toHaveAttribute("aria-checked", "false");
      await expect.poll(() => page.evaluate(() => window.app.store.get("twitch"))).toMatchObject({ recentMessages: false });
      await historySettingsOff.getByRole("button", { name: "Close", exact: true }).click();
      await expect.poll(() => historySettingsOff.isClosed()).toBe(true);

      // Focus the standalone editor, then refresh it without restarting the combined pane's requests.
      const editor = mainPane.getByRole("textbox", { name: "Twitch message" });
      await editor.focus();
      await expect.poll(() => page.evaluate((id) =>
        window.__fixtureStore.getState().twitchEmotes[id]?.loading, SOLO_ID)).toBe(false);
      const beforeShortcut = await readEmoteRooms();
      const beforeRequests = requests.length;
      await editor.press("F5");
      await expect.poll(() => readTwitchSet(SOLO_ID)).toBe("Solo 7TV combined");
      await expect.poll(readEmoteRooms).toEqual([...beforeShortcut, SOLO_BROADCASTER]);
      expect(requests.slice(beforeRequests).filter((url) => url?.includes("/users/")))
        .toEqual([`https://7tv.io/v3/users/twitch/${SOLO_BROADCASTER}`]);
    }, { preServeSolo: true });
  });

  await test.step("Twitch mentions and phrases use the existing alert preferences", async () => {
    await page.evaluate(async () => {
      const notifications = await window.app.store.get("notifications");
      const chatrooms = await window.app.store.get("chatrooms");
      await window.app.store.set("chatrooms", { ...chatrooms, linkPreviews: "off" });
      window.__parityAudio = { play: Audio.prototype.play, count: 0 };
      Audio.prototype.play = async () => { window.__parityAudio.count++; };
      await window.app.store.set("notifications", {
        ...notifications, enabled: true, sound: true, phrases: ["fixture alert phrase"],
      });
    });
    try {
      const phrase = "A FIXTURE ALERT PHRASE https://i.imgur.com/alert.png";
      const line = twitchChat({ id: "alert-phrase", text: phrase });
      await pushTwitch(electronApp, line);
      await pushTwitch(electronApp, line); // A duplicate must not ring twice.
      await pushTwitch(electronApp, twitchChat({ id: "alert-direct", text: `hello @${ACCOUNT.login}` }));
      await expect.poll(() => page.evaluate(() => window.__parityAudio.count)).toBe(2);

      const mentions = page.getByRole("button", { name: "Mentions", exact: true });
      await mentions.click();
      const list = page.locator(".mentionsList");
      const entry = list.locator(".mentionItem", { hasText: "A FIXTURE ALERT PHRASE" });
      await expect(entry.locator(".mentionType")).toHaveText("highlight");
      await expect(entry.locator(".chatMessageContent a")).toHaveAttribute("href", "https://i.imgur.com/alert.png");
      await expect(entry.locator(".linkPreview")).toHaveCount(0);
      await expect(list.locator(".mentionItem", { hasText: `hello @${ACCOUNT.login}` }).locator(".mentionType")).toHaveText("mention");

      await page.evaluate(async () => {
        const notifications = await window.app.store.get("notifications");
        await window.app.store.set("notifications", { ...notifications, enabled: false, sound: false });
      });
      const mutedAlert = "disabled fixture alert phrase";
      await pushTwitch(electronApp, twitchChat({ id: "alert-disabled", text: mutedAlert }));
      await expect(splitPane.getByText(mutedAlert, { exact: true })).toBeVisible();
      await expect(list.getByText(mutedAlert, { exact: true })).toHaveCount(0);
      expect(await page.evaluate(() => window.__parityAudio.count)).toBe(2);
      await mentions.click();
    } finally {
      await page.evaluate(() => {
        Audio.prototype.play = window.__parityAudio.play;
        delete window.__parityAudio;
      });
    }
  });

  const unmutedChatter = { login: "locally_muted_one", userId: "8181" };
  const mutedChatter = { login: "locally_muted_two", userId: "8182" };
  await test.step("unmuting one Twitch chatter in Settings restores delivery only for that chatter", async () => {
    const first = unmutedChatter;
    const second = mutedChatter;
    for (const user of [first, second]) {
      await pushTwitch(electronApp, twitchChat({ ...user, id: user.login, text: `Before mute: ${user.login}` }));
      const row = splitPane.locator(`[data-message-id="${user.login}"]`);
      await row.hover();
      await row.getByRole("button", { name: `Mute ${user.login} locally` }).click();
      await expect(row).toHaveCount(0);
    }

    await page.locator(".titleBarSettingsBtn").click();
    const settings = await windowMatching(electronApp, "settings.html");
    await settings.getByRole("button", { name: "Muted Users", exact: true }).click();
    const twitchMutes = settings.getByRole("region", { name: "Twitch", exact: true });
    const unmute = (user) => twitchMutes.getByRole("button", { name: `Unmute ${user.login}`, exact: true });
    await expect(unmute(second)).toBeVisible();
    await unmute(first).click();
    await expect(unmute(first)).toHaveCount(0);
    await expect(unmute(second)).toBeVisible();
    await settings.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => settings.isClosed()).toBe(true);

    await pushTwitch(electronApp, twitchChat({ ...first, id: "after-unmute-one", text: "After unmute: visible again" }));
    await pushTwitch(electronApp, twitchChat({ ...second, id: "after-unmute-two", text: "After unmute: still hidden" }));
    await pushTwitch(electronApp, twitchChat({ id: "mute-sync", text: "After unmute: later chat" }));
    await expect(splitPane.getByText("After unmute: later chat", { exact: true })).toBeVisible();
    await expect(splitPane.getByText("After unmute: visible again", { exact: true })).toBeVisible();
    await expect(splitPane.getByText("After unmute: still hidden", { exact: true })).toHaveCount(0);
    await expect(splitPane.locator(`[data-message-id="${first.login}"]`)).toHaveCount(0);
  });

  await test.step("a Twitch reply opens and sends to its retained room thread", async () => {
    const original = twitchChat({ id: "thread-root", text: "Twitch thread root", login: "thread_starter", userId: "8201" });
    const first = twitchChat({ id: "thread-first", text: "First thread reply", login: "thread_member", userId: "8202",
      reply: twitchReplyTo(original) });
    const followup = twitchChat({ id: "thread-nested", text: "Nested thread reply", reply: twitchReplyTo(first) });
    await pushTwitch(electronApp, original);
    await pushTwitch(electronApp, first);
    await pushTwitch(electronApp, followup);
    await pushTwitch(electronApp, { ...followup, broadcaster_user_id: SOLO_BROADCASTER, message: { text: "Foreign room reply", fragments: [] } });
    await page.evaluate((id) => window.__fixtureStore.getState().saveDraftMessage(id, "Draft in the chat pane"), TWITCH_ID);
    await splitPane.locator('[data-message-id="thread-nested"]').getByRole("button", { name: "Open reply thread" }).click();

    const thread = await windowMatching(electronApp, "replyThread.html");
    await expect(thread.getByText("Twitch thread root", { exact: true }).first()).toBeVisible();
    await expect(thread.getByText("First thread reply", { exact: true }).first()).toBeVisible();
    await expect(thread.getByText("Nested thread reply", { exact: true })).toBeVisible();
    await expect(thread.getByText("Foreign room reply", { exact: true })).toHaveCount(0);

    const editor = thread.getByRole("textbox", { name: "Twitch message" });
    await expect(thread.locator(".replyInputContainer")).toHaveAttribute("data-reply-target", "root");
    await expect(editor).toHaveValue("");
    await editor.fill("Sent from the Twitch thread");
    await editor.press("Enter");
    await expect.poll(async () => (await fakeState(electronApp)).sends.at(-1)).toEqual({
      broadcasterId: TWITCH_BROADCASTER, accountId: ACCOUNT.id, text: "Sent from the Twitch thread", replyId: original.message_id,
    });
    await expect(thread.getByText("Sent from the Twitch thread", { exact: true })).toHaveCount(1);
    expect(await page.evaluate((id) => window.__fixtureStore.getState().draftMessages.get(id), TWITCH_ID)).toBe("Draft in the chat pane");

    const removeMessage = (id) => pushTwitchEvent(electronApp, {
      kind: "notification", broadcasterId: TWITCH_BROADCASTER, type: "channel.chat.message_delete",
      timestamp: new Date().toISOString(), event: { message_id: id },
    });
    await removeMessage(original.message_id);
    await expect(thread.getByText("Twitch thread root", { exact: true })).toHaveCount(0);
    await expect(thread.locator(".replyInputContainer")).toHaveAttribute("data-reply-target", "anchor");
    await removeMessage(followup.message_id);
    await expect(thread.getByText("Nested thread reply", { exact: true })).toHaveCount(0);
    await expect(editor).toBeDisabled();
    await thread.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => thread.isClosed()).toBe(true);
  });

  await test.step("signing out invalidates open Twitch user cards and reply threads", async () => {
    await splitPane.locator('[data-message-id="thread-first"]').getByRole("button", { name: "Open reply thread" }).click();
    const thread = await windowMatching(electronApp, "replyThread.html");
    await expect(thread.locator(".replyInputContainer")).toHaveAttribute("data-reply-target", "anchor");
    await pushTwitch(electronApp, twitchChat({ id: "card-logout", text: "Twitch card before logout", userId: "5350" }));
    await splitPane.locator('[data-message-id="card-logout"] .twitchUsername').click();
    const card = await windowMatching(electronApp, "user.html");
    await expect(card.getByText("Twitch card before logout", { exact: true })).toBeVisible();
    await page.evaluate(() => window.app.twitch.logout());
    // The faked logout skips main's account hook, which destroys the hidden window (tests/twitchUserCardIpc.test.js).
    await expect.poll(() => windowVisible(electronApp, "user.html")).toBe(false);
    await expect.poll(() => thread.isClosed()).toBe(true);
    await expect(splitPane.getByText("Kick moderation fixture", { exact: true })).toBeVisible();
  });

  await test.step("a combined room still refreshes Kick after Twitch signs out", async () => {
    await withEmoteRefreshAssets(electronApp, "signed out", async (requests, finish) => {
      // The room was refreshed earlier in this smoke run. Seed timestamps older than Kick's cooldown.
      await page.evaluate((id) => window.__fixtureStore.setState((state) => ({
        chatrooms: state.chatrooms.map((room) => room.id === id
          ? { ...room, last7TVSetUpdated: undefined, lastKickEmoteRefresh: undefined }
          : room),
      })), KICK_ID);
      const before = await readEmoteRooms();
      await refreshFromHeader(splitPane);
      const statuses = splitPane.locator(".chatBody .systemMessage[role=status]");
      await expect(statuses.last()).toHaveText("Refreshing Kick emotes...");
      finish();
      await expect(statuses.last()).toHaveText("Kick emotes refreshed.");
      await expect.poll(readKickSets).toEqual(["Kick signed out", "Kick 7TV signed out"]);
      expect(await readEmoteRooms()).toEqual(before);
      expect(requests.some((url) => url?.includes("/users/twitch/"))).toBe(false);
    });
  });

  await test.step("Twitch mutes and unmutes survive a full app restart", async () => {
    const { electronApp: restarted, page: restored } = await app.restart();
    await installTwitchFake(restarted, CHANNELS);
    await reload(restored);
    await restored.evaluate(() => window.app.twitch.login());
    await tabs(restored).filter({ hasText: "SoloTw" }).click();
    const pane = restored.locator("#chatPane-main");
    await expect(platformStatus(pane, "twitch")).toHaveAttribute("data-connection-state", "connected");
    const simulate = (user, id) => pushTwitch(restarted, {
      ...twitchChat({ ...user, id, text: id }),
      broadcaster_user_id: SOLO_BROADCASTER,
    });
    await simulate(mutedChatter, "still hidden after restart");
    await simulate(unmutedChatter, "still visible after restart");
    await expect(pane.getByText("still visible after restart", { exact: true })).toBeVisible();
    await expect(pane.getByText("still hidden after restart", { exact: true })).toHaveCount(0);

    await restored.locator(".titleBarSettingsBtn").click();
    const settings = await windowMatching(restarted, "settings.html");
    await settings.getByRole("button", { name: "Muted Users", exact: true }).click();
    const mutes = settings.getByRole("region", { name: "Twitch", exact: true });
    await expect(mutes.getByRole("button", { name: `Unmute ${mutedChatter.login}`, exact: true })).toBeVisible();
    await expect(mutes.getByRole("button", { name: `Unmute ${unmutedChatter.login}`, exact: true })).toHaveCount(0);
  });
});

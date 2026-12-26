import path from "node:path";
import { exposeChatStore, REPO } from "../scripts/lib/isolated-gui-smoke.mjs";
import { THEME_OPTIONS } from "../utils/constants.js";
import { expect, test } from "./support/fixtures.mjs";

// Each theme styles the message toolbar itself, and each kind of row nests it differently. Synthetic rows only.
const KICK_ID = 9601;
const TWITCH_BROADCASTER = "4601";
const TWITCH_ID = `twitch:${TWITCH_BROADCASTER}`;
const HOVER_ROWS = {
  "kick-plain": ["Reply", "Copy Message"],
  "kick-reply": ["Reply", "Copy Message"],
  "kick-deleted": ["Copy Message"],
  "twitch-plain": ["Copy Message"],
};

test("every theme shows a message's actions on hover and focus, and a failed message's all the time", async ({ app }) => {
  const { page } = app;
  await expect(page.locator(".chatPageContainer")).toBeVisible();
  await exposeChatStore(page, path.join(REPO, "out"));
  await page.evaluate(
    ({ kickId, broadcaster, twitchId }) => {
      const store = window.__fixtureStore;
      store.setState({ registerKickRoom: async () => {}, currentUser: { id: 1, username: "me", identity: { badges: [] } } });
      store.getState().addRooms({
        kick: { id: kickId, user_id: kickId, slug: "kick-pal", chatroom: { id: kickId }, user: { id: kickId, username: "kick-pal" } },
        twitch: { id: broadcaster, login: "twitch_pal", displayName: "TwitchPal" },
        combined: true,
      });
      const sender = { id: 7, username: "someone", slug: "someone", identity: { badges: [], color: "#76ad18" } };
      const row = (id, arrival, extra) => ({
        id, arrival, chatroom_id: kickId, type: "message", content: `row ${id}`, metadata: {}, isRead: true, sender,
        created_at: new Date(Date.now() - 60_000 + arrival).toISOString(), ...extra,
      });
      store.setState({
        messages: {
          [kickId]: [
            row("kick-plain", 1),
            row("kick-reply", 2, {
              type: "reply",
              metadata: { original_message: { id: "x", content: "first" }, original_sender: { id: 8, username: "other" } },
            }),
            row("kick-deleted", 3, { deleted: true }),
            row("kick-failed", 4, { isOptimistic: true, state: "failed", tempId: "kick-failed", failureCode: "UNKNOWN_SEND_ERROR", sender: { ...sender, id: 1, username: "me" } }),
          ],
          [twitchId]: [
            {
              id: "twitch-plain", arrival: 5, chatroom_id: twitchId, type: "message", content: "row twitch-plain", isRead: true,
              created_at: new Date().toISOString(), badges: [], fragments: [{ type: "text", text: "row twitch-plain" }],
              sender: { id: "9", username: "viewer", displayName: "Viewer" },
            },
          ],
        },
      });
    },
    { kickId: KICK_ID, broadcaster: TWITCH_BROADCASTER, twitchId: TWITCH_ID },
  );
  await page.locator(".chatroomStreamer").filter({ hasText: "kick-pal" }).click();
  const rowOf = (id) => page.locator(`.chatBody [data-message-id="${id}"]`);
  const shown = (id) =>
    rowOf(id).evaluate((row) =>
      [...row.querySelectorAll(".chatMessageActions button")]
        .filter((button) => button.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        .map((button) => (button.getAttribute("aria-label") || button.querySelector("[aria-label]")?.getAttribute("aria-label") || button.textContent).trim()),
    );

  for (const { value: theme } of THEME_OPTIONS) {
    await test.step(theme, async () => {
      await page.evaluate((current) => window.app.store.set("customTheme", { current }), theme);
      if (theme !== "default") await expect(page.locator(`[data-theme="${theme}"]`).first()).toBeAttached();
      await page.mouse.move(0, 0);

      await expect.poll(async () => (await shown("kick-failed")).join(), `${theme} kick-failed`).toContain("Retry");
      for (const [id, labels] of Object.entries(HOVER_ROWS)) {
        await expect.poll(() => shown(id), `${theme} ${id} at rest`).toEqual([]);
        await rowOf(id).hover({ position: { x: 5, y: 5 } });
        // Some themes open the rest of the toolbar from Reply, so its first button is what the row must show.
        await expect.poll(async () => (await shown(id)).join(), `${theme} ${id} hovered`).toContain(labels[0]);
        await rowOf(id).locator(".chatMessageActions button:visible").first().hover();
        for (const label of labels)
          await expect.poll(async () => (await shown(id)).join(), `${theme} ${id} toolbar`).toContain(label);
        await page.mouse.move(0, 0);
      }

      await rowOf("kick-plain").locator(".chatMessageUsername").focus();
      await page.keyboard.press("Tab");
      await expect(rowOf("kick-plain").locator(".chatMessageActions button:focus")).toHaveCount(1);
      await page.evaluate(() => document.activeElement.blur());
    });
  }
});

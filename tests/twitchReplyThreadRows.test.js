import { describe, expect, it } from "vitest";
import { twitchReplyThread, twitchReplyThreadIdentity, twitchReplyThreadTargetRow } from "../src/renderer/src/utils/twitchReplyThreadRows";

const ROOM = "twitch:42";
const row = (id, fields = {}) => ({
  id, platform: "twitch", chatroom_id: ROOM, type: "message", content: id,
  sender: { id: "twitch:10", username: "viewer", displayName: "Viewer" }, ...fields,
});
const reply = (id, replyFields, fields) => row(id, { type: "reply", reply: replyFields, ...fields });

const sharedFrom = (broadcasterId, messageId) => ({ sourceBroadcasterId: broadcasterId, sourceMessageId: messageId });

describe("Twitch reply thread rows", () => {
  it("joins Shared Chat copies by origin, not another room or another source using the same parent ID", () => {
    const root = row("received-root", sharedFrom("91", "source-root"));
    const child = reply("received-child", { parent_message_id: "source-root", thread_message_id: "source-root" }, sharedFrom("91", "source-child"));
    const nested = reply("received-nested", { parent_message_id: "source-child", thread_message_id: "source-root" }, sharedFrom("91", "source-nested"));
    const foreign = reply("another-source", child.reply, sharedFrom("92", "source-child"));
    const otherRoom = { ...child, id: "another-room", chatroom_id: "twitch:43" };
    const thread = twitchReplyThread([root, child, foreign, otherRoom, nested], twitchReplyThreadIdentity(nested), true);

    expect(thread.root).toEqual({ row: root });
    expect(thread.rows.map(({ id }) => id)).toEqual(["received-child", "received-nested"]);
    expect(twitchReplyThreadTargetRow(thread)).toBe(root);
  });

  it("keeps a local send in its nested thread before Twitch returns a thread ID", () => {
    const root = row("root");
    const anchor = reply("anchor", { parent_message_id: "root", thread_message_id: "root" });
    const pending = reply("twitch-pending:reply", { parent_message_id: "anchor" }, { state: "pending" });
    const other = reply("unrelated", { parent_message_id: "anchor", thread_message_id: "different-root" });
    const thread = twitchReplyThread([root, anchor, pending, other], twitchReplyThreadIdentity(anchor), true);

    expect(thread.rows).toEqual([anchor, pending]);
    expect(twitchReplyThreadTargetRow(thread)).toBe(root);
    expect(twitchReplyThreadIdentity(pending)).toBeNull();
  });

  it("never restores a deleted original from a stale quote, and cannot send without a retained target", () => {
    const anchor = reply("anchor", {
      parent_message_id: "root", parent_message_deleted: true, parent_user_name: "Original sender",
    });
    const stale = reply("other", { parent_message_id: "root", parent_message_body: "Removed body" });
    const identity = twitchReplyThreadIdentity(anchor);
    const thread = twitchReplyThread([anchor, stale], identity, true);

    expect(thread.root?.snapshot).toMatchObject({ name: "Original sender", body: "", deleted: true });
    expect(twitchReplyThreadTargetRow(thread)).toBe(anchor);
    const afterRemoval = twitchReplyThread([{ ...anchor, deleted: true }, stale], identity, true);
    expect(afterRemoval.rows).toEqual([stale]);
    expect(twitchReplyThreadTargetRow(afterRemoval)).toBeNull();
  });
});

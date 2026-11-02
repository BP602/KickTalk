import { createContext } from "react";

// Identifies the chat composer a reply belongs to. The main panel is "main"; each split pane is
// "split:<chatroomId>". Split panes are de-duplicated per room, but the main panel and a split pane
// can show the same room, so the room id alone does not identify a composer.
export const MAIN_COMPOSER_ID = "main";
export const splitComposerId = (chatroomId) => `split:${chatroomId}`;

// Provided by Chat to its messages so a Reply action can name the pane it came from.
// Messages outside a pane (search, user and reply-thread dialogs) see null.
export const ComposerIdentityContext = createContext(null);

// A reply is addressed to one room and one composer. A reply without an originating pane (null)
// is addressed to the main panel composer.
export const isReplyForComposer = (payload, { chatroomId, composerId }) => {
  if (!payload || chatroomId == null || composerId == null) return false;

  const targetComposerId = payload.composerId ?? MAIN_COMPOSER_ID;
  return targetComposerId === composerId && String(payload.chatroomId) === String(chatroomId);
};

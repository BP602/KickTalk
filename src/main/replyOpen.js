// Validates reply requests from the renderer before they reach the chat window.
const COMPOSER_ID_PATTERN = /^(main|split:\d{1,20})$/;
const MAX_REPLY_CONTENT_LENGTH = 5000;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const isChatroomId = (value) =>
  (typeof value === "number" && Number.isSafeInteger(value) && value > 0) ||
  (typeof value === "string" && /^\d{1,20}$/.test(value));

const isMessageId = (value) =>
  (typeof value === "string" && value.length > 0 && value.length <= 128) ||
  (typeof value === "number" && Number.isSafeInteger(value));

export const parseReplyOpenPayload = (payload) => {
  if (!isPlainObject(payload)) return null;

  const { chatroomId, message } = payload;
  const composerId = payload.composerId ?? null;

  if (!isChatroomId(chatroomId)) return null;
  if (composerId !== null && (typeof composerId !== "string" || !COMPOSER_ID_PATTERN.test(composerId))) return null;
  if (!isPlainObject(message) || !isMessageId(message.id)) return null;
  if (
    typeof message.content !== "string" ||
    message.content.length === 0 ||
    message.content.length > MAX_REPLY_CONTENT_LENGTH
  ) {
    return null;
  }
  if (!isPlainObject(message.sender)) return null;

  return { chatroomId, composerId, message };
};

export const forwardReplyOpen = (payload, sendToChatWindow) => {
  const reply = parseReplyOpenPayload(payload);
  if (!reply) {
    console.warn("[Reply]: Ignored invalid reply request");
    return false;
  }

  sendToChatWindow(reply);
  return true;
};

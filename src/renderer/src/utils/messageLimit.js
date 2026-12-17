// Kick and Twitch both cap a chat message at 500 characters; Twitch counts Unicode code points.
export const MAX_MESSAGE_LENGTH = 500;
// The counter only appears once the limit is near, so it does not add noise to normal messages.
export const COUNTER_FROM = 450;

// The textarea's native maxLength counts UTF-16 code units, which is not what either platform counts.
export function countCodePoints(text) {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    length++;
    if (text.codePointAt(i) > 0xffff) i++;
  }
  return length;
}

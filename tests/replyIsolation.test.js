// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardReplyOpen, parseReplyOpenPayload } from '../src/main/replyOpen';
import { MAIN_COMPOSER_ID, isReplyForComposer, splitComposerId } from '../src/renderer/src/components/Chat/composerIdentity';

const message = { id: 'm-1', content: 'hello', sender: { id: 7, username: 'alice' } };

describe('reply:open payload validation (main)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards a well-formed reply with its room and composer', () => {
    const send = vi.fn();

    expect(forwardReplyOpen({ chatroomId: 42, composerId: 'split:42', message }, send)).toBe(true);
    expect(send).toHaveBeenCalledWith({ chatroomId: 42, composerId: 'split:42', message });
  });

  it('keeps a null composer for dialog origins that have no pane', () => {
    expect(parseReplyOpenPayload({ chatroomId: '42', message })).toEqual({ chatroomId: '42', composerId: null, message });
  });

  it('drops payloads without a valid room', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.fn();

    expect(forwardReplyOpen({ composerId: 'main', message }, send)).toBe(false);
    expect(forwardReplyOpen({ chatroomId: 'not-a-room', composerId: 'main', message }, send)).toBe(false);
    expect(forwardReplyOpen({ chatroomId: 42, composerId: 'split:abc', message }, send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('drops payloads with a malformed message', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = vi.fn();

    expect(forwardReplyOpen(null, send)).toBe(false);
    expect(forwardReplyOpen({ chatroomId: 42, composerId: 'main', message: { ...message, id: undefined } }, send)).toBe(false);
    expect(forwardReplyOpen({ chatroomId: 42, composerId: 'main', message: { ...message, content: '' } }, send)).toBe(false);
    expect(forwardReplyOpen({ chatroomId: 42, composerId: 'main', message: { ...message, content: 'x'.repeat(5001) } }, send)).toBe(false);
    expect(forwardReplyOpen({ chatroomId: 42, composerId: 'main', message: { ...message, sender: 'alice' } }, send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('reply routing to the owning composer (renderer)', () => {
  it('delivers a split-pane reply only to that pane composer of the same room', () => {
    const payload = { chatroomId: 42, composerId: splitComposerId(42), message };

    expect(isReplyForComposer(payload, { chatroomId: 42, composerId: splitComposerId(42) })).toBe(true);
    expect(isReplyForComposer(payload, { chatroomId: 42, composerId: MAIN_COMPOSER_ID })).toBe(false);
    expect(isReplyForComposer(payload, { chatroomId: 99, composerId: splitComposerId(99) })).toBe(false);
  });

  it('delivers a reply with no originating pane to the main composer only', () => {
    const payload = { chatroomId: 42, composerId: null, message };

    expect(isReplyForComposer(payload, { chatroomId: 42, composerId: MAIN_COMPOSER_ID })).toBe(true);
    expect(isReplyForComposer(payload, { chatroomId: 42, composerId: splitComposerId(42) })).toBe(false);
  });

  it('never delivers to a composer without an identity', () => {
    const payload = { chatroomId: 42, composerId: MAIN_COMPOSER_ID, message };

    expect(isReplyForComposer(payload, { chatroomId: 42, composerId: undefined })).toBe(false);
    expect(isReplyForComposer(payload, { chatroomId: undefined, composerId: MAIN_COMPOSER_ID })).toBe(false);
  });
});

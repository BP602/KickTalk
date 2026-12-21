import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './support/storeIsolation';
import './support/componentStubs';
import './support/messageStubs';
import { livestreamFromEvent, livestreamFromRoomInfo } from '../src/renderer/src/utils/livestream';

const DENIED = 'https://stream.kick.com/thumbnails/livestream/1/thumb0/video_thumbnail/thumb0.jpg';
const OLD = 'https://images.kick.com/video_thumbnails/synthetic/old/720.webp?versionId=a';
const WORKING = 'https://images.kick.com/video_thumbnails/synthetic/new/720.webp?versionId=b';

describe('room info replaces the saved livestream thumbnail', () => {
  it('clears a saved thumbnail when the payload has no thumbnail key (a channel like Garek)', () => {
    const merged = livestreamFromRoomInfo(
      { id: 1, thumbnail: { url: OLD }, session_title: 'saved' },
      { id: 1, is_live: true, session_title: 'fresh' },
    );
    expect(merged.thumbnail).toBeNull();
    expect(merged).toMatchObject({ id: 1, is_live: true, session_title: 'fresh' });
  });

  it('replaces a saved or denied thumbnail with the new one', () => {
    expect(livestreamFromRoomInfo({ id: 1, thumbnail: { url: DENIED } }, { id: 1, thumbnail: { url: WORKING } }).thumbnail.url).toBe(WORKING);
    expect(livestreamFromRoomInfo({ id: 1, thumbnail: { url: OLD } }, { id: 1, thumbnail: { url: WORKING } }).thumbnail.url).toBe(WORKING);
  });

  it('clears a new payload thumbnail on the denied host instead of keeping it', () => {
    expect(livestreamFromRoomInfo(null, { id: 1, thumbnail: { url: DENIED } }).thumbnail).toBeNull();
  });

  it('carries nothing over from an earlier broadcast', () => {
    const merged = livestreamFromRoomInfo(
      { id: 1, thumbnail: { url: OLD }, viewer_count: 99, session_title: 'last night' },
      { id: 2, is_live: true },
    );
    expect(merged).toEqual({ id: 2, is_live: true, thumbnail: null });
  });

  it('is null for an offline payload', () => {
    expect(livestreamFromRoomInfo({ id: 1, thumbnail: { url: OLD } }, null)).toBeNull();
    expect(livestreamFromRoomInfo({ id: 1 }, undefined)).toBeNull();
  });
});

describe('push events keep only a working thumbnail of the same broadcast', () => {
  it('keeps the working thumbnail when an event for the same broadcast omits it', () => {
    const merged = livestreamFromEvent({ id: 1, thumbnail: { url: WORKING } }, { id: 1, session_title: 'new title' });
    expect(merged.thumbnail.url).toBe(WORKING);
    expect(merged.session_title).toBe('new title');
  });

  it('drops a saved thumbnail from an earlier broadcast', () => {
    const merged = livestreamFromEvent({ id: 1, thumbnail: { url: OLD } }, { id: 2, session_title: 'next stream' });
    expect(merged.thumbnail).toBeUndefined();
    expect(merged).toMatchObject({ id: 2, session_title: 'next stream' });
  });

  it('drops a saved thumbnail on the denied host even for the same broadcast', () => {
    expect(livestreamFromEvent({ id: 1, thumbnail: { url: DENIED } }, { id: 1 }).thumbnail).toBeNull();
  });

  it('treats a go-live copy without the broadcast id as the same broadcast', () => {
    expect(livestreamFromEvent({ id: 1, thumbnail: { url: WORKING } }, { session_title: 'copy' }).thumbnail.url).toBe(WORKING);
    expect(livestreamFromEvent({ session_title: 'copy' }, { id: 1 })).toMatchObject({ id: 1, session_title: 'copy' });
  });

  it('is null without a livestream', () => {
    expect(livestreamFromEvent({ id: 1 }, undefined)).toBeNull();
  });
});

describe('chat store livestream thumbnail', () => {
  let useChatStore;
  let kick;
  let storage;

  const ROOM = 42;
  const room = (livestream) => ({
    id: ROOM, username: 'garek', isStreamerLive: Boolean(livestream),
    streamerData: { slug: 'garek', user: { username: 'Garek' }, livestream },
  });
  const goLive = async (livestream) => {
    await useChatStore.getState().handleKickChannel(ROOM, {
      event: 'App\\Events\\StreamerIsLive', data: JSON.stringify({ livestream }),
    });
    await vi.advanceTimersByTimeAsync(0);
  };
  const thumbnail = () => useChatStore.getState().chatrooms[0].streamerData.livestream?.thumbnail;
  const roomInfo = (livestream) => ({ slug: 'garek', livestream });

  beforeEach(async () => {
    vi.useFakeTimers();
    storage = { chatrooms: JSON.stringify([room({ id: 1, is_live: true, thumbnail: { url: OLD } })]) };
    kick = { getChannelChatroomInfo: vi.fn() };
    vi.stubGlobal('localStorage', { getItem: (key) => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } });
    vi.stubGlobal('window', {
      location: { pathname: '/fixture.html' },
      app: {
        store: { get: vi.fn(async (key) => (key === 'chatrooms' ? { eventVisibility: { streamStatus: false } } : undefined)) },
        liveNotification: { show: vi.fn(async () => true) },
        telemetry: { recordError: vi.fn() },
        kick,
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    ({ default: useChatStore } = await import('../src/renderer/src/providers/ChatProvider.jsx'));
    useChatStore.setState({ messages: {}, chatrooms: [room({ id: 1, is_live: true, thumbnail: { url: OLD } })] });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('room info without a thumbnail clears the saved one in state and in saved chatrooms', () => {
    useChatStore.getState().setInitialChatroomInfo(ROOM, roomInfo({ id: 1, is_live: true }));

    expect(thumbnail()).toBeNull();
    expect(JSON.parse(storage.chatrooms)[0].streamerData.livestream.thumbnail).toBeNull();
  });

  it('room info with the loadable thumbnail replaces a saved denied one', () => {
    useChatStore.setState({ chatrooms: [room({ id: 1, is_live: true, thumbnail: { url: DENIED } })] });
    useChatStore.getState().setInitialChatroomInfo(ROOM, roomInfo({ id: 1, is_live: true, thumbnail: { url: WORKING } }));

    expect(thumbnail().url).toBe(WORKING);
  });

  it('room info for a new broadcast drops the previous broadcast thumbnail', () => {
    useChatStore.getState().setInitialChatroomInfo(ROOM, roomInfo({ id: 2, is_live: true }));

    expect(thumbnail()).toBeNull();
    expect(useChatStore.getState().chatrooms[0].streamerData.livestream.id).toBe(2);
  });

  it('a go-live event for a new broadcast does not show the last broadcast thumbnail', async () => {
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true }));
    await goLive({ id: 2, session_title: 'fresh' });

    expect(thumbnail()).toBeUndefined();
  });

  it('a go-live event asks for room info again and shows the loadable thumbnail it returns', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true, thumbnail: { url: WORKING } }));

    await goLive({ id: 2, session_title: 'fresh' });
    expect(thumbnail()).toBeUndefined();
    expect(kick.getChannelChatroomInfo).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(kick.getChannelChatroomInfo).toHaveBeenCalledWith('garek');
    expect(thumbnail().url).toBe(WORKING);
    expect(JSON.parse(storage.chatrooms)[0].streamerData.livestream.thumbnail.url).toBe(WORKING);

    // Done: no further requests once the room has a thumbnail.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(1);
  });

  it('retries while Kick has no thumbnail yet, then gives up', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true }));

    await goLive({ id: 2 });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.advanceTimersByTimeAsync(300_000);

    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(3);
    expect(thumbnail()).toBeUndefined();
  });

  it('repeated live events do not stack refreshes', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true, thumbnail: { url: WORKING } }));

    await goLive({ id: 2 });
    await goLive({ id: 2, session_title: 'again' });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(1);
  });

  it('ignores a refresh answer for a different broadcast and survives a failed request', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo
      .mockRejectedValueOnce(new Error('v2 down'))
      .mockResolvedValueOnce(roomInfo({ id: 99, is_live: true, thumbnail: { url: OLD } }));

    await goLive({ id: 2 });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(2);
    expect(thumbnail()).toBeUndefined();
  });

  it('does not request anything for a stream that already ended', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true, thumbnail: { url: WORKING } }));

    await goLive({ id: 2 });
    useChatStore.getState().handleStreamStatus(ROOM, { livestream: { id: 2 } }, false);
    await vi.advanceTimersByTimeAsync(300_000);

    expect(kick.getChannelChatroomInfo).not.toHaveBeenCalled();
    expect(useChatStore.getState().chatrooms[0].isStreamerLive).toBe(false);
    expect(useChatStore.getState().chatrooms[0].streamerData.livestream).toBeNull();
  });

  it('does not request anything for a room that was removed', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true, thumbnail: { url: WORKING } }));

    await goLive({ id: 2 });
    useChatStore.setState({ chatrooms: [] });
    await vi.advanceTimersByTimeAsync(300_000);

    expect(kick.getChannelChatroomInfo).not.toHaveBeenCalled();
  });

  it('does not request anything once another update supplied the thumbnail', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true, thumbnail: { url: OLD } }));

    await goLive({ id: 2 });
    useChatStore.getState().setInitialChatroomInfo(ROOM, roomInfo({ id: 2, is_live: true, thumbnail: { url: WORKING } }));
    await vi.advanceTimersByTimeAsync(300_000);

    expect(kick.getChannelChatroomInfo).not.toHaveBeenCalled();
    expect(thumbnail().url).toBe(WORKING);
  });

  it('keeps one refresh chain for a broadcast even when a live event arrives while its request is in flight', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    let answer;
    kick.getChannelChatroomInfo.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true }));

    await goLive({ id: 2 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(1);

    await goLive({ id: 2, session_title: 'during the request' });
    answer(roomInfo({ id: 2, is_live: true }));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.advanceTimersByTimeAsync(300_000);

    // One chain: 5 s, 30 s, 90 s. A second chain would add requests.
    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(3);
  });

  it('a new broadcast replaces the previous broadcast refresh', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 3, is_live: true, thumbnail: { url: WORKING } }));

    await goLive({ id: 2 });
    await goLive({ id: 3 });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(300_000);

    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(1);
    expect(thumbnail().url).toBe(WORKING);
  });

  it('pins the broadcast id when the identified go-live copy follows an id-less one, so the next broadcast gets a fresh chain', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 2, is_live: true }));

    await goLive({ session_title: 'copy without id' });
    await goLive({ id: 2, session_title: 'identified copy' });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(2);

    // The next broadcast starts while the first chain waits for its last (90 s) retry.
    kick.getChannelChatroomInfo.mockResolvedValue(roomInfo({ id: 3, is_live: true, thumbnail: { url: WORKING } }));
    await goLive({ id: 3 });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(kick.getChannelChatroomInfo).toHaveBeenCalledTimes(3);
    expect(thumbnail().url).toBe(WORKING);
  });

  it('applies only the thumbnail, so a newer realtime title is not reverted by the delayed answer', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    let answer;
    kick.getChannelChatroomInfo.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));

    await goLive({ id: 2, session_title: 'at go-live', viewer_count: 1 });
    await vi.advanceTimersByTimeAsync(5_000);
    await useChatStore.getState().handleKickChannel(ROOM, {
      event: 'App\\Events\\LivestreamUpdated',
      data: JSON.stringify({ livestream: { id: 2, session_title: 'newer title' } }),
    });
    answer(roomInfo({ id: 2, is_live: true, session_title: 'at go-live', viewer_count: 1, thumbnail: { url: WORKING } }));
    await vi.advanceTimersByTimeAsync(0);

    const livestream = useChatStore.getState().chatrooms[0].streamerData.livestream;
    expect(livestream.session_title).toBe('newer title');
    expect(livestream.thumbnail.url).toBe(WORKING);
  });

  it('does not overwrite a thumbnail that arrived while the request was in flight', async () => {
    useChatStore.setState({ chatrooms: [room(null)] });
    let answer;
    kick.getChannelChatroomInfo.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));

    await goLive({ id: 2 });
    await vi.advanceTimersByTimeAsync(5_000);
    useChatStore.getState().setInitialChatroomInfo(ROOM, roomInfo({ id: 2, is_live: true, thumbnail: { url: WORKING } }));
    answer(roomInfo({ id: 2, is_live: true, thumbnail: { url: OLD } }));
    await vi.advanceTimersByTimeAsync(0);

    expect(thumbnail().url).toBe(WORKING);
  });
});

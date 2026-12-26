import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { getUserStvProfile } from '../utils/services/seventv/stvAPI';

vi.mock('axios', () => ({ default: { post: vi.fn() } }));

const image = { url: 'https://cdn.7tv.app/emote/1/1x.webp', mime: 'image/webp', size: 10, scale: 1, width: 28, height: 28, frameCount: 1 };
const gqlItem = (id, alias, defaultName = alias, zeroWidth = false) => ({
  id, alias, addedAt: '2026-01-01T00:00:00Z', addedById: 'actor',
  flags: { zeroWidth }, emote: { id: `emote-${id}`, defaultName, images: [image] },
});
const gqlSet = (id, name, items) => ({ id, name, capacity: 5, emotes: { items } });
const userPayload = (overrides = {}) => ({
  status: 200,
  data: { data: { users: { userByConnection: { id: 'stv-1', personalEmoteSet: null, emoteSets: [], ...overrides } } } },
});
const setsPayload = (sets) => ({ status: 200, data: { data: { emoteSets: { emoteSets: sets } } } });
const calls = () => axios.post.mock.calls.map(([, body]) => body);

beforeEach(() => {
  axios.post.mockReset();
});

describe('getUserStvProfile', () => {
  it('returns null when there is no 7TV account', async () => {
    axios.post.mockResolvedValueOnce({ status: 200, data: { data: { users: { userByConnection: null } } } });
    await expect(getUserStvProfile(9401)).resolves.toBeNull();
  });

  it('keeps the primary personal set and the lightweight index, with no full-emote payloads for other sets', async () => {
    axios.post.mockResolvedValueOnce(userPayload({
      personalEmoteSet: gqlSet('personal', 'Personal', [gqlItem('A', 'peepoWave'), gqlItem('B', 'catNod', 'CatNod', true)]),
      emoteSets: [{ id: 'personal', kind: 'PERSONAL' }, { id: 'channel', kind: 'NORMAL' }],
    }));
    const profile = await getUserStvProfile(9401);
    expect(profile.user_id).toBe('stv-1');
    expect(profile.emoteSets).toHaveLength(1);
    expect(profile.emoteSets[0].type).toBe('personal');
    expect(profile.emoteSets[0].setInfo).toMatchObject({ id: 'personal', name: 'Personal', emote_count: 2, capacity: 5 });
    const [primary, second] = profile.emoteSets[0].emotes;
    expect(primary).toMatchObject({ id: 'A', name: 'peepoWave', alias: null, flags: 0, actor_id: 'actor', owner: null,
      file: { name: 'webp', static_name: 'webp', width: 28, height: 28, frame_count: 1, size: 10, url: image.url } });
    expect(second.alias).toBe('CatNod');
    expect(second.flags).toBe(1);
    expect(axios.post).toHaveBeenCalledTimes(1);
    const { query, variables } = calls()[0];
    expect(query).toContain('personalEmoteSet');
    expect(query).not.toContain('stripeCustomerId');
    expect(variables).toEqual({ platformId: '9401' });
  });

  it('keeps the order 7TV lists the sets in, whichever is the primary one and however extras are returned', async () => {
    axios.post.mockResolvedValueOnce(userPayload({
      personalEmoteSet: gqlSet('b', 'Own', [gqlItem('B', 'same')]),
      emoteSets: ['a', 'b', 'c'].map((id) => ({ id, kind: 'PERSONAL' })),
    })).mockResolvedValueOnce(setsPayload([gqlSet('c', 'C', []), gqlSet('a', 'A', [gqlItem('A', 'same')])]));
    const profile = await getUserStvProfile(9401);
    expect(profile.emoteSets.map((set) => set.setInfo.id)).toEqual(['a', 'b', 'c']);
  });

  it('resolves undefined when 7TV leaves out a granted set', async () => {
    axios.post.mockResolvedValueOnce(userPayload({ emoteSets: ['a', 'b'].map((id) => ({ id, kind: 'PERSONAL' })) }))
      .mockResolvedValueOnce(setsPayload([gqlSet('a', 'A', [])]));
    await expect(getUserStvProfile(9401)).resolves.toBeUndefined();
  });

  it('loads granted personal sets separately in batches of 50', async () => {
    const extraIds = Array.from({ length: 51 }, (_, i) => `extra-${i}`);
    axios.post.mockResolvedValueOnce(userPayload({
      personalEmoteSet: gqlSet('personal', 'Personal', [gqlItem('A', 'primary')]),
      emoteSets: [
        { id: 'personal', kind: 'PERSONAL' },
        { id: 'channel', kind: 'NORMAL' },
        ...extraIds.map((id) => ({ id, kind: 'PERSONAL' })),
        { id: 'extra-0', kind: 'PERSONAL' }, // duplicate index entry must not double-fetch
      ],
    }));
    axios.post.mockImplementation(async (_url, body) => {
      const { variables } = body;
      return setsPayload(variables.ids.map((id) => gqlSet(id, id, [gqlItem(`${id}-emote`, `alias-${id}`)])));
    });

    const profile = await getUserStvProfile(9401);
    expect(axios.post).toHaveBeenCalledTimes(3);
    expect(calls()[1].variables.ids).toEqual(extraIds.slice(0, 50));
    expect(calls()[2].variables.ids).toEqual(['extra-50']);
    expect(profile.emoteSets.map((set) => set.setInfo.id)).toEqual(['personal', ...extraIds]);
    expect(profile.emoteSets.every((set) => set.type === 'personal')).toBe(true);
    expect(profile.emoteSets[1].emotes[0].name).toBe('alias-extra-0');
  });

  it('returns empty sets when the user has no personal set', async () => {
    axios.post.mockResolvedValueOnce(userPayload({ emoteSets: [{ id: 'channel', kind: 'NORMAL' }] }));
    await expect(getUserStvProfile(9401)).resolves.toEqual({ user_id: 'stv-1', emoteSets: [] });
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  it('resolves undefined on request failure so the caller retries', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    axios.post.mockRejectedValueOnce(new Error('network down'));
    await expect(getUserStvProfile(9401)).resolves.toBeUndefined();
    error.mockRestore();
  });

  it('resolves undefined when the extra-set fetch fails instead of keeping partial sets', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    axios.post.mockResolvedValueOnce(userPayload({
      personalEmoteSet: gqlSet('personal', 'Personal', [gqlItem('A', 'primary')]),
      emoteSets: [{ id: 'granted', kind: 'PERSONAL' }],
    }));
    axios.post.mockRejectedValueOnce(new Error('network down'));
    await expect(getUserStvProfile(9401)).resolves.toBeUndefined();
    error.mockRestore();
  });
});

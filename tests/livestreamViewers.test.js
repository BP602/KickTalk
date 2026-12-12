import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('axios', () => ({ default: { get: http.get, post: vi.fn(), delete: vi.fn() } }));

import { getLivestreamViewers } from '../utils/services/kick/kickAPI';

beforeEach(() => {
  http.get.mockReset();
});

describe('livestream viewer count', () => {
  it('asks current-viewers for the livestream id and returns that livestream entry', async () => {
    http.get.mockResolvedValue({
      data: [
        { livestream_id: 2, viewers: 9, show_view_count: true },
        { livestream_id: 143358490, viewers: 50608, show_view_count: true },
      ],
    });

    await expect(getLivestreamViewers(143358490)).resolves.toEqual({ viewers: 50608, showViewCount: true });
    expect(http.get).toHaveBeenCalledWith('https://kick.com/current-viewers', { params: { 'ids[]': 143358490 } });
  });

  it('reports a count the broadcaster hides', async () => {
    http.get.mockResolvedValue({ data: [{ livestream_id: 7, viewers: 12, show_view_count: false }] });

    await expect(getLivestreamViewers(7)).resolves.toEqual({ viewers: 12, showViewCount: false });
  });

  it('resolves to null when Kick does not report the livestream or its count is malformed', async () => {
    http.get.mockResolvedValueOnce({ data: [] });
    await expect(getLivestreamViewers(7)).resolves.toBeNull();
    http.get.mockResolvedValueOnce({ data: [{ livestream_id: 7, viewers: '12' }] });
    await expect(getLivestreamViewers(7)).resolves.toBeNull();
  });

  it('rejects an id that is not a positive integer without a request', async () => {
    for (const id of [undefined, null, 0, -1, 1.5, '7']) {
      await expect(getLivestreamViewers(id)).rejects.toThrow(TypeError);
    }
    expect(http.get).not.toHaveBeenCalled();
  });
});

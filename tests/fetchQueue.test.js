import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import queueChannelFetch from '../utils/fetchQueue.js';

let getChannelInfo;
let recordAPIRequest;
beforeEach(() => {
  getChannelInfo = vi.fn();
  recordAPIRequest = vi.fn();
  vi.stubGlobal('window', { app: { kick: { getChannelInfo }, telemetry: { recordAPIRequest } } });
});
afterEach(() => vi.unstubAllGlobals());

it('resolves the error sentinel without inventing HTTP 500 on rejection', async () => {
  getChannelInfo.mockRejectedValueOnce(new Error('lookup failed'));
  await expect(queueChannelFetch('synthetic-channel')).resolves.toBe('error');
  expect(recordAPIRequest).not.toHaveBeenCalled();
});

it('keeps the default call shape and routes identityOnly without a signal', async () => {
  getChannelInfo.mockResolvedValue({ id: 1 });
  await queueChannelFetch('a');
  await queueChannelFetch('b', { identityOnly: true, signal: new AbortController().signal });
  expect(getChannelInfo).toHaveBeenNthCalledWith(1, 'a');
  expect(getChannelInfo).toHaveBeenNthCalledWith(2, 'b', { identityOnly: true });
});

it('skips aborted pending requests, resolving the error sentinel', async () => {
  let release;
  getChannelInfo.mockImplementationOnce(() => new Promise((r) => { release = r; }));
  getChannelInfo.mockResolvedValue({ id: 2 });
  const controller = new AbortController();
  const first = queueChannelFetch('first');
  const pending = queueChannelFetch('second', { identityOnly: true, signal: controller.signal });
  controller.abort();
  await expect(pending).resolves.toBe('error');
  release({ id: 1 });
  await expect(first).resolves.toEqual({ id: 1 });
  expect(getChannelInfo).toHaveBeenCalledTimes(1);
});

it('resolves error for an already-aborted signal and removes listeners after dispatch', async () => {
  const aborted = new AbortController();
  aborted.abort();
  await expect(queueChannelFetch('x', { signal: aborted.signal })).resolves.toBe('error');
  expect(getChannelInfo).not.toHaveBeenCalled();

  getChannelInfo.mockResolvedValue({ id: 3 });
  const signal = new AbortController().signal;
  const add = vi.spyOn(signal, 'addEventListener');
  const remove = vi.spyOn(signal, 'removeEventListener');
  await queueChannelFetch('y', { signal });
  expect(add).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
});

it('preserves a statusless body without inventing HTTP 200', async () => {
  const body = { id: 501 };
  getChannelInfo.mockResolvedValueOnce(body);
  await expect(queueChannelFetch('synthetic-channel')).resolves.toBe(body);
  expect(recordAPIRequest).not.toHaveBeenCalled();
});

it.each([
  { status: 201 },
  { data: { status: { code: 503 } } },
  { status: { code: 404 } },
])('does not mistake a body-carried code for HTTP transport status in %j', async (body) => {
  getChannelInfo.mockResolvedValueOnce(body);
  await expect(queueChannelFetch('synthetic-channel')).resolves.toBe(body);
  expect(recordAPIRequest).not.toHaveBeenCalled();
});

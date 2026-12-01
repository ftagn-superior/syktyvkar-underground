import { afterEach, expect, it, vi } from 'vitest';
import { validateBusNetwork } from '@su/contracts';
import ringBlock from '../../../../content/worlds/ring-block/bus-network/network.json';
import { createBusNetworkLoader } from './world-interactions';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['network error', () => Promise.reject(new TypeError('offline'))],
  ['HTTP error', async () => new Response(null, { status: 503 })],
] as const)('loads the same transit network after a %s', async (_label, fail) => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const download = vi
    .fn()
    .mockImplementationOnce(fail)
    .mockImplementation(async () => Response.json(ringBlock));
  vi.stubGlobal('fetch', download);
  const load = createBusNetworkLoader();
  expect(load('ring-block')).toBeUndefined();
  expect(load('ring-block')).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(load('ring-block')).toBeUndefined();
  expect(download).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5000);
  load('ring-block');
  await vi.advanceTimersByTimeAsync(0);
  expect(load('ring-block')).toEqual(validateBusNetwork(ringBlock));
  expect(download).toHaveBeenCalledTimes(2);
});

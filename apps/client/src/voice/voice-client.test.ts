import type { GameAudio } from '../audio/game-audio';
import { describe, expect, it, vi } from 'vitest';
import { VoiceClient } from './voice-client';

function pendingReceiver() {
  const client = new VoiceClient(vi.fn(), {} as GameAudio, vi.fn(), vi.fn(), true, vi.fn());
  const getStats = vi.fn(() => new Promise<RTCStatsReport>(() => {}));
  Object.assign(client, { ready: true, recv: { getStats, close: vi.fn() } });
  return { client, getStats };
}

describe('voice diagnostics during ICE shutdown', () => {
  it('releases all readers on room close even when the browser never settles getStats', async () => {
    const { client, getStats } = pendingReceiver();
    const reads = [client.stats(), client.stats()];
    client.close();
    for (const result of await Promise.all(reads)) {
      expect(result).toMatchObject({ ready: false, on: false, tracks: [] });
    }
    await client.stats();
    expect(getStats).toHaveBeenCalledTimes(1);
  });

  it('bounds diagnostics for a stalled live transport without queuing more native reads', async () => {
    vi.useFakeTimers();
    const { client, getStats } = pendingReceiver();
    try {
      const first = expect(client.stats()).rejects.toThrow('VOICE_STATS_TIMEOUT');
      await vi.advanceTimersByTimeAsync(2000);
      await first;
      await expect(client.stats()).rejects.toThrow('VOICE_STATS_TIMEOUT');
      expect(getStats).toHaveBeenCalledTimes(1);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });
});

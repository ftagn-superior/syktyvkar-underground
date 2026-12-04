import { describe, it, expect, vi } from 'vitest';
import type { types as rtc } from 'mediasoup';
import { VOICE_RANGE, type VoiceAccess, type VoiceEvent, type VoiceRequest } from '@su/contracts';
import { VoiceRoom } from './voice-room.js';
import { publishDenial } from './policy.js';
import { readVoiceConfig } from './config.js';
import type { PlayerSession } from '../room/session.js';

const drain = () => new Promise<void>((ok) => setImmediate(ok));
function fixture() {
  let visible = true,
    muted = false,
    x = 3,
    y = 0,
    transportId = 0;
  const events: VoiceEvent[] = [];
  const producer = {
    id: 'p',
    closed: false,
    paused: true,
    close() {
      this.closed = true;
    },
    async resume() {
      this.paused = false;
    },
    async pause() {
      this.paused = true;
    },
  };
  const consumer = {
    id: 'c',
    closed: false,
    paused: true,
    producerPaused: false,
    on: vi.fn(),
    close() {
      this.closed = true;
    },
    resume: vi.fn(async () => {
      consumer.paused = false;
    }),
    pause: vi.fn(async () => {
      consumer.paused = true;
    }),
  };
  const consume = vi.fn(async () => consumer),
    produce = vi.fn(async () => producer);
  const createTransport = async () =>
    ({
      id: String(++transportId),
      consume,
      produce,
      close: vi.fn(),
    }) as unknown as rtc.WebRtcTransport;
  const room = new VoiceRoom(
    { available: true, createTransport, iceServers: () => [] },
    {
      player: (id) => ({
        entityId: 'player-' + id,
        x: id === 'a' ? x : 0,
        y: id === 'a' ? y : 0,
        z: 0,
      }),
      visible: () => visible,
      access: (id): VoiceAccess =>
        id === 'g'
          ? { available: true, canPublish: false, reason: 'AUTH_REQUIRED' }
          : { available: true, canPublish: !muted, reason: muted ? 'VOICE_MUTED' : undefined },
      send: (_id, e) => events.push(e),
      active: vi.fn(),
    },
  );
  const req = (id: string, message: Omit<VoiceRequest, 'reqId'> & Record<string, unknown>) =>
    room.request(id, { reqId: 1, ...message } as VoiceRequest);
  const publication = {
    type: 'produce',
    kind: 'audio',
    rtpParameters: { codecs: [{ mimeType: 'audio/opus' }] },
    transportId: '2',
  } as const;
  const join = async () => {
    for (const id of ['g', 'a']) await req(id, { type: 'voiceJoin' });
    await req('g', { type: 'createTransport', direction: 'recv', rtpCapabilities: {} });
    await req('a', { type: 'createTransport', direction: 'send' });
  };
  return {
    room,
    req,
    join,
    publication,
    consumer,
    producer,
    events,
    consume,
    produce,
    visible: (v: boolean) => {
      visible = v;
    },
    position: (dx: number, dy = 0) => {
      x = dx;
      y = dy;
    },
    mute: () => {
      muted = true;
      room.permissionsChanged('a');
    },
  };
}
describe('authoritative voice', () => {
  it('creates paused off the tick, uses actual visibility, hysteresis and readiness, then expires the link', async () => {
    const f = fixture();
    await f.join();
    await f.req('a', f.publication);
    f.room.refresh();
    expect(f.consume).not.toHaveBeenCalled();
    await drain();
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: 'consumerNew', speakerEntityId: 'player-a' }),
    );
    expect(f.consumer.paused).toBe(true);
    await f.req('g', { type: 'consumerReady', consumerId: 'c' });
    await drain();
    expect(f.consumer.paused).toBe(false);
    for (const [d, paused] of [
      [VOICE_RANGE.leave, false],
      [VOICE_RANGE.leave + 0.01, true],
      [VOICE_RANGE.enter + 10, true],
      [VOICE_RANGE.enter, false],
    ] as const) {
      f.position(d);
      f.room.refresh();
      await drain();
      expect(f.consumer.paused).toBe(paused);
    }
    const switches = f.room.diagnostics().switches;
    for (const d of [480, 495, 471, 499]) {
      f.position(d);
      f.room.refresh();
      await drain();
      expect(f.room.diagnostics().switches).toBe(switches);
      expect(f.consumer.paused).toBe(false);
    }
    f.visible(false);
    f.room.refresh(1000);
    await drain();
    expect(f.consumer.paused).toBe(true);
    f.room.refresh(30999);
    await drain();
    expect(f.consumer.closed).toBe(false);
    f.room.refresh(31000);
    await drain();
    expect(f.consumer.closed).toBe(true);
    expect(f.room.diagnostics().deliveringNotVisible).toBe(0);
  });
  it('closes a producer that finishes after mute; leaves incoming transport usable', async () => {
    const f = fixture();
    await f.join();
    let finish!: () => void;
    f.produce.mockImplementationOnce(
      () =>
        new Promise((ok) => {
          finish = () => ok(f.producer);
        }),
    );
    const pending = f.req('a', f.publication);
    await drain();
    f.mute();
    finish();
    await expect(pending).rejects.toThrow('VOICE_MUTED');
    expect(f.producer.closed).toBe(true);
    expect(f.room.diagnostics()).toMatchObject({ participants: 2, producers: 0 });
    await expect(
      f.req('a', { type: 'createTransport', direction: 'recv', rtpCapabilities: {} }),
    ).resolves.toMatchObject({ type: 'transport' });
  });
  it('rejects guest publication and send transport and resets history on a new join', async () => {
    const f = fixture();
    await f.join();
    await expect(f.req('g', f.publication)).rejects.toThrow('AUTH_REQUIRED');
    await expect(f.req('g', { type: 'createTransport', direction: 'send' })).rejects.toThrow(
      'AUTH_REQUIRED',
    );
    await f.req('a', f.publication);
    f.room.refresh();
    await drain();
    f.position(480);
    f.room.refresh();
    await f.req('g', { type: 'voiceLeave' });
    f.events.length = 0;
    await f.req('g', { type: 'voiceJoin' });
    await f.req('g', { type: 'createTransport', direction: 'recv', rtpCapabilities: {} });
    f.room.refresh();
    await drain();
    expect(f.room.diagnostics().consumers).toBe(0);
    expect(f.events.some((e) => e.type === 'consumerNew')).toBe(false);
    f.position(VOICE_RANGE.enter, 10);
    f.room.refresh();
    await drain();
    expect(f.consume).toHaveBeenCalledTimes(1); // The original, pre-reconnect consumer.
    f.position(VOICE_RANGE.enter);
    f.consume.mockResolvedValueOnce({ ...f.consumer, closed: false, id: 'rejoined' });
    f.room.refresh();
    await drain();
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: 'consumerNew', consumerId: 'rejoined' }),
    );
  });
  it('discards a late paused consumer when the speaker has left the view', async () => {
    const f = fixture();
    await f.join();
    await f.req('a', f.publication);
    let finish!: () => void;
    f.consume.mockImplementationOnce(
      () =>
        new Promise((ok) => {
          finish = () => ok(f.consumer);
        }),
    );
    f.room.refresh();
    await drain();
    f.visible(false);
    f.room.refresh();
    finish();
    await drain();
    expect(f.consumer.closed).toBe(true);
    expect(f.events.some((e) => e.type === 'consumerNew')).toBe(false);
    expect(f.consumer.resume).not.toHaveBeenCalled();
  });
  it('rechecks StateView before native work even if removal falls between patches', async () => {
    const f = fixture();
    await f.join();
    await f.req('a', f.publication);
    f.room.refresh();
    f.visible(false);
    await drain();
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.room.diagnostics().deliveringNotVisible).toBe(0);
    f.visible(true);
    f.room.refresh();
    await drain();
    expect(f.consume).toHaveBeenCalledOnce();
  });
  it('defers preparation teardown beyond the game step and preserves a replacement participant', async () => {
    const f = fixture();
    await f.join();
    await f.req('a', f.publication);
    f.room.prepareArea('a');
    expect(f.producer.closed).toBe(false);
    await drain();
    expect(f.producer.closed).toBe(true);
    await f.req('a', { type: 'voiceJoin' });
    f.room.prepareArea('a');
    await f.req('a', { type: 'voiceJoin' });
    await drain();
    expect(f.room.diagnostics().participants).toBe(2);
  });
  it('limits requests across repeated joins', async () => {
    const f = fixture();
    for (let n = 0; n < 30; n++) await f.req('g', { type: 'voiceJoin' });
    await expect(f.req('g', { type: 'voiceJoin' })).rejects.toThrow('RATE_LIMITED');
  });
  it('checks world, account, expiry, revocation and account mute', () => {
    const s = { connected: true } as PlayerSession;
    expect(publishDenial(s, false, false)).toBe('WORLD_NOT_READY');
    expect(publishDenial(s, true, false)).toBe('AUTH_REQUIRED');
    s.auth = { expiresAt: 100, voiceMuted: false } as PlayerSession['auth'];
    expect(publishDenial(s, true, false, 100)).toBe('AUTH_EXPIRED');
    expect(publishDenial(s, true, true, 50)).toBe('AUTH_EXPIRED');
    expect(publishDenial(s, true, false, 50)).toBeUndefined();
    s.auth!.voiceMuted = true;
    expect(publishDenial(s, true, false, 50)).toBe('VOICE_MUTED');
  });
  it('validates listener, toggle, port and paired TURN settings before startup', () => {
    expect(readVoiceConfig({})).toMatchObject({ enabled: false, ip: '127.0.0.1', port: 40000 });
    for (const env of [
      { VOICE_RTC_LISTEN_IP: '0.0.0.0' },
      { VOICE_ANNOUNCED_ADDRESS: '0.0.0.0' },
      { VOICE_ANNOUNCED_ADDRESS: 'invalid' },
      { SU_VOICE_ENABLED: 'yes' },
      { VOICE_RTC_PORT: '0' },
      { TURN_URLS: 'turn:relay' },
    ])
      expect(() => readVoiceConfig(env)).toThrow();
  });
});

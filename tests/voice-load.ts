import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createGameServer } from './helpers/game-server.js';
import { readVoiceConfig } from '../apps/server/src/voice/config.js';
import { startLoad } from '../tools/load-test/src/runner.js';

if (!process.env.SU_TEST_DATABASE_URL)
  throw Error('Set SU_TEST_DATABASE_URL to a disposable database');
for (const enabled of [false, true]) {
  const app = await createGameServer({
    port: 0,
    testDiagnostics: true,
    voice: readVoiceConfig({ ...process.env, SU_VOICE_ENABLED: String(enabled) }),
  });
  try {
    assert.equal(app.media.available, enabled);
    const bots = await startLoad({ url: app.url, clients: 8, scenario: 'crowd' });
    try {
      for (let i = 0; i < 60; i++) {
        await delay(1000);
        await bots.sample();
      }
      const report = bots.report(),
        d = app.room.diagnostics();
      console.log(
        JSON.stringify({
          enabled,
          clients: report.clients,
          seconds: report.durationSeconds,
          errors: report.errors,
          stepP95Ms: d.stepP95Ms,
          voice: d.voice,
          worker: await app.media.resourceUsage(),
        }),
      );
      assert.equal(report.result, 'passed');
      assert.ok(d.stepP95Ms <= 8);
      assert.ok(d.voice.voiceSelectionTime.p95Ms < 0.2);
      assert.equal(d.voice.deliveringNotVisible, 0);
    } finally {
      await bots.stop();
    }
  } finally {
    await app.close();
  }
}

// Exercise the exact selection loop with 20 active publications. The game admission limit
// stays at eight. Native RTP CPU, the network and mixed traffic on the VPS are separate tests.
async function measureSelection(count: number) {
  const { VoiceRoom } = await import('../apps/server/src/voice/voice-room.js');
  const keys = Array.from({ length: count }, (_, i) => 'p' + i);
  const positions = new Map(
    keys.map((id, i) => [id, { entityId: id, x: i % 5, y: 1, z: Math.floor(i / 5) }]),
  );
  let seq = 0;
  const ready: { id: string; consumerId: string }[] = [];
  const media = {
    available: true,
    iceServers: () => [],
    async createTransport() {
      const id = String(++seq);
      return {
        id,
        close() {},
        async produce() {
          return { id, paused: false, close() {} };
        },
        async consume() {
          return {
            id: String(++seq),
            paused: true,
            closed: false,
            producerPaused: false,
            on() {},
            close() {
              this.closed = true;
            },
            async pause() {
              this.paused = true;
            },
            async resume() {
              this.paused = false;
            },
          };
        },
      } as unknown as Awaited<
        ReturnType<import('../apps/server/src/voice/media.js').MediaPort['createTransport']>
      >;
    },
  };
  const room = new VoiceRoom(media, {
    player: (id) => positions.get(id),
    visible: () => true,
    access: () => ({ available: true, canPublish: true }),
    active() {},
    send(id, e) {
      if (e.type === 'consumerNew') ready.push({ id, consumerId: e.consumerId });
    },
  });
  try {
    for (const id of keys) {
      await room.request(id, { type: 'voiceJoin', reqId: 1 });
      await room.request(id, {
        type: 'createTransport',
        direction: 'recv',
        rtpCapabilities: {},
        reqId: 2,
      });
      const t = await room.request(id, { type: 'createTransport', direction: 'send', reqId: 3 });
      assert(t.type === 'transport');
      await room.request(id, {
        type: 'produce',
        kind: 'audio',
        rtpParameters: { codecs: [{ mimeType: 'audio/opus' }] },
        transportId: t.id,
        reqId: 4,
      });
    }
    room.refresh();
    await new Promise<void>((ok) => setImmediate(ok));
    for (const { id, consumerId } of ready)
      await room.request(id, { type: 'consumerReady', consumerId, reqId: ++seq });
    await new Promise<void>((ok) => setImmediate(ok));
    assert.equal(room.diagnostics().delivering, count * (count - 1));
    const times = [];
    for (let i = 0; i < 1200; i++) {
      const p = positions.get(keys[i % count])!;
      p.y = 1 + (i % 9) / 10;
      const start = performance.now();
      room.refresh();
      times.push(performance.now() - start);
    }
    const p95 = times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)];
    console.log(
      JSON.stringify({
        selectionOnly: true,
        participants: count,
        directedPairs: ready.length,
        samples: times.length,
        p95Ms: p95,
      }),
    );
    assert.ok(p95 < 0.2);
  } finally {
    room.close();
  }
}
await measureSelection(20);

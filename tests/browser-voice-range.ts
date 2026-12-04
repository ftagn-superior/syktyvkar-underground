import assert from 'node:assert/strict';
import type { WebSocketClient } from '@colyseus/ws-transport';
import type { Page } from 'playwright';
import { VOICE_RANGE, voiceGain, type Vec3 } from '../packages/contracts/src/index.js';
import type { WorldRoom } from '../apps/server/src/world-room.js';
import { mode, playing, samples, sid, sound, until, voice, wait } from './helpers/voice-browser.js';

const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export async function checkVoiceRange(
  room: WorldRoom,
  a: Page,
  b: Page,
  g: Page,
  metric: (label: string, value: number, limit: number) => void,
) {
  const [ai, bi, gi] = await Promise.all([sid(a), sid(b), sid(g)]);
  const player = (id: string) => room.state.players.get(id)!;
  const speaker = player(ai).entityId;
  const world = room['world'];
  const visible = () => room['interest'].isVisible(gi, speaker);
  const switches = () => room.diagnostics().voice.switches;
  const sample = () => samples(g, speaker);
  const track = async () => {
    const t = await sample();
    assert(t, 'expected a guest receive track');
    return t;
  };
  for (const p of [a, b, g])
    await until(
      () => voice(p),
      (s) => s.ready,
      'receive transport',
    );
  const joined = (await voice(g)).joinedAt;
  const anchor = world.findGroundSpawn([{ x: 4, z: 4 }], speaker);
  assert(anchor && world.respawnPlayerAtPosition(speaker, anchor), 'speaker needs clear ground');
  await until(
    () => distance(player(ai), anchor),
    (d) => d < 0.2,
    'server speaker position',
  );

  function measured(id: string, target: number) {
    const d = distance(player(ai), player(id));
    assert(Math.abs(d - target) <= 1, `server distance ${d} m, requested ${target} m`);
    if (target === VOICE_RANGE.enter || target === VOICE_RANGE.leave)
      assert(d <= target, `server distance ${d} outside the intended side of ${target} m`);
    return d;
  }
  async function place(id: string, target: number) {
    const origin = player(ai),
      entity = player(id).entityId;
    // Allow headroom for ground height and float physics at the two inclusive thresholds.
    // The exact inclusions are asserted with authoritative, fixed coordinates in unit tests.
    const radius =
      target === VOICE_RANGE.enter || target === VOICE_RANGE.leave ? target - 0.35 : target;
    for (const dz of [0, 6, -6, 12, -12]) {
      if (Math.abs(dz) > radius) continue;
      const dx = Math.sqrt(radius ** 2 - dz ** 2) * (id === bi ? -1 : 1);
      const p = world.findGroundSpawn([{ x: origin.x + dx, z: origin.z + dz }], entity);
      if (!p || Math.abs(distance(origin, p) - radius) > 0.25) continue;
      const at = Date.now();
      if (!world.respawnPlayerAtPosition(entity, p)) continue;
      await until(
        () => distance(player(id), p),
        (d) => d < 0.2,
        'server placement ' + target,
      );
      measured(id, target);
      return at;
    }
    throw Error('No clear ground at ' + target + ' m');
  }
  async function settle(target: number) {
    await place(gi, target);
    await wait(650);
    return measured(gi, target);
  }
  async function noTrackForOneSecond() {
    const start = Date.now();
    do {
      assert.equal(await sample(), undefined, 'no consumer in the holding band after a fresh join');
      await wait(50);
    } while (Date.now() - start < 1000);
  }

  await place(bi, 3);
  const near = await settle(3);
  await mode(a, 'toggle');
  await a.keyboard.press('c');
  await Promise.all([sound(g, speaker), sound(b, speaker)]);
  await wait(650);
  const first = await track();
  const baseline = first.db;
  assert(baseline !== null && baseline > -40, 'R1 reference tone');
  console.log(`R1 ${near.toFixed(2)} m, ${baseline.toFixed(1)} dBFS`);
  let monitoring = true,
    maxGap = 0,
    intervals = 0;
  const monitor = (async () => {
    let last = (await samples(b, speaker))!.lastPacketAt;
    while (monitoring) {
      await wait(30);
      const t = await samples(b, speaker);
      assert(t?.delivering, 'stationary listener continuously receives the speaker');
      if (t.lastPacketAt > last) {
        maxGap = Math.max(maxGap, t.lastPacketAt - last);
        intervals++;
        last = t.lastPacketAt;
      }
    }
    maxGap = Math.max(maxGap, Date.now() - last);
  })().catch((error: Error) => error);
  try {
    let previousPackets = first.packets;
    const activeAt = async (target: number) => {
      const actual = await settle(target);
      const t = await track();
      assert(t.delivering && t.packets > previousPackets, 'RTP must advance at ' + actual);
      assert(
        t.distance !== undefined && Math.abs(t.distance - actual) <= 1,
        `client debug distance ${t.distance}, server ${actual}`,
      );
      previousPackets = t.packets;
      return { t, actual };
    };
    let lastDb = baseline;
    for (const target of [100, 225, 300, 400]) {
      const { t, actual } = await activeAt(target);
      assert(t.db !== null && t.db < lastDb, 'level falls at ' + actual);
      const delta = t.db - baseline;
      const expected = 20 * Math.log10(voiceGain(actual) / voiceGain(near));
      console.log(
        `R2–R3 ${actual.toFixed(2)} m: ${delta.toFixed(1)} dB vs ${expected.toFixed(1)} dB`,
      );
      if (target === 400) assert(delta <= -30, 'R3 distant tone');
      else assert(Math.abs(delta - expected) <= 3, 'R2 attenuation at ' + actual);
      if (target === 225) {
        const label = `${speaker} · ${actual.toFixed(0)} м · ${(20 * Math.log10(t.gain)).toFixed(0)} dB · RTT`;
        await g.locator('#voice-debug').filter({ hasText: label }).waitFor();
      }
      lastDb = t.db;
    }
    for (const d of [460, 490]) {
      const { t } = await activeAt(d);
      assert(t.db !== null && t.db < -60, 'R4 silent pre-roll at ' + d);
    }
    const before = switches();
    for (const d of [480, 495, 471, 499, 485, 496, 498, 500]) {
      await activeAt(d);
      assert.equal(switches(), before, 'R5 holding band at ' + d);
    }

    const heldAt = measured(gi, 500);
    const outside = await place(gi, 502);
    console.log(`R6 cutoff step ${heldAt.toFixed(2)} → ${measured(gi, 502).toFixed(2)} m`);
    // Firefox can timestamp packet growth at observation time. Keep sampling during settling.
    let paused;
    do {
      paused = await track();
      await wait(30);
    } while (Date.now() - outside < 650);
    assert.equal(paused.delivering, false);
    await wait(550);
    const quiet = await track();
    assert.equal(quiet.packets, paused.packets, 'R6 stable outside for 550 ms');
    assert(quiet.lastPacketAt > 0);
    metric('R6 last packet after crossing', Math.max(0, quiet.lastPacketAt - outside), 500);
    assert.equal(switches(), before + 1);
    for (const d of [480, 472]) {
      await settle(d);
      const held = await track();
      assert.equal(held.delivering, false);
      assert.equal(held.packets, quiet.packets, 'R7 silent holding band');
      assert.equal(switches(), before + 1);
    }
    const inside = await place(gi, 470);
    const resumed = await until(track, (t) => t.delivering && t.packets > quiet.packets, 'R8 RTP');
    metric('R8 first resumed packet', Date.now() - inside, 500);
    console.log(`R8 resumed at ${measured(gi, 470).toFixed(2)} m`);
    assert.equal(resumed.consumerId, first.consumerId, 'R8 resumes the same consumer');
    assert.equal(switches(), before + 2);
    await wait(650);

    const distant = await place(gi, 600);
    await wait(650);
    assert(visible(), 'R9 still in the StateView at 600 m');
    assert.equal((await track()).delivering, false);
    await settle(820);
    assert.equal(visible(), false, 'R9 outside the StateView at 820 m');
    await until(sample, (t) => !t, 'R9 consumer expires', distant + 31_000 - Date.now());
    await settle(490);
    assert(visible(), 'R10 visible again');
    await noTrackForOneSecond();
    const reentry = await place(gi, 470);
    const created = await until(
      sample,
      (t) => !!t?.delivering && t.packets > 0,
      'R10 new consumer',
    );
    assert.notEqual(created!.consumerId, first.consumerId);
    await wait(650);
    await place(gi, 3);
    const audible = await sound(g, speaker);
    metric('R10 sound after re-entry', Date.now() - reentry, 3000);
    console.log(`R10 near tone ${audible!.db!.toFixed(1)} dBFS`);
    await wait(650);

    await settle(480);
    assert((await track()).delivering, 'R11 established stream before disconnect');
    assert.equal((await voice(g)).joinedAt, joined, 'movement kept the guest voice session');
    await g.context().setOffline(true);
    (room.clients.getById(gi)! as WebSocketClient).ref.terminate();
    await until(
      () => room.diagnostics().voice.participants,
      (n) => n === 2,
      'R11 guest dropped',
    );
    await wait(5000);
    await g.context().setOffline(false);
    await playing(g);
    const restored = await until(
      () => voice(g),
      (s) => s.ready && s.joinedAt !== joined,
      'R11 fresh voice session',
    );
    measured(gi, 480);
    assert(visible(), 'R11 visible on reconnect');
    await noTrackForOneSecond();
    const entry = await place(gi, 470);
    await until(sample, (t) => !!t?.delivering && t.packets > 0, 'R11 first packet');
    metric('R11 first packet after reconnect and entry', Date.now() - entry, 500);
    await wait(650);
    assert.equal((await voice(g)).joinedAt, restored.joinedAt);
    assert.equal(room.diagnostics().voice.deliveringNotVisible, 0);
  } finally {
    monitoring = false;
    const error = await monitor;
    if (error) throw error;
  }
  assert(intervals > 0, 'stationary RTP observations');
  metric('R1–R11 stationary listener maximum sampled packet gap', maxGap, 200);
}

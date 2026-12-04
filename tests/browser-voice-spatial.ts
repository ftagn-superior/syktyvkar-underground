import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { WorldRoom } from '../apps/server/src/world-room';
import { voiceGain } from '../packages/contracts/src/voice';
import { mode, samples, sid, sound, until, wait, voice } from './helpers/voice-browser';

type Track = NonNullable<Awaited<ReturnType<typeof samples>>>;
type Pose = { angle?: number; pitch?: number; firstPerson?: boolean };
const angleError = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
const balance = (t: Track) => t.rightDb! - t.leftDb!;
const powerDb = (t: Track) =>
  10 * Math.log10((10 ** (t.leftDb! / 10) + 10 ** (t.rightDb! / 10)) / 2);
const camera = (p: Page, pose: Pose) =>
  p.evaluate((pose) => (window as any).__SU_DEBUG__.camera(pose), pose);
const toggle = (p: Page) =>
  p.locator('#audio-spatial-voice').evaluate((el) => (el as HTMLInputElement).click());

export async function checkVoiceSpatial(
  room: WorldRoom,
  listener: Page,
  speaker: Page,
  addSpeaker: (frequency: number) => Promise<Page>,
  addListener: (fixture: {
    noEngine?: boolean;
    noPanner?: boolean;
    playback?: 'element';
  }) => Promise<Page>,
) {
  const world = room['world'];
  const entity = async (p: Page) => room.state.players.get(await sid(p))!.entityId;
  const own = await entity(listener),
    who = await entity(speaker);
  const player = (id: string) => world.getPlayerState(id)!;
  // The streaming-lab routes meet here on flat ground.
  const center = { x: -4, z: -4 };
  async function place(id: string, dx: number, dz: number) {
    await until(() => world.getPlayerState(id), Boolean, 'character spawned');
    const x = center.x + dx,
      z = center.z + dz;
    const at = world.findGroundSpawn([{ x, z }], id);
    assert(
      at && Math.hypot(at.x - x, at.z - z) < 0.1 && world.respawnPlayerAtPosition(id, at),
      'clear ground at ' + [x, z],
    );
    await until(
      () => player(id).position,
      (v) => Math.hypot(v.x - x, v.z - z) < 0.12,
      'server placement',
    );
  }
  async function publish(p: Page, id: string) {
    await until(
      () => voice(p),
      (s) => s.ready && s.access.canPublish,
      'publisher ready',
    );
    const { x, z } = player(id).position;
    await p.waitForFunction(
      ({ x, z }) => {
        const debug = (window as any).__SU_DEBUG__;
        const state = debug.snapshot(),
          pos = debug.audio().listener;
        return (
          state.connection === 'playing' &&
          !state.stalled &&
          !state.waitReason &&
          pos &&
          Math.hypot(pos.x - x, pos.z - z) < 0.3
        );
      },
      { x, z },
    );
    await mode(p, 'toggle');
    await p.locator('#world').click({ position: { x: 300, y: 260 } });
    await p.keyboard.press('c');
    await until(
      () => voice(p),
      (s) => s.state === 'on',
      'speaker publishing',
    );
  }
  async function read(id = who) {
    const t = await samples(listener, id);
    assert(t && t.leftDb !== null && t.rightDb !== null && t.packets > 0, 'live metered RTP');
    return t;
  }
  async function at(degrees: number, tolerance = 1) {
    await wait(220); // native HRTF crossfade, Opus jitter buffer and meter window
    return until(
      read,
      (t) => {
        if (
          t.mode !== 'spatial' ||
          t.azimuthDeg === undefined ||
          angleError(t.azimuthDeg, degrees) > tolerance ||
          powerDb(t) < -65
        )
          return false;
        if (Math.abs(degrees) === 90) return Math.sign(balance(t)) === Math.sign(degrees);
        return Math.abs(balance(t)) <= 1;
      },
      'azimuth and ears ' + degrees,
    );
  }

  await place(who, 0, -5);
  await place(own, 0, 0);
  for (const p of [speaker, listener])
    await until(
      () => voice(p),
      (s) => s.ready,
      'receive transport',
    );
  await camera(listener, { angle: Math.PI / 2 });
  await publish(speaker, who);
  try {
    await sound(listener, who);
  } catch (e) {
    console.error(
      'First spatial track',
      room.diagnostics().voice,
      player(own).position,
      player(who).position,
      await voice(listener),
      await voice(speaker),
    );
    throw e;
  }
  const front = await at(0);
  assert(Math.abs(balance(front)) <= 1);
  await camera(listener, { angle: Math.PI });
  assert(balance(await at(-90)) < 0, 'quarter turn moves front source left');
  await camera(listener, { angle: -Math.PI / 2 });
  assert(Math.abs(balance(await at(180))) <= 1);
  await camera(listener, { angle: 0 });
  assert(balance(await at(90)) > 0);
  await camera(listener, { angle: Math.PI / 2 });

  const headings = [];
  for (const key of ['w', 's']) {
    await listener.keyboard.down(key);
    await wait(180);
    await listener.keyboard.up(key);
    await until(
      () => player(own).velocity,
      (v) => Math.hypot(v.x, v.z) < 0.01,
      'avatar stationary',
    );
    headings.push(player(own).rotation);
    await place(own, 0, 0);
    const t = await at(0);
    assert(Math.abs(balance(t) - balance(front)) <= 1);
  }
  assert(
    Math.abs(headings[0].y * headings[1].y + headings[0].w * headings[1].w) < 0.2,
    'avatar actually reversed heading',
  );
  for (const firstPerson of [false, true]) {
    for (const pitch of [-Math.PI / 2, Math.PI / 2]) {
      await camera(listener, { firstPerson, pitch });
      assert(Math.abs(balance(await at(0)) - balance(front)) <= 1);
    }
  }
  await camera(listener, { firstPerson: false, pitch: 0.5 });
  const beforeSwitch = powerDb(await at(0));
  let maxSwitchTreble = -Infinity;
  let maxSwitchLevel = 0,
    maxSwitchAngle = 0;
  for (let i = 0; i < 20; i++) {
    const transient = await listener.evaluate(
      async (firstPerson) => {
        const debug = (window as any).__SU_DEBUG__,
          output = (window as any).voiceOutput;
        debug.camera({ firstPerson });
        const end = performance.now() + 180;
        let highest = -Infinity;
        do {
          await new Promise(requestAnimationFrame);
          highest = Math.max(highest, Math.max(...output('treble')) - Math.max(...output(300)));
        } while (performance.now() < end);
        return highest;
      },
      i % 2 === 0,
    );
    maxSwitchTreble = Math.max(maxSwitchTreble, transient);
    const t = await at(0, 2);
    maxSwitchAngle = Math.max(maxSwitchAngle, angleError(t.azimuthDeg!, 0));
    maxSwitchLevel = Math.max(maxSwitchLevel, Math.abs(powerDb(t) - beforeSwitch));
    assert(
      Math.abs(powerDb(t) - beforeSwitch) <= 0.5,
      'camera mode ' + i + ': ' + powerDb(t) + ' dB vs ' + beforeSwitch,
    );
  }
  assert(
    maxSwitchTreble < -40,
    'high-frequency transient during view switches: ' + maxSwitchTreble + ' dB',
  );
  const lens = await listener.evaluate(
    () => (window as any).__SU_DEBUG__.report().rendering.camera,
  );
  const boom = Math.hypot(lens.position.x - lens.target.x, lens.position.z - lens.target.z);
  assert(boom > 2 && boom < 444);
  for (const z of [3, boom - 1, boom + 1]) {
    await place(who, 0, z);
    assert(Math.abs(balance(await at(180))) <= 1, 'behind avatar across camera');
  }
  console.log('Spatial: avatar yaw, both pitch limits, collinear camera and 20 mode changes', {
    maxSwitchAngle,
    maxSwitchLevel,
    maxSwitchTreble,
  });

  await camera(speaker, { angle: Math.PI / 2 });
  for (const offset of [2, 0.5, 0]) {
    await place(who, offset, 3);
    await place(own, 0, 0);
    await wait(350);
    const capture = listener.evaluate(
      async ({ who }) => {
        const result: {
          angle: number;
          balance: number;
          left: number;
          right: number;
          distance: number;
        }[] = [];
        const end = performance.now() + 2300;
        do {
          await new Promise(requestAnimationFrame);
          const t = (await (window as any).__SU_DEBUG__.voice()).tracks.find(
            (t: { speaker: string }) => t.speaker === who,
          );
          if (t?.azimuthDeg !== undefined)
            result.push({
              angle: t.azimuthDeg,
              balance: t.rightDb - t.leftDb,
              left: t.leftDb,
              right: t.rightDb,
              distance: t.horizontalDistance,
            });
        } while (performance.now() < end);
        return result;
      },
      { who },
    );
    if (offset < 0.7) {
      // Grounded capsules collide at ~0.7 m. Project a genuine airborne crossing onto XZ.
      const state = player(who);
      world['world'].restoreCharacter({
        ...state,
        revision: state.revision + 1,
        grounded: false,
        position: { ...state.position, y: state.position.y + 10 },
      });
    }
    await speaker.keyboard.down('w');
    let trace;
    try {
      trace = await capture;
    } finally {
      await speaker.keyboard.up('w');
      await until(
        () => player(who).velocity,
        (v) => Math.hypot(v.x, v.z) < 0.01,
        'end of speaker pass',
      );
    }
    const minDistance = Math.min(...trace.map((t) => t.distance));
    let changes = 0,
      step = 0;
    for (let i = 1; i < trace.length; i++) {
      if (Math.abs(trace[i].angle) > 90 !== Math.abs(trace[i - 1].angle) > 90) changes++;
      for (const key of ['balance', 'left', 'right'] as const)
        step = Math.max(step, Math.abs(trace[i][key] - trace[i - 1][key]));
    }
    console.log('Spatial pass', {
      offset,
      frames: trace.length,
      minDistance,
      changes,
      maxBalanceStep: step,
    });
    assert(
      trace.length >= 15 && Math.abs(minDistance - offset) <= 0.25 && changes === 1 && step <= 3,
      'pass at ' + offset,
    );
    if (offset === 0)
      assert(
        trace.some((t) => t.distance <= 0.35) &&
          trace.filter((t) => t.distance <= 0.35).every((t) => Math.abs(t.balance) <= 0.5),
        'overlapping capsules centred',
      );
  }

  await place(who, -5, 0);
  await place(own, 0, 0);
  await at(-90);
  await listener.locator('#help-toggle').click();
  await listener.locator('.audio-settings > summary').click();
  await listener.getByRole('checkbox', { name: 'Объёмный голос' }).uncheck();
  await listener.locator('#help-close').click();
  const dry = await until(
    read,
    (t) => t.mode === 'dry' && !t.pannerActive && Math.abs(balance(t)) < 0.5,
    'dry toggle parks',
  );
  assert.equal(
    await listener.evaluate(() => JSON.parse(localStorage.getItem('su.audio.v1')!).spatialVoice),
    false,
  );
  await toggle(listener);
  assert((await at(-90)).pannerActive);
  await place(who, 451, 0);
  await until(
    read,
    (t) => t.delivering && t.gain === 0 && !t.pannerActive,
    'silent pre-roll parks',
  );
  await place(who, -5, 0);
  await sound(listener, who);
  assert((await at(-90)).pannerActive);
  await speaker.keyboard.press('c');
  await until(read, (t) => !t.delivering && !t.pannerActive, 'paused producer parks');

  // Compare the same decoded broadband RTP stream to the dry main graph at the device sink.
  const broadband = await addSpeaker(0);
  const levels = [];
  try {
    const id = await entity(broadband);
    await place(id, 0, -3);
    await publish(broadband, id);
    await sound(listener, id);
    for (const distance of [3, 100, 300]) {
      await place(id, 0, -distance);
      const { gain } = await atSpeaker(id, distance);
      const wet = await devicePower(gain);
      await toggle(listener);
      await until(
        () => read(id),
        (t) => t.mode === 'dry' && !t.pannerActive,
        'dry reference',
      );
      const dry = await devicePower(gain);
      levels.push({ distance, wet, dry, delta: wet - dry });
      await toggle(listener);
    }
    console.log('Spatial: front pink RTP vs dry output', levels);
  } finally {
    await broadband.context().close();
  }
  await speaker.keyboard.press('c');
  await sound(listener, who);

  const voices = [{ id: who, frequency: 300, dx: -5, dz: 0 }];
  for (const [frequency, dx, dz] of [
    [500, 20, 0],
    [800, 0, 50],
  ]) {
    const p = await addSpeaker(frequency);
    const id = await entity(p);
    await place(id, dx, dz);
    await publish(p, id);
    await sound(listener, id);
    voices.push({ id, frequency, dx, dz });
  }
  const measured = [];
  for (const { id, frequency, dx, dz } of voices) {
    const t = await atSpeaker(id, Math.hypot(dx, dz));
    for (const hz of [t.leftHz!, t.rightHz!])
      assert(Math.abs(hz - frequency) < 30, 'ear spectrum ' + frequency + ' Hz: ' + hz);
    if (dx) assert(Math.sign(balance(t)) === Math.sign(dx), 'lateral energy ' + frequency);
    else assert(Math.abs(balance(t)) < 1 && angleError(t.azimuthDeg!, 180) < 2);
    const [left, right] = await listener.evaluate(
      (f) => (window as any).voiceOutput(f) as number[],
      frequency,
    );
    assert(
      Math.max(left, right) > -60 &&
        (dx ? Math.sign(right - left) === Math.sign(dx) : Math.abs(right - left) < 1),
      'mixed ear spectrum ' + frequency,
    );
    // Compare each tone to itself at the same azimuth. This cancels Opus and head coloration.
    await place(id, 3 * Math.sign(dx), 3 * Math.sign(dz));
    const near = await atSpeaker(id, 3);
    const expected = 20 * Math.log10(voiceGain(t.distance!) / voiceGain(near.distance!));
    const distanceError = powerDb(t) - powerDb(near) - expected;
    measured.push({
      frequency,
      level: powerDb(t),
      balance: balance(t),
      left,
      right,
      distanceError,
    });
    assert(Math.abs(distanceError) <= 1.5, 'distance power ' + frequency);
    await place(id, dx, dz);
  }
  console.log('Spatial: three simultaneous Opus tones', measured);
  function devicePower(gain: number) {
    return listener.evaluate(async (gain) => {
      let total = 0,
        reference = 0;
      const end = performance.now() + 2100;
      do {
        await new Promise(requestAnimationFrame);
        const [left, right] = (window as any).voiceOutput('power');
        total += (left + right) / 2;
        reference += (window as any).voiceReference();
      } while (performance.now() < end);
      return 10 * Math.log10(total / (gain * gain * reference));
    }, gain);
  }
  async function atSpeaker(id: string, distance: number) {
    await until(
      () => read(id),
      (t) => t.distance !== undefined && Math.abs(t.distance - distance) < 0.3,
      'track at ' + distance + ' m',
    );
    await wait(420);
    return read(id);
  }

  for (const fixture of [
    { noEngine: true },
    { noPanner: true },
    { playback: 'element' as const },
  ]) {
    const other = await addListener(fixture);
    try {
      const id = await entity(other);
      await until(() => world.getPlayerState(id), Boolean, 'fallback character spawned');
      const ground = world.findGroundSpawn([center], id);
      assert(
        ground && world.respawnPlayerAtPosition(id, ground),
        'spawn fallback listener near the source',
      );
      const sourcePosition = player(who).position;
      const distance = Math.hypot(
        sourcePosition.x - ground.x,
        sourcePosition.y - ground.y,
        sourcePosition.z - ground.z,
      );
      const t = await until(
        () => samples(other, who),
        (t) => !!t?.delivering && t.packets > 0 && Math.abs(t.distance! - distance) < 0.25,
        'fallback RTP',
      );
      assert(!t!.pannerActive && t!.gain > 0);
      if (fixture.playback) {
        assert.equal(t!.mode, 'element');
        await other.waitForFunction(
          (gain) =>
            (window as any).voiceElements.some(
              (el: HTMLAudioElement) =>
                !el.paused && !el.muted && el.currentTime > 0 && Math.abs(el.volume - gain) < 0.001,
            ),
          t!.gain,
        );
      } else {
        const heard = await sound(other, who);
        assert.equal(heard!.mode, 'dry');
        assert(Math.abs(balance(heard!)) < 0.5);
        await wait(500);
        const stable = (await samples(other, who))!;
        const gainDelta = 20 * Math.log10(stable.gain / dry.gain);
        assert(
          Math.abs(powerDb(stable) - powerDb(dry) - gainDelta) <= 1,
          'fallback preserves level',
        );
        if (fixture.noEngine)
          assert.equal(
            await other.evaluate(() => (window as any).__SU_DEBUG__.audio().contextState),
            'unavailable',
          );
        if (fixture.noPanner)
          assert(await other.evaluate(() => (window as any).failedVoicePanners > 0));
      }
      console.log('Spatial fallback', fixture, {
        mode: t!.mode,
        distance: t!.distance,
        gain: t!.gain,
      });
    } finally {
      await other.context().close();
    }
  }
  console.log('Spatial: toggle, parking, recovery, engine/panner failure and element');
  assert(
    levels.every((l) => Math.abs(l.dry) <= 0.5 && Math.abs(l.delta) <= 1),
    'front RTP vs dry ' + JSON.stringify(levels),
  );
}

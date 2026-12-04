import assert from 'node:assert/strict';
import { voiceGain } from '@su/contracts';
import { SPIKE_RANGE } from '../src/range';
import type { Page } from 'playwright';
import {
  args,
  clockOffset,
  join,
  launch,
  percentile,
  reload,
  report,
  setup,
  sleep,
  talk,
  tracks,
  until,
  type Stand,
} from './harness';

async function run(stand: Stand, engine: string, extended: boolean) {
  const clock = await clockOffset(stand);
  const browser = await launch(engine);
  const result: Record<string, unknown> = { browser: engine, version: browser.version(), clock };
  const check = (key: string, value: unknown) => {
    result[key] = value;
  };
  let step = 'join';
  try {
    const [a, b, c] = await Promise.all([
      join(browser, stand, 'A', 'speaker'),
      join(browser, stand, 'B', 'listener'),
      join(browser, stand, 'C', 'listener'),
    ]);
    const move = (x: number, y = 0, z = 0) =>
      stand.api<{ at: number; tick: number }>('positions', { peers: [{ peerId: c.id, x, y, z }] });
    const pair = async () =>
      (await stand.state()).pairs.find((p) => p.speaker === a.id && p.listener === c.id);
    const sample = async (p: Page) => (await tracks(p)).find((r) => r.speaker === a.id)?.sample;
    const heard = (p: Page, ms: number, afterPackets = 0) =>
      until(
        () => sample(p),
        (s) => !!s && s.delivering && s.packets > afterPackets && s.db > -45,
        ms,
        'audible',
      );
    const before = await stand.state();
    assert(
      before.pairs.every((p) => !p.delivering && !p.packets),
      'initial transmission must be off',
    );
    await stand.api('positions', {
      peers: [
        { peerId: a.id, x: 0, y: 0, z: 0 },
        { peerId: b.id, x: 3, y: 0, z: 0 },
        { peerId: c.id, x: 10, y: 0, z: 0 },
      ],
    });
    step = 'first sound';
    const start = Date.now();
    await talk(a.page, true);
    const first = await Promise.all(
      [b, c].map(async (p) => {
        await heard(p.page, 3000);
        return Date.now() - start;
      }),
    );
    check('firstAudioMs', first);
    assert(Math.max(...first) <= 3000);
    await sleep(600);
    const near = (await sample(b.page))!.db,
      initial = (await sample(c.page))!.db;
    check('fullRmsDbfs', near);
    assert(Math.abs(near - (-12 - 10 * Math.log10(2))) <= 3, 'full sine RMS ' + near);
    assert(
      Math.abs(initial - near - 20 * Math.log10(voiceGain(10, SPIKE_RANGE))) <= 3,
      'initial attenuation',
    );
    const continuityStart = Date.now();
    step = 'gain';
    const levels = [];
    for (const d of [4, 10, 15, 20, 24, 25, 27, 30, 33, 35]) {
      await move(d);
      await sleep(500);
      const s = (await sample(c.page))!;
      if (d < 25) {
        const expected = 20 * Math.log10(voiceGain(d, SPIKE_RANGE));
        assert(Math.abs(s.db - near - expected) <= 3, 'gain at ' + d + ': ' + s.db + ' dBFS');
        if (levels.length) assert(s.db < levels.at(-1)!.db, 'monotonic at ' + d);
      } else assert(s.db < -60, 'silence at ' + d);
      assert(s.delivering, 'delivery at ' + d);
      if (d === 27) {
        await sleep(210);
        assert((await sample(c.page))!.packets > s.packets);
      }
      levels.push({ d, db: s.db });
    }
    check('gain', levels);
    const sending = (await pair())!.packets;
    await sleep(120);
    assert(
      sending > 0 && (await pair())!.packets > sending,
      'SFU RTP counter must be live before cutoff',
    );
    step = 'hard cutoff';
    const cross = await move(36);
    const paused = await until(pair, (p) => p?.paused === true, 500, 'SFU pause');
    const pauseMs = paused!.changedAt! - cross.at;
    check('serverPauseMs', pauseMs);
    assert(pauseMs >= 0 && pauseMs <= 100, 'server pause ' + pauseMs);
    await sleep(500);
    const quiet = (await sample(c.page))!,
      counter = (await pair())!.packets;
    assert(counter >= sending, 'SFU packet counter reset at cutoff');
    const cutoff = Math.max(0, quiet.lastPacketAt + clock.serverMinusClientMs - cross.at);
    check('lastPacketMs', Math.round(cutoff));
    check('lastPacketClock', quiet.packetClock);
    assert(cutoff <= 500, 'last packet ' + cutoff);
    await sleep(1000);
    const growth = (await sample(c.page))!.packets - quiet.packets;
    check('cutoffGrowth', growth);
    assert(growth <= 2 && growth >= 0);
    assert.equal((await pair())!.packets, counter);
    step = 'hysteresis';
    const switches = (await stand.state()).switches;
    await move(33);
    await sleep(120);
    assert.equal((await pair())?.paused, true);
    for (let i = 0; i < 50; i++) {
      await move(i % 2 ? 36 : 34);
      await sleep(100);
    }
    assert.equal((await stand.state()).switches, switches);
    step = 'resume';
    await move(30); // Exact entry boundary, still locally silent.
    const resumed = await until(
      () => sample(c.page),
      (s) => !!s && s.packets > quiet.packets,
      500,
      'resume at 30',
    );
    const resumeAt30 = (await pair())!.changedAt!;
    check('resumeRtpAfterAckMs', Math.max(0, resumed!.at + clock.serverMinusClientMs - resumeAt30));
    assert(resumed!.db < -60);
    await move(36);
    await until(pair, (p) => p?.paused === true, 250, 'reset for 29');
    await sleep(150);
    const outside = (await sample(c.page))!.packets;
    const back = await move(29);
    const resumed29 = await until(
      () => sample(c.page),
      (s) => !!s && s.packets > outside && s.delivering,
      500,
      'resume at 29',
    );
    const resumeMs = resumed29!.at + clock.serverMinusClientMs - back.at;
    check('resumeMs', resumeMs);
    assert(resumeMs <= 500 && resumed29!.db < -60);
    await move(10);
    await heard(c.page, 500);
    step = 'teleport and height';
    await move(3);
    await sleep(150);
    const jump = await move(500);
    const jumped = await until(
      pair,
      (p) => p?.d3D === 500 && p.paused === true,
      250,
      'teleport pause',
    );
    assert.equal(jumped!.changedTick, jump.tick + 1);
    assert(jumped!.visible);
    await sleep(180);
    const preReturn = (await sample(c.page))!.packets;
    const returnAt = Date.now();
    await move(3);
    await heard(c.page, 500, preReturn);
    assert(Date.now() - returnAt <= 500);
    await move(0, 30);
    await sleep(150);
    assert.deepEqual(
      [(await pair())!.d3D, (await pair())!.dXZ, (await pair())!.delivering],
      [30, 0, true],
    );
    await move(34, 10);
    const roof = await until(pair, (p) => p?.dXZ === 34 && p.paused === true, 250, 'height cutoff');
    assert(roof!.visible && roof!.d3D > 35, 'roof geometry ' + JSON.stringify(roof));
    const continuityEnd = Date.now();
    const hist = (await b.page.evaluate(() => window.__voice.history()))[0].samples.filter(
      (s) => s.at >= continuityStart && s.at <= continuityEnd,
    );
    assert(hist.length >= 100, 'continuity samples ' + hist.length);
    let lastGrowth = hist[0].at,
      gap = 0;
    for (let i = 1; i < hist.length; i++) {
      if (hist[i].packets > hist[i - 1].packets) {
        gap = Math.max(gap, hist[i].at - lastGrowth);
        lastGrowth = hist[i].at;
      }
    }
    gap = Math.max(gap, continuityEnd - lastGrowth);
    const deviation = Math.max(...hist.map((s) => Math.abs(s.db - near)));
    const lo = hist[0],
      hi = hist.at(-1)!;
    const conceal =
      hi.concealed !== null &&
      lo.concealed !== null &&
      hi.samples !== null &&
      lo.samples !== null &&
      hi.samples > lo.samples
        ? (hi.concealed - lo.concealed) / (hi.samples - lo.samples)
        : null;
    check('nearContinuity', {
      maxGapMs: gap,
      concealedPercent: conceal === null ? null : conceal * 100,
      maxDeviationDb: deviation,
    });
    assert(
      gap <= 200 && deviation <= 1,
      'near continuity ' + JSON.stringify(result.nearContinuity),
    );
    if (conceal !== null) assert(conceal < 0.01);
    else assert.fail('receiver does not expose concealment counters');
    step = 'mute';
    await move(10);
    await heard(c.page, 500);
    const active = await Promise.all([b, c].map((p) => tracks(p.page)));
    const muteAt = Date.now();
    await stand.api('mute', { peerId: a.id });
    await Promise.all(
      [b, c].map((p) =>
        until(
          () => tracks(p.page),
          (rows) => !rows.length,
          500,
          'mute closes receiver',
        ),
      ),
    );
    check('muteMs', Date.now() - muteAt);
    assert(Date.now() - muteAt <= 500);
    assert(active.every((rows) => rows.length === 1));
    assert.equal((await stand.state()).pairs.filter((p) => p.consumerId).length, 0);
    await sleep(500);
    const rawPackets = () =>
      Promise.all([b, c].map((p) => p.page.evaluate(() => window.__voice.receivedPackets())));
    const afterMute = await rawPackets();
    await sleep(1000);
    const afterQuiet = await rawPackets();
    assert(
      afterQuiet.every((n, i) => n <= afterMute[i] + 2),
      'receiver RTP grew after mute',
    );
    check(
      'mutePacketGrowth',
      afterQuiet.map((n, i) => Math.max(0, n - afterMute[i])),
    );
    await assert.rejects(talk(a.page, true), /MUTED/);
    await reload(a);
    assert.equal(await a.page.evaluate(() => window.__voice.error), 'MUTED');
    await assert.rejects(talk(a.page, true), /MUTED/);
    await stand.api('unmute', { peerId: a.id });
    await sleep(120);
    assert.equal((await tracks(b.page)).length, 0);
    await talk(a.page, true);
    await heard(b.page, 3000);
    await heard(c.page, 3000);
    step = 'reconnect';
    const reconnectAt = Date.now();
    await reload(c);
    await heard(c.page, 3000);
    check('reconnectMs', Date.now() - reconnectAt);
    assert(Date.now() - reconnectAt <= 3000);
    await move(40);
    await until(pair, (p) => p?.paused === true, 250, 'far pause');
    await reload(c);
    await sleep(500);
    assert.equal((await tracks(c.page)).length, 0);
    assert(!(await pair())?.consumerId);
    await move(10);
    await heard(c.page, 3000);
    if (extended) {
      step = 'push to talk, ICE and idle expiry';
      await talk(a.page, false);
      await until(pair, (p) => p?.producerPaused === true, 500, 'paused producer');
      await sleep(450);
      const silentPackets = (await sample(c.page))!.packets;
      await sleep(400);
      assert.equal((await sample(c.page))!.packets, silentPackets);
      await talk(a.page, true);
      await heard(c.page, 1500, silentPackets);
      const beforeRestart = (await sample(c.page))!.packets;
      await c.page.evaluate(() => window.__voice.restartIce('recv'));
      await heard(c.page, 3000, beforeRestart);
      const previousId = (await pair())!.consumerId;
      const outside = await move(801);
      await until(
        pair,
        (p) => p?.visible === false && p.paused === true,
        500,
        'invisible outside 800',
      );
      await move(600);
      await until(pair, (p) => p?.dXZ === 600 && !p.visible, 250, 'visibility entry hysteresis');
      await sleep(29_000);
      assert.equal((await pair())!.consumerId, previousId);
      await until(pair, (p) => !!p && !p.consumerId, 2500, 'expired consumer', 100);
      check('idleClosedMs', Date.now() + clock.serverMinusClientMs - outside.at);
      await move(3);
      await heard(c.page, 3000);
      assert.notEqual((await pair())!.consumerId, previousId);
    }
    step = 'leave';
    const ids = await Promise.all([b, c].map(async (p) => (await tracks(p.page))[0].id));
    const metrics = await b.page.evaluate(() => window.__voice.network);
    await a.ctx.close();
    await Promise.all(
      [b, c].map((p, i) =>
        until(
          () =>
            p.page.evaluate(() => ({
              tracks: window.__voice.tracks(),
              ended: window.__voice.ended,
            })),
          (v) => !v.tracks.length && v.ended.includes(ids[i]),
          1000,
          'speaker departure',
        ),
      ),
    );
    const final = await stand.state();
    check('network', metrics);
    check('switches', final.switches - before.switches);
    check('maxMessageBytes', final.maxMessageBytes);
    check('deliveringNotVisible', final.deliveringNotVisible);
    assert.equal(final.deliveringNotVisible, 0);
    assert(final.maxMessageBytes <= 4096);
    return { ...result, pass: true };
  } catch (e) {
    // A failure between mute and unmute must not mute the next engine's fixture.
    const speaker = (await stand.state()).peers.find((p) => p.name === 'A' && p.role === 'speaker');
    if (speaker) await stand.api('unmute', { peerId: speaker.id });
    return { ...result, pass: false, step, error: (e as Error).message };
  } finally {
    await browser.close();
  }
}
const stand = await setup();
try {
  assert.equal(
    (await stand.state()).peers.filter((p) => p.role !== 'control').length,
    0,
    'Use an empty spike for automated acceptance',
  );
  const results = [];
  for (const engine of args.browser ? [args.browser] : ['chromium', 'firefox']) {
    const count = Number(args.runs ?? (engine === 'chromium' ? 10 : 1));
    assert(Number.isInteger(count) && count > 0);
    for (let i = 0; i < count; i++) {
      const result = await run(stand, engine, engine === 'chromium' && i === 0);
      results.push(result);
      console.log(JSON.stringify(result));
      await report('report.json', { date: new Date().toISOString(), results });
      if (!result.pass) {
        process.exitCode = 1;
        break;
      }
    }
  }
  if (!process.exitCode)
    console.log(
      'Passed',
      results.length,
      'runs; p95 first audio (ms)',
      percentile(
        results.flatMap((r) => (r as Record<string, unknown>).firstAudioMs as number[]),
        0.95,
      ),
    );
} finally {
  await stand.stop();
}

import assert from 'node:assert/strict';
import {
  args,
  join,
  launch,
  percentile,
  report,
  setup,
  sleep,
  talk,
  until,
  type Client,
} from './harness';

const count = Number(args.clients ?? 8),
  speakers = args.speakers === 'all' ? count : Number(args.speakers ?? 2);
const seconds = Number(args.seconds ?? 120);
assert(
  [8, 20].includes(count) && (speakers === 2 || speakers === count),
  'Use 8 or 20 clients; speakers 2 or all',
);
assert(Number.isInteger(seconds) && seconds >= 5);
const stand = await setup();
const clients: Client[] = [];
const browser = await launch('chromium').catch(async (e) => {
  await stand.stop();
  throw e;
});
const file = 'load-' + count + '-' + speakers + '.json';
let measured = false;
try {
  assert(
    (await stand.state()).peers.every((p) => p.role === 'control'),
    'Use an empty media room for load',
  );
  for (let i = 0; i < count; i += 4)
    clients.push(
      ...(await Promise.all(
        Array.from({ length: Math.min(count - i, 4) }, (_, j) =>
          join(browser, stand, 'load-' + (i + j), i + j < speakers ? 'speaker' : 'listener'),
        ),
      )),
    );
  await stand.api('positions', {
    peers: clients.map((c, i) => ({
      peerId: c.id,
      x: (i % 5) * 1.5,
      y: 0,
      z: Math.floor(i / 5) * 1.5,
    })),
  });
  await Promise.all(clients.slice(0, speakers).map((c) => talk(c.page, true)));
  const legs = speakers * (count - 1);
  async function receivers() {
    return Promise.all(
      clients.map((c) =>
        c.page.evaluate(() => ({
          network: window.__voice.network,
          streams: window.__voice
            .tracks()
            .map((t) => ({ id: t.id, packets: t.sample?.packets ?? 0, lost: t.sample?.lost ?? 0 })),
        })),
      ),
    );
  }
  await until(
    receivers,
    (rows) => rows.flatMap((r) => r.streams).filter((s) => s.packets > 0).length === legs,
    60_000,
    'active receivers',
    350,
  );
  function assertState(s: Awaited<ReturnType<typeof stand.state>>) {
    assert.equal(s.pairs.filter((p) => p.delivering && p.visible && p.d3D <= 10).length, legs);
    assert.equal(s.deliveringNotVisible, 0);
    assert(s.maxMessageBytes <= 4096);
  }
  const first = await stand.state();
  assertState(first);
  const initial = (await receivers()).flatMap((r) => r.streams);
  const windows = [],
    rtts: number[] = [],
    routes = new Set<string>(),
    gameStepP95: number[] = [];
  let previous = first;
  const cpu = (s: typeof first) => s.worker.ru_utime + s.worker.ru_stime;
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    await sleep(Math.min(5000, deadline - Date.now()));
    const next = await stand.state();
    assertState(next);
    const elapsed = next.at - previous.at;
    if (elapsed > 0)
      windows.push({
        seconds: elapsed / 1000,
        workerCpuPercent: ((cpu(next) - cpu(previous)) * 100) / elapsed,
        egressMbps: ((next.bytesSent - previous.bytesSent) * 8) / elapsed / 1000,
      });
    previous = next;
    const rows = await receivers();
    for (const { network, streams } of rows) {
      if (streams.length && network.rttMs !== null) rtts.push(network.rttMs);
      if (network.candidate) routes.add(network.candidate);
    }
    if (args.diagnostics) {
      const response = await fetch(args.diagnostics, { signal: AbortSignal.timeout(3000) });
      assert(response.ok, 'Game diagnostics returned ' + response.status);
      const game = await response.json();
      assert(typeof game.stepP95Ms === 'number');
      gameStepP95.push(game.stepP95Ms);
    }
  }
  const final = (await receivers()).flatMap((r) => r.streams),
    byId = new Map(initial.map((r) => [r.id, r]));
  assert.equal(final.length, legs);
  let received = 0,
    lost = 0;
  for (const s of final) {
    const start = byId.get(s.id);
    assert(start && s.packets > start.packets, 'stalled receiver ' + s.id);
    received += s.packets - start.packets;
    lost += Math.max(0, s.lost - start.lost);
  }
  const ms = previous.at - first.at,
    lossPercent = (100 * lost) / (received + lost),
    cpuPercent = (100 * (cpu(previous) - cpu(first))) / ms;
  const result = {
    date: new Date().toISOString(),
    node: process.version,
    browser: browser.version(),
    clients: count,
    speakers,
    legs,
    seconds: ms / 1000,
    workerCpuPercent: cpuPercent,
    workerCpuP95Percent: percentile(
      windows.map((w) => w.workerCpuPercent),
      0.95,
    ),
    egressMbps: (8 * (previous.bytesSent - first.bytesSent)) / ms / 1000,
    received,
    lost,
    lossPercent,
    rttP95Ms: rtts.length ? percentile(rtts, 0.95) : null,
    routes: [...routes],
    gameStepP95WorstMs: gameStepP95.length ? Math.max(...gameStepP95) : null,
    deliveringNotVisible: previous.deliveringNotVisible,
    maxMessageBytes: previous.maxMessageBytes,
    windows,
    pass:
      lossPercent < 1 &&
      (count !== 20 || speakers !== 20 || cpuPercent < 30) &&
      gameStepP95.every((v) => v <= 8),
  };
  await report(file, result);
  measured = true;
  console.log(JSON.stringify({ ...result, windows: windows.length }));
  assert(result.pass, 'Load budget exceeded');
} catch (e) {
  if (!measured)
    await report(file, {
      date: new Date().toISOString(),
      clients: count,
      speakers,
      pass: false,
      error: (e as Error).message,
    });
  console.error('Load run failed:', (e as Error).message);
  process.exitCode = 1;
} finally {
  await browser.close();
  await stand.stop();
}

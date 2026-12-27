import assert from 'node:assert/strict';
import { cpus, platform, release, loadavg } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { ringFile } from '../example/ring.js';
import { city, SEED } from '../example/scenario.js';
import { TrafficClient } from '../src/client.js';
import { HZ, PERIOD } from '../src/plan.js';
import { network } from '../tests/network.js';
import { audit } from '../tests/safety.js';
import { FRAMES, measureServer, STARTS, WARMUP } from './server.js';
import { inChrome } from './chrome.js';

const dir = 'packages/traffic/results';
await mkdir(dir, { recursive: true });
function save(name: string, raw: unknown) {
  return writeFile(dir + '/' + name + '.json', JSON.stringify(raw) + '\n');
}

const load = loadavg();
const trials = STARTS.map(measureServer);
await save('server', {
  node: process.version,
  platform: platform() + ' ' + release(),
  cpu: cpus()[0].model,
  cores: cpus().length,
  seed: SEED,
  load,
  hz: HZ,
  period: PERIOD,
  ns: trials.map((t) => t.ns),
});
console.log('Node timings saved');

await inChrome(async (page, url) => {
  await page.goto(url + 'bench/');
  await page.waitForFunction(() => !!window.replay);
  const source = await page.evaluate(() => window.ringFile());
  assert.deepEqual(source, JSON.parse(JSON.stringify(ringFile())));
  const cdp = await page.context().newCDPSession(page);
  const browser = page.context().browser()!;
  const info = await (await browser.newBrowserCDPSession()).send('SystemInfo.getInfo');
  const gpu = info.gpu.devices.map((d) => ({ vendor: d.vendorString, device: d.deviceString }));
  const environment = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const renderer = gl?.getExtension('WEBGL_debug_renderer_info');
    return {
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
      isolated: crossOriginIsolated,
      webgl: gl && renderer ? String(gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL)) : null,
    };
  });
  assert.equal(environment.isolated, true);
  console.log(environment);
  const samples = [];
  for (const [index, { packets }] of trials.entries()) {
    const first = STARTS[index] * HZ;
    const client = new TrafficClient(city);
    for (const bytes of packets) client.receive(Uint8Array.from(bytes));
    const expected = client
      .sample(first + WARMUP + FRAMES - 1)
      .flatMap((a) => a.parts.map((p) => [p.x, p.z, p.dx, p.dz, p.speed]));
    for (const rate of [1, 4, 4, 1]) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate });
      const { us, checksum, state } = await page.evaluate((input) => window.replay(input), {
        packets,
        first,
        frames: FRAMES,
        warmup: WARMUP,
      });
      assert.equal(state.length, expected.length);
      const maxDelta = Math.max(
        ...state.flatMap((p, i) => p.map((v, j) => Math.abs(v - expected[i][j]))),
      );
      assert.equal(maxDelta, 0);
      assert.equal(us.length, FRAMES);
      samples.push({ index, first, rate, checksum, maxDelta, parts: state.length, us });
      console.log(index + 1, rate, us.reduce((a, b) => a + b) / us.length, 'µs');
    }
  }
  await save('browser', {
    version: browser.version(),
    gpu,
    ...environment,
    warmup: WARMUP,
    frames: FRAMES,
    samples,
  });
});

const safety = audit();
console.log(safety);
await save('checks', { safety, network: STARTS.map((_, i) => network(600, SEED + i)) });

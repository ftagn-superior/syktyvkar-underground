import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium, firefox } from 'playwright';
import type * as Probe from './helpers/voice-offline';

declare global {
  interface Window {
    voiceProbe: typeof Probe;
  }
}

const bundle = await build({
  entryPoints: ['tests/helpers/voice-offline.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'voiceProbe',
  write: false,
});
const failed: string[] = [];
for (const type of [chromium, firefox]) {
  const browser = await type.launch({
    args: type === chromium ? ['--autoplay-policy=no-user-gesture-required'] : [],
    firefoxUserPrefs: { 'media.autoplay.default': 0 },
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const audio = await page.evaluate(() => window.voiceProbe.acoustics());
    const turn = await page.evaluate(() => window.voiceProbe.turn());
    const timings: Record<number, number> = {};
    for (const n of [1, 8, 20, 40])
      timings[n] = await page.evaluate((n) => window.voiceProbe.load(n), n);
    console.log(
      JSON.stringify({ engine: type.name(), version: browser.version(), audio, turn, timings }),
    );
    const check = (v: boolean, label: string) => {
      if (!v) failed.push(type.name() + ' ' + label);
    };
    const front = audio.rows[0];
    check(Math.abs(front.stereo) <= 1, 'front calibration');
    check(Math.abs(audio.front44100) <= 1, 'front calibration at 44.1 kHz');
    check(Math.abs(audio.dualMonoDb) <= 0.01, 'identical stereo input channels');
    check(
      audio.rows.every((r) => Math.abs(r.stereo - front.stereo) <= 3),
      'stereo power',
    );
    check(
      audio.rows.every((r) => Math.abs(r.mono - front.mono) <= 3),
      'mono power',
    );
    check(Math.abs(audio.monoOff) <= 0.5, 'dry mono');
    check(audio.rows[2].rightMinusLeft >= 6 && audio.rows[6].rightMinusLeft <= -6, 'lateral tone');
    check(
      [0, 4].every((i) => Math.abs(audio.rows[i].rightMinusLeft) <= 1),
      'axial symmetry',
    );
    check(
      audio.sidePeaks.every((t) => t.peakDb <= 0),
      'side clipping',
    );
    check(
      audio.range.every((delta) => Math.abs(delta) <= 1),
      'dry reference at 3/100/300 m',
    );
    check(audio.lagSamples > 0 && audio.lagSamples < 1024, 'HRTF correlation');
    check(
      turn.preDb > 0 && turn.postDb < 0 && turn.burstDb <= -40 && turn.parameterRamp === 0.01,
      '180 degree turn',
    );
    if (type === chromium) check(timings[20] <= 500, '20 voices / 10 s render');
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failed, []);

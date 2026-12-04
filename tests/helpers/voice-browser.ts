import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fillPinkNoise } from './voice-signal';
import { firefox, type Page, type Browser } from 'playwright';
import { launchTestBrowser } from './browser.js';
import { openChat, hudClick } from './hud.js';
import type { GameVoice } from '../../apps/client/src/voice/game-voice.js';

type Snapshot = Awaited<ReturnType<GameVoice['stats']>>;
export const pageErrors: string[] = [];
export const wait = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));
export async function until<T>(
  read: () => T | Promise<T>,
  accept: (v: T) => boolean,
  label: string,
  timeout = 10000,
) {
  let value: T | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Error(label + ' timed out: ' + JSON.stringify(value)?.slice(0, 800))),
      timeout,
    );
  });
  try {
    for (;;) {
      value = await Promise.race([Promise.resolve().then(read), deadline]);
      if (accept(value)) return value;
      await wait(35);
    }
  } finally {
    clearTimeout(timer!);
  }
}
export async function makeTone(path: string, frequency = 440) {
  const rate = 48000,
    samples = rate * 2,
    wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  const noise = frequency === 0 ? new Float32Array(samples) : undefined;
  if (noise) fillPinkNoise(noise);
  for (let i = 0; i < samples; i++)
    wav.writeInt16LE(
      Math.round(noise ? 32767 * noise[i] : 10000 * Math.sin((i * 2 * Math.PI * frequency) / rate)),
      44 + 2 * i,
    );
  await writeFile(path, wav);
}
export function launchVoiceBrowser(engine: string, tone: string) {
  if (engine === 'firefox')
    return firefox.launch({
      headless: process.env.SU_VOICE_TEST_HEADED !== '1',
      firefoxUserPrefs: {
        'media.navigator.streams.fake': true,
        'media.navigator.permission.disabled': true,
        'media.autoplay.default': 0,
        'media.peerconnection.ice.loopback': true,
        'webgl.force-enabled': true,
        'dom.min_background_timeout_value': 4,
      },
    });
  assert.equal(engine, 'chromium');
  return launchTestBrowser({
    channel: 'chromium',
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--use-file-for-fake-audio-capture=' + tone,
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
}
export async function participant(
  browser: Browser,
  url: string,
  cookie?: string,
  beforeJoin?: () => Promise<void>,
  fixture: {
    microphoneWav?: string;
    playback?: 'element';
    noEngine?: boolean;
    noPanner?: boolean;
    outputProbe?: boolean;
    rawMicrophone?: boolean;
  } = {},
) {
  const context = await browser.newContext({ viewport: { width: 720, height: 540 } });
  if (browser.browserType().name() === 'firefox')
    await context.grantPermissions(['local-network-access'], { origin: url });
  if (cookie) await context.addCookies([{ name: 'su_session', value: cookie.split('=')[1], url }]);
  const wav = fixture.microphoneWav
    ? (await readFile(fixture.microphoneWav)).toString('base64')
    : undefined;
  await context.addInitScript(
    ({ wav, playback, noEngine, noPanner, outputProbe, rawMicrophone }) => {
      localStorage.setItem('su:render-quality:v1', 'economy');
      if (playback) {
        localStorage.setItem('su.voice.playback', playback);
        const play = HTMLMediaElement.prototype.play;
        (window as any).voiceElements = [];
        HTMLMediaElement.prototype.play = function () {
          if (this.srcObject && !this.muted) (window as any).voiceElements.push(this);
          return play.call(this);
        };
      }
      if (outputProbe) {
        // Isolate voice at the destination, including teleports and settings clicks.
        // This is also a v1 preference record predating spatialVoice.
        localStorage.setItem('su.audio.v1', JSON.stringify({ worldVolume: 0, uiVolume: 0 }));
        const createSource = AudioContext.prototype.createMediaStreamSource;
        let dryReference: AnalyserNode | undefined;
        AudioContext.prototype.createMediaStreamSource = function (stream) {
          const source = createSource.call(this, stream);
          dryReference ??= new AnalyserNode(this, {
            fftSize: 4096,
            channelCount: 1,
            channelCountMode: 'explicit',
          });
          source.connect(dryReference);
          return source;
        };
        (window as any).voiceReference = () => {
          if (!dryReference) return 0;
          const a = new Float32Array(dryReference.fftSize);
          dryReference.getFloatTimeDomainData(a);
          return a.reduce((s, v) => s + v * v, 0) / a.length;
        };
        const connect = AudioNode.prototype.connect;
        let sum: GainNode | undefined;
        AudioNode.prototype.connect = function (target: any, ...args: any[]): any {
          const result = (connect as any).call(this, target, ...args);
          if (target !== this.context.destination) return result;
          if (!sum) {
            const ctx = this.context;
            sum = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit' });
            const split = ctx.createChannelSplitter(2);
            sum.connect(split);
            const ears = [0, 1].map((i) => {
              const ear = new AnalyserNode(ctx, { fftSize: 4096, smoothingTimeConstant: 0 });
              split.connect(ear, i);
              return ear;
            });
            (window as any).voiceOutput = (hz: number | 'treble' | 'power') =>
              ears.map((ear) => {
                if (hz === 'power') {
                  const samples = new Float32Array(ear.fftSize);
                  ear.getFloatTimeDomainData(samples);
                  return samples.reduce((sum, v) => sum + v * v, 0) / samples.length;
                }
                const bins = new Float32Array(ear.frequencyBinCount);
                ear.getFloatFrequencyData(bins);
                if (hz === 'treble')
                  return Math.max(
                    ...bins.subarray(Math.ceil((8000 * ear.fftSize) / ctx.sampleRate)),
                  );
                const bin = Math.round((hz * ear.fftSize) / ctx.sampleRate);
                return Math.max(bins[bin - 1], bins[bin], bins[bin + 1]);
              });
          }
          (connect as any).call(this, sum);
          return result;
        };
      }
      if (noEngine) {
        // Fail Babylon's actual native bus creation; the voice context and media source still work.
        const NativeGain = window.GainNode;
        window.GainNode = new Proxy(NativeGain, {
          construct() {
            window.GainNode = NativeGain;
            throw Error('test: native audio engine unavailable');
          },
        });
      }
      if (noPanner) {
        (window as any).failedVoicePanners = 0;
        window.PannerNode = new Proxy(PannerNode, {
          construct(target, args) {
            if (args[1]?.panningModel === 'HRTF') {
              (window as any).failedVoicePanners++;
              throw Error('test: HRTF unavailable');
            }
            return Reflect.construct(target, args);
          },
        });
      }
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      (window as any).micCalls = 0;
      navigator.mediaDevices.getUserMedia = async (options) => {
        (window as any).micCalls++;
        // Firefox's fake microphone cannot play a WAV. Send a continuous test tone over real Opus.
        if (wav) {
          const ctx = new AudioContext();
          await ctx.resume();
          const dest = new MediaStreamAudioDestinationNode(ctx, { channelCount: 1 });
          const bytes = Uint8Array.from(atob(wav), (c) => c.charCodeAt(0));
          const buffer = await ctx.decodeAudioData(bytes.buffer);
          const tone = new AudioBufferSourceNode(ctx, { buffer, loop: true });
          tone.connect(dest);
          tone.start();
          return dest.stream;
        }
        if (rawMicrophone)
          return capture({
            audio: {
              channelCount: 1,
              autoGainControl: false,
              echoCancellation: false,
              noiseSuppression: false,
            },
          });
        return capture(options);
      };
    },
    { ...fixture, wav },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
    console.error('game page error', error.message);
  });
  await page.goto(url + '/?diagnostics=1&voiceDebug=1');
  await page.locator('#join:not([disabled])').waitFor();
  await beforeJoin?.();
  await enter(page);
  return page;
}
export async function enter(page: Page) {
  await page.locator('#join:not([disabled])').click();
  await playing(page);
}
export async function playing(page: Page) {
  await page.waitForFunction(
    () => (window as any).__SU_DEBUG__?.snapshot().connection === 'playing',
    undefined,
    { timeout: 45000 },
  );
}
export const voice = (page: Page): Promise<Snapshot> =>
  page.evaluate(() => (window as any).__SU_DEBUG__.voice());
export const micCalls = (page: Page): Promise<number> =>
  page.evaluate(() => (window as any).micCalls);
export const sid = (page: Page): Promise<string> =>
  page.evaluate(() => (window as any).__SU_DEBUG__.snapshot().sessionId);
export async function mode(page: Page, value: 'toggle' | 'hold' | 'never') {
  await hudClick(page, `[data-voice-mode="${value}"]`);
  await page.locator('#help-close').click();
}
export async function command(page: Page, text: string, expectedError?: string) {
  await openChat(page);
  await page.locator('#chat-input').fill(text);
  const submitted = Date.now();
  await page.locator('#chat-send:not([disabled])').click();
  if (expectedError) await page.locator('#notice').filter({ hasText: expectedError }).waitFor();
  else
    await until(
      () => page.locator('#chat-input').inputValue(),
      (s) => s === '',
      'chat command',
    );
  if (await page.locator('#chat-console').isVisible()) await page.keyboard.press('Escape');
  return submitted;
}
export async function volume(page: Page, value: number) {
  await page.locator('#audio-voice-volume').evaluate((input, v) => {
    (input as HTMLInputElement).value = String(v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

export const samples = (p: Page, speaker: string) =>
  voice(p).then((s) => s.tracks.find((t) => t.speaker === speaker));
export async function sound(p: Page, speaker: string) {
  return until(
    () => samples(p, speaker),
    (t) => !!t && t.packets > 0 && (t.db ?? -160) > -40,
    'inbound sound',
    8000,
  );
}

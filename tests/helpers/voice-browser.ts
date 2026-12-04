import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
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
export async function makeTone(path: string) {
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
  for (let i = 0; i < samples; i++)
    wav.writeInt16LE(Math.round(10000 * Math.sin((i * 2 * Math.PI * 440) / rate)), 44 + 2 * i);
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
) {
  const context = await browser.newContext({ viewport: { width: 720, height: 540 } });
  if (browser.browserType().name() === 'firefox')
    await context.grantPermissions(['local-network-access'], { origin: url });
  if (cookie) await context.addCookies([{ name: 'su_session', value: cookie.split('=')[1], url }]);
  await context.addInitScript(() => {
    localStorage.setItem('su:render-quality:v1', 'economy');
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    (window as any).micCalls = 0;
    navigator.mediaDevices.getUserMedia = (options) => {
      (window as any).micCalls++;
      return capture(options);
    };
  });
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

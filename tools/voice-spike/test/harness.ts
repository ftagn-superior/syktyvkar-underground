import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium, firefox, type Browser, type Page } from 'playwright';
import type { RoomState } from '../src/room';
import type { Role } from '../src/protocol';
import type {} from '../web/client';

export const { values: args } = parseArgs({
  options: {
    url: { type: 'string' },
    token: { type: 'string' },
    browser: { type: 'string' },
    runs: { type: 'string' },
    clients: { type: 'string' },
    speakers: { type: 'string' },
    seconds: { type: 'string' },
    diagnostics: { type: 'string' },
  },
});
export { sleep };
export async function until<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  ms: number,
  label: string,
  interval = 20,
) {
  const start = Date.now();
  let last: T;
  do {
    last = await probe();
    if (accept(last) && Date.now() - start <= ms) return last;
    await sleep(interval);
  } while (Date.now() - start < ms);
  throw Error(label + ' timed out (' + ms + ' ms), last: ' + JSON.stringify(last).slice(0, 800));
}
export function percentile(values: number[], p: number) {
  assert(values.length);
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}
async function freePort() {
  const s = createServer();
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((ok) => s.close(() => ok()));
  return port;
}
export async function setup() {
  const remote = args.url ?? process.env.SU_VOICE_URL;
  const token =
    args.token ?? process.env.VOICE_SPIKE_TOKEN ?? (remote ? '' : randomBytes(24).toString('hex'));
  if (!token) throw Error('Remote runs require VOICE_SPIKE_TOKEN or --token');
  let stop = async () => {};
  let endpoint = remote;
  if (!remote) {
    const rtcPort = await freePort();
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('../src/server.ts', import.meta.url))],
      {
        env: {
          ...process.env,
          VOICE_SPIKE_TOKEN: token,
          VOICE_SPIKE_HOST: '127.0.0.1',
          VOICE_SPIKE_PORT: '0',
          VOICE_RTC_LISTEN_IP: process.env.VOICE_RTC_LISTEN_IP ?? '127.0.0.1',
          VOICE_ANNOUNCED_ADDRESS:
            process.env.VOICE_ANNOUNCED_ADDRESS ?? process.env.VOICE_RTC_LISTEN_IP ?? '127.0.0.1',
          VOICE_RTC_PORT: String(rtcPort),
          VOICE_BASE_PATH: '/voice-spike',
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    const exited = new Promise<void>((ok) => child.once('exit', () => ok()));
    stop = async () => {
      child.kill('SIGTERM');
      await exited;
    };
    try {
      const port = await new Promise<number>((ok, fail) => {
        const timeout = setTimeout(() => fail(Error('server startup deadline')), 20_000);
        child.once('error', fail);
        child.once('exit', () => {
          clearTimeout(timeout);
          fail(Error('server exited'));
        });
        child.stdout.setEncoding('utf8');
        let log = '';
        child.stdout.on('data', (data) => {
          log += data;
          const port = /Voice spike ready on (\d+)/.exec(log);
          if (port) {
            clearTimeout(timeout);
            ok(Number(port[1]));
          }
        });
      });
      endpoint = 'http://127.0.0.1:' + port + '/voice-spike/';
    } catch (e) {
      await stop();
      throw e;
    }
  }
  const url = new URL(endpoint!);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  async function api<T>(path: string, body?: unknown): Promise<T> {
    const r = await fetch(new URL('control/' + path, url), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw Error(path + ' returned ' + r.status + ': ' + (await r.text()));
    return r.json() as Promise<T>;
  }
  try {
    const { participantToken } = await api<{ participantToken: string }>('participant-token');
    const participantControl = await fetch(new URL('control/state', url), {
      headers: { Authorization: 'Bearer ' + participantToken },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(
      participantControl.status,
      403,
      'only the control credential may move or moderate peers',
    );
    return { url: url.href, participantToken, stop, api, state: () => api<RoomState>('state') };
  } catch (e) {
    await stop();
    throw e;
  }
}
export type Stand = Awaited<ReturnType<typeof setup>>;
export async function clockOffset(stand: Stand) {
  const probes = [];
  for (let i = 0; i < 5; i++) {
    const a = Date.now(),
      { at } = await stand.api<{ at: number }>('clock'),
      b = Date.now();
    probes.push({ serverMinusClientMs: at - (a + b) / 2, uncertaintyMs: (b - a) / 2 });
  }
  return probes.sort((a, b) => a.uncertaintyMs - b.uncertaintyMs)[0];
}
export function launch(engine: string) {
  if (engine === 'firefox')
    return firefox.launch({
      firefoxUserPrefs: {
        'media.peerconnection.ice.loopback': !(args.url ?? process.env.SU_VOICE_URL),
        'media.navigator.streams.fake': true,
        'media.navigator.permission.disabled': true,
        'media.autoplay.default': 0,
        'dom.min_background_timeout_value': 4,
      },
    });
  assert.equal(engine, 'chromium');
  return chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: [
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
}
export async function join(browser: Browser, stand: Stand, name: string, role: Role) {
  const ctx = await browser.newContext(),
    page = await ctx.newPage();
  if (browser.browserType().name() === 'firefox' && !(args.url ?? process.env.SU_VOICE_URL))
    await ctx.grantPermissions(['local-network-access'], { origin: new URL(stand.url).origin });
  page.on('pageerror', (err) => console.error(name, err.message));
  const url = new URL(stand.url);
  url.search = new URLSearchParams({ name, role, source: 'tone' }).toString();
  await page.goto(url.href);
  await page.getByLabel('Ключ стенда').fill(stand.participantToken);
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.getByRole('button', { name: 'Подключиться' }).click();
  await page
    .waitForFunction(() => window.__voice?.ready, {}, { timeout: 12_000 })
    .catch(async (e) => {
      throw Error(
        name + ' join: ' + (await page.locator('#status').textContent()) + ' ' + e.message,
      );
    });
  return { page, ctx, id: await page.evaluate(() => window.__voice.id) };
}
export type Client = Awaited<ReturnType<typeof join>>;
export async function talk(page: Page, on: boolean) {
  return page.evaluate(
    (v) =>
      Promise.race([
        window.__voice.talk(v),
        new Promise<never>((_, fail) => setTimeout(() => fail(Error('talk deadline')), 5000)),
      ]),
    on,
  );
}
export async function reload(c: Client) {
  await c.page.reload({ waitUntil: 'domcontentloaded' });
  await c.page.waitForFunction(() => window.__voice?.ready, {}, { timeout: 5000 });
  c.id = await c.page.evaluate(() => window.__voice.id);
}
export const tracks = (p: Page) => p.evaluate(() => window.__voice.tracks());
export async function report(file: string, data: unknown) {
  const dir = fileURLToPath(new URL('../../../output/voice-spike/', import.meta.url));
  await mkdir(dir, { recursive: true });
  await writeFile(dir + file, JSON.stringify(data, null, 2) + '\n');
}

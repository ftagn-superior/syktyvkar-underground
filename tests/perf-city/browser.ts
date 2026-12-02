import { access, readFile, rm } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  type Browser,
  type CDPSession,
  type Page,
  type Request,
  type Route as HttpRoute,
} from 'playwright';
import { FIRST_PERSON } from '../../apps/client/src/rendering/camera-controller.js';
import type { WorldView } from '../../apps/client/src/rendering/world-view.js';
import type { diagnosticReport } from '../../apps/client/src/ui/diagnostic-report.js';
import { correlateCpu, startCpu } from './cpu.js';
import type { Host } from './host.js';
import {
  isMovement,
  measure,
  measureEntry,
  measureNearResidency,
  type CameraSample,
  type Marker,
  type MemorySample,
  type Position,
  type Probe,
  type Window,
} from './metrics.js';
import type { Mode, Options, Segment } from './options.js';
import { delay, startChild, stopChild, until, writeJson } from './process.js';
import type { Stand } from './stand.js';
import { captureTurnVisuals, checkTurnVisuals } from './visual.js';

type Report = Omit<ReturnType<typeof diagnosticReport>, 'rendering'> & {
  rendering: ReturnType<WorldView['renderingDiagnostics']> | null;
};
type Motion = { connection: string; authoritative: { position: Position } | null; rttMs: number };
declare global {
  interface Window {
    __SU_DEBUG__?: {
      report: () => Report;
      motion: () => Motion;
      perfCamera?: () => CameraSample | undefined;
      perfMemory?: () => Omit<MemorySample, 'jsHeapBytes'>;
      controls?: () => {
        view: string;
        mode: string;
        firstPersonAvailable: boolean;
        pointerLocked: boolean;
      };
    };
    __SU_PERF_CITY__?: {
      nextFrame: () => Promise<number>;
      stop: () => void;
      pending: () => number;
      snapshot: () => Probe;
    };
  }
}

const probePath = fileURLToPath(new URL('page-probe.js', import.meta.url));
const focusTimeout = 240_000;

function webglInfo(page: Page) {
  return page.evaluate(() => {
    const gl = document.querySelector<HTMLCanvasElement>('#world')?.getContext('webgl2');
    if (!gl) return null;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      version: String(gl.getParameter(gl.VERSION)),
      vendor: debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : null,
      renderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : null,
      buffer: { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight },
      attributes: gl.getContextAttributes(),
    };
  });
}

export async function locateChrome(path: string | undefined) {
  const candidates = path
    ? [resolve(path)]
    : process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .filter((directory): directory is string => !!directory)
          .map((directory) => join(directory, 'Google/Chrome/Application/chrome.exe'))
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  for (const candidate of candidates) {
    if (
      await access(candidate).then(
        () => true,
        () => false,
      )
    )
      return candidate;
  }
  throw new Error('Installed Google Chrome was not found; use --chrome <path>');
}

export function chromeFlags(options: Options) {
  return [
    '--kiosk',
    '--force-device-scale-factor=1',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-component-update',
    '--ignore-gpu-blocklist',
    ...(options.smoke
      ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
      : process.platform === 'win32'
        ? ['--use-angle=d3d11']
        : []),
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
  ];
}

const state = (page: Page) =>
  page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    screen: { width: screen.width, height: screen.height },
    hidden: document.hidden,
    canvas: (() => {
      const element = document.querySelector<HTMLCanvasElement>('#world');
      return element ? { width: element.width, height: element.height } : null;
    })(),
  }));

async function waitForKiosk(page: Page, options: Options) {
  const scaling = options.quality === 'economy' ? 1.5 : 1;
  const target = {
    width: options.width,
    height: options.height,
    bufferWidth: Math.floor(options.width / scaling),
    bufferHeight: Math.floor(options.height / scaling),
  };
  await page
    .waitForFunction(
      (target) => {
        const canvas = document.querySelector<HTMLCanvasElement>('#world');
        return (
          canvas &&
          innerWidth === target.width &&
          innerHeight === target.height &&
          devicePixelRatio === 1 &&
          !document.hidden &&
          canvas.width === target.bufferWidth &&
          canvas.height === target.bufferHeight
        );
      },
      target,
      { timeout: 45_000, polling: 100 },
    )
    .catch(async (error) => {
      throw new Error(
        `Chrome viewport or canvas never reached the kiosk target: ${JSON.stringify(await state(page))}`,
        { cause: error },
      );
    });
  const context = await webglInfo(page);
  if (
    !context ||
    context.buffer.width !== target.bufferWidth ||
    context.buffer.height !== target.bufferHeight
  )
    throw new Error(
      `WebGL2 drawing buffer did not reach the kiosk target: ${JSON.stringify(context?.buffer)}`,
    );
  return target;
}

async function clockProbe(page: Page) {
  const probes = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = Date.now();
    const { pageMs, origin, now } = await page.evaluate(() => ({
      pageMs: performance.now(),
      origin: performance.timeOrigin,
      now: Date.now(),
    }));
    const after = Date.now();
    probes.push({
      pageMs,
      utcMs: origin + pageMs,
      pageDateNowMs: now,
      offsetMs: (before + after) / 2 - (origin + pageMs),
      uncertaintyMs: (after - before) / 2,
    });
  }
  return probes.sort((a, b) => a.uncertaintyMs - b.uncertaintyMs)[0];
}

const report = (page: Page) => page.evaluate(() => window.__SU_DEBUG__!.report());
const mark = (page: Page, name: string, sampleMemory = false) =>
  page.evaluate(
    ({ name, sampleMemory }) => {
      const position = window.__SU_DEBUG__!.motion().authoritative?.position ?? null;
      const { startTime: atMs } = performance.mark(name);
      const memory = sampleMemory ? window.__SU_DEBUG__?.perfMemory?.() : undefined;
      const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      return {
        atMs,
        utcMs: performance.timeOrigin + atMs,
        position,
        memory: memory ? { ...memory, jsHeapBytes: heap?.usedJSHeapSize ?? null } : null,
      } satisfies Marker & { memory: MemorySample | null };
    },
    { name, sampleMemory },
  );

async function cameraSample(page: Page) {
  const camera = await page.evaluate(() => window.__SU_DEBUG__?.perfCamera?.());
  if (!camera) throw new Error('Turn routes require client camera diagnostics (S-68 C2 or newer)');
  return camera;
}

function nextFrame(page: Page) {
  return page.evaluate(
    () =>
      window.__SU_PERF_CITY__?.nextFrame() ??
      new Promise<number>((resolve) => requestAnimationFrame(resolve)),
  );
}

function angleDeg(from: number, to: number) {
  return (Math.atan2(Math.sin(to - from), Math.cos(to - from)) * 180) / Math.PI;
}

async function lockFirstPerson(page: Page, x: number, y: number) {
  const canvas = page.locator('#world');
  await page.bringToFront();
  await canvas.focus();
  if ((await page.evaluate(() => window.__SU_DEBUG__?.controls?.().mode)) === 'touch')
    await page.keyboard.press('w'); // The game consumes the input-mode switching press.
  for (let attempt = 0; attempt < 4; attempt++) {
    const ready = await page
      .waitForFunction(() => window.__SU_DEBUG__?.controls?.().firstPersonAvailable, undefined, {
        polling: 100,
        timeout: 7500,
      })
      .then(
        () => true,
        () => false,
      );
    if (!ready) continue;
    const controls = await page.evaluate(() => window.__SU_DEBUG__?.controls?.());
    if (controls?.pointerLocked) return;
    if (controls?.view === 'first-person') await canvas.click({ position: { x, y } });
    else {
      await page.mouse.move(x, y);
      await page.keyboard.press('v');
    }
    const locked = await page
      .waitForFunction(
        () =>
          window.__SU_DEBUG__?.controls?.().pointerLocked &&
          document.pointerLockElement?.id === 'world',
        undefined,
        { polling: 100, timeout: 2500 },
      )
      .then(
        () => true,
        () => false,
      );
    if (locked) return;
  }
  const state = await page.evaluate(() => ({
    controls: window.__SU_DEBUG__?.controls?.(),
    connection: window.__SU_DEBUG__?.motion().connection,
    focus: document.hasFocus(),
    target: document.activeElement?.id,
    lock: document.pointerLockElement?.id,
  }));
  throw new Error(
    'First-person route could not acquire native Pointer Lock: ' + JSON.stringify(state),
  );
}

type ResourceDelayEvidence = {
  path: string;
  interceptedUtcMs: number;
  releasedUtcMs: number | null;
  responseUtcMs: number | null;
  status: number | null;
};

async function holdResource(
  page: Page,
  options: NonNullable<Options['resourceDelay']>,
  signal: AbortSignal,
) {
  const origin = new URL(page.url()).origin;
  const matches = (url: URL) =>
    url.origin === origin &&
    url.pathname.startsWith('/worlds/') &&
    posix.matchesGlob(url.pathname, options.glob);
  let request: Request | undefined;
  let evidence: ResourceDelayEvidence | null = null;
  let pending: Promise<void> | undefined;
  page.on('response', (response) => {
    if (!evidence || response.request() !== request) return;
    evidence.responseUtcMs = Date.now();
    evidence.status = response.status();
  });
  const handler = (route: HttpRoute) => {
    request = route.request();
    const record: ResourceDelayEvidence = (evidence = {
      path: new URL(request.url()).pathname,
      interceptedUtcMs: Date.now(),
      releasedUtcMs: null,
      responseUtcMs: null,
      status: null,
    });
    pending = (async () => {
      try {
        await delay(options.ms, signal);
        record.releasedUtcMs = Date.now();
        await route.continue();
      } catch {
        await route.abort().catch(() => undefined);
      }
    })();
    return pending;
  };
  await page.route(matches, handler, { times: 1 });
  return async () => {
    await page.unroute(matches, handler);
    await pending;
    return { ...options, evidence };
  };
}

async function captureRoute(
  page: Page,
  cdp: CDPSession,
  mode: Mode,
  options: Options,
  out: string,
  signal: AbortSignal,
) {
  const histories: Report['history'][] = [];
  const windows: Window[] = [];
  const visuals: { window: string; frames: Awaited<ReturnType<typeof captureTurnVisuals>> }[] = [];
  const turnRoute = options.route.segments.some((segment) => segment.look || segment.orbitDeg);
  let finishDelay: Awaited<ReturnType<typeof holdResource>> | undefined;
  const anchorX = Math.floor(options.width / 2);
  let mouseX = anchorX;
  const mouseY = Math.floor(options.height / 2);
  const moveMouse = async (x: number) => {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y: mouseY,
      button: 'none',
      buttons: 0,
      modifiers: 0,
      pointerType: 'mouse',
    });
    mouseX = x;
  };
  if (options.route.camera === 'first-person') await lockFirstPerson(page, mouseX, mouseY);
  const capture = async () => {
    const current = await report(page);
    histories.push(current.history);
    await writeJson(join(out, 'history-' + histories.length + '.json'), current.history);
    return current;
  };
  const settle: Segment = {
    name: 'settle',
    holdMs: options.route.settleAfterPlayingMs,
  };
  for (const segment of [settle, ...options.route.segments]) {
    const name = segment.name;
    const keys = segment.keys ?? [];
    if (
      segment.look &&
      !(await page.evaluate(() => window.__SU_DEBUG__?.controls?.().pointerLocked))
    ) {
      await lockFirstPerson(page, anchorX, mouseY);
      mouseX = anchorX;
    }
    const start = await mark(page, `su-perf:${name}:start`);
    const before = segment.look || segment.orbitDeg ? await cameraSample(page) : null;
    let turn: Window['turn'];
    let keyHoldWallMs: number | null = null;
    if (segment.look && before) {
      const { yawDeg } = segment.look;
      const originX = mouseX;
      const pixels = -(yawDeg * Math.PI) / (180 * FIRST_PERSON.sensitivity);
      const time = performance.now();
      do {
        await nextFrame(page);
        const progress = Math.min(1, (performance.now() - time) / segment.holdMs);
        const x = Math.round(originX + pixels * progress);
        if (x !== mouseX) await moveMouse(x);
        if (progress === 1) break;
      } while (!signal.aborted);
      await nextFrame(page);
      let end = await cameraSample(page);
      let corrections = 0;
      const target = before.yaw + (yawDeg * Math.PI) / 180;
      // Real input can be suspended during a long software-rendered frame. Recover
      // the pose so the next passage still starts where the route expects it.
      while (Math.abs(angleDeg(end.yaw, target)) > 1 && corrections < 2) {
        if (!(await page.evaluate(() => window.__SU_DEBUG__?.controls?.().pointerLocked))) {
          await lockFirstPerson(page, anchorX, mouseY);
          mouseX = anchorX;
        }
        await moveMouse(
          mouseX -
            Math.round((angleDeg(end.yaw, target) * Math.PI) / (180 * FIRST_PERSON.sensitivity)),
        );
        corrections++;
        await nextFrame(page);
        end = await cameraSample(page);
      }
      const actual = angleDeg(before.yaw, end.yaw);
      turn = {
        targetDeg: yawDeg,
        observedDeg: actual + 360 * Math.round((yawDeg - actual) / 360),
        wallMs: performance.now() - time,
        corrections,
        start: before,
        end,
      };
    } else if (keys.length) {
      const pressed: string[] = [];
      let sweep = 0,
        latest = before;
      const direction = keys.includes('KeyQ') ? -1 : 1;
      try {
        for (const key of keys) {
          await page.keyboard.down(key);
          pressed.unshift(key);
        }
        const heldAt = performance.now();
        if (segment.orbitDeg && latest) {
          // Leave room for CameraOrbit's 45 ms smoothing tail. Slow RAFs clamp simulated dt,
          // so a fixed 4 s wall-clock hold could compare two different views.
          const releaseAt = segment.orbitDeg - 4.05;
          do {
            await nextFrame(page);
            const current = await cameraSample(page);
            sweep += angleDeg(latest.azimuth, current.azimuth);
            latest = current;
          } while (
            direction * sweep < releaseAt &&
            performance.now() - heldAt < segment.holdMs * 8 &&
            !signal.aborted
          );
        } else await delay(segment.holdMs, signal);
        keyHoldWallMs = performance.now() - heldAt;
      } finally {
        for (const key of pressed) await page.keyboard.up(key).catch(() => undefined);
      }
      if (segment.orbitDeg && before && latest) {
        await delay(250, signal);
        const end = await cameraSample(page);
        turn = {
          targetDeg: direction * segment.orbitDeg,
          observedDeg: sweep + angleDeg(latest.azimuth, end.azimuth),
          wallMs: keyHoldWallMs!,
          start: before,
          end,
        };
      }
    } else if (mode === 'control' && segment.visual) {
      visuals.push({
        window: name,
        frames: await captureTurnVisuals(
          page,
          out,
          name,
          segment.holdMs,
          () => cameraSample(page),
          signal,
        ),
      });
    } else {
      const deadline = performance.now() + segment.holdMs;
      if (segment.drainHistoryAtMs !== undefined) {
        await delay(segment.drainHistoryAtMs, signal);
        await capture();
      }
      await delay(deadline - performance.now(), signal);
    }
    const { memory, ...end } = await mark(page, `su-perf:${name}:end`, turnRoute);
    if (turn)
      console.log(`  ${name}: ${turn.observedDeg.toFixed(1)}° in ${Math.round(turn.wallMs)} ms`);
    else if (isMovement(keys)) {
      const distance =
        start.position && end.position
          ? Math.hypot(end.position.x - start.position.x, end.position.z - start.position.z)
          : null;
      console.log(`  ${name}: ${distance?.toFixed(2) ?? 'unavailable'} m`);
    }
    windows.push({
      name,
      keys,
      requestedMs: segment.holdMs,
      keyHoldWallMs,
      start,
      end,
      ...(turn ? { turn } : {}),
      ...(turnRoute ? { memory } : {}),
    });
    if (name === 'settle' && options.resourceDelay)
      finishDelay = await holdResource(page, options.resourceDelay, signal);
  }
  await page.evaluate(() => window.__SU_PERF_CITY__?.stop());
  const endReport = await capture();
  const resourceDelay = (await finishDelay?.()) ?? null;
  const visual = [];
  for (const { window, frames } of visuals)
    visual.push({ window, frames: await checkTurnVisuals(page, frames) });
  return { histories, windows, endReport, resourceDelay, visual };
}

export function classifyRenderer(renderer: string) {
  if (/swiftshader|llvmpipe|softpipe|software|basic render|swrast|warp\b/i.test(renderer))
    return 'software';
  return renderer && /intel|nvidia|amd|radeon|apple|adreno|iris|virgl/i.test(renderer)
    ? 'hardware'
    : 'unknown';
}

function renderPassport(
  r: NonNullable<Report['rendering']>,
  renderSample: Report['history']['samples']['records'][number] | undefined,
  buffer: { width: number; height: number } | null,
) {
  return {
    quality: r.quality,
    hardwareScaling: r.hardwareScaling,
    buffer,
    reportedBuffer: r.renderSize,
    canvas: r.canvasSize,
    dpr: r.pixelRatio,
    pipeline: r.pipeline,
    bloom: r.bloom,
    shadows: r.shadows,
    shadowMapSize: r.shadows ? r.shadowInvalidations.mapSize : null,
    contextAntialias: r.capabilities.contextAntialias,
    zoom: r.camera.zoom,
    drawRadius: r.streaming.drawRadius,
    cameraMode: r.camera.mode,
    azimuth: r.camera.azimuth,
    pitch: r.camera.pitch,
    beta: r.camera.beta,
    fov: r.camera.fov,
    minZ: r.camera.minZ,
    maxZ: r.camera.maxZ,
    halfWidth: r.camera.halfWidth,
    halfHeight: r.camera.halfHeight,
    hour: r.hour,
    weather: r.weather,
    timeFixed: renderSample?.fields.timeFixed ?? null,
  };
}

async function gracefulClose(
  browser: Browser | undefined,
  process: Awaited<ReturnType<typeof startChild>>,
  cdp?: CDPSession,
) {
  if (cdp) {
    const timeout = new AbortController();
    try {
      await Promise.race([
        cdp
          .send('Browser.close')
          .catch(() => undefined)
          .then(() => process.exited),
        delay(7000, timeout.signal),
      ]);
    } finally {
      timeout.abort();
    }
  }
  const clean = process.settled && (await process.exited).code === 0;
  if (!process.settled) await stopChild(process);
  await browser?.close().catch(() => undefined);
  return clean;
}

export async function runBrowser(
  chrome: string,
  flags: string[],
  profile: string,
  options: Options,
  stand: Stand,
  host: Host,
  mode: Mode,
  out: string,
  signal: AbortSignal,
) {
  const activePort = join(profile, 'DevToolsActivePort');
  await rm(activePort, { force: true });
  const launched = await startChild(
    chrome,
    [...flags, '--user-data-dir=' + profile, 'about:blank'],
    join(out, 'chrome.log'),
  );
  let browser: Browser | undefined, browserCdp: CDPSession | undefined;
  let cleanShutdown = false;
  const abort = () => {
    void browser?.close().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  const result = await (async () => {
    const endpoint = await until(
      async () => {
        const [port, path] = (await readFile(activePort, 'utf8').catch(() => ''))
          .trim()
          .split(/\r?\n/);
        return /^\d+$/.test(port) && path?.startsWith('/devtools/browser/')
          ? `ws://127.0.0.1:${port}${path}`
          : null;
      },
      'Chrome did not publish DevToolsActivePort',
      40_000,
      signal,
      launched,
    );
    browser = await chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: 30_000 });
    browserCdp = await browser.newBrowserCDPSession();
    const browserVersion = (await browserCdp.send('Browser.getVersion')) as {
      product: string;
      protocolVersion: string;
      userAgent: string;
      revision: string;
    };
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(focusTimeout);
    const pageCdp = await context.newCDPSession(page);
    // Xvfb without a desktop window manager cannot resize Chrome's native window.
    if (options.smoke) {
      await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await pageCdp.send('Emulation.setDeviceMetricsOverride', {
        width: options.width,
        height: options.height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: options.width,
        screenHeight: options.height,
      });
    }
    const errors: string[] = [];
    const screenshotErrors: string[] = [];
    const screenshot = (name: string) =>
      page
        .screenshot({ path: join(out, name), timeout: 20_000 })
        .catch((error) => screenshotErrors.push(`${name}: ${error.message}`));
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.origin === stand.url && url.pathname !== '/favicon.ico' && response.status() >= 400)
        errors.push(`HTTP ${response.status()} ${url.pathname}`);
    });
    page.on('console', (message) => {
      if (
        message.type() === 'error' &&
        !message.location().url.endsWith('/favicon.ico') &&
        !message.text().startsWith('Failed to load resource:')
      )
        errors.push(message.text());
    });
    await context.addInitScript(
      ({ origin, quality }) => {
        if (location.origin === origin) localStorage.setItem('su:render-quality:v1', quality);
      },
      { origin: stand.url, quality: options.quality },
    );
    if (mode === 'gpu') await context.addInitScript({ path: probePath });
    const target = new URL('/', stand.url);
    target.search = new URLSearchParams({
      diagnostics: '1',
      initialZoom: String(options.route.url.initialZoom),
      time: String(options.route.url.time),
      weather: options.route.url.weather,
      ...(mode === 'cpu' ? { renderTrace: '1' } : {}),
    }).toString();
    await page.goto(target.href, { waitUntil: 'domcontentloaded' });
    // Record actual visibility transitions in all modes without changing the game loop.
    const visibility = await page.evaluateHandle(() => {
      const changes: { atMs: number; hidden: boolean }[] = [];
      document.addEventListener('visibilitychange', () =>
        changes.push({ atMs: performance.now(), hidden: document.hidden }),
      );
      return changes;
    });
    const joinButton = page.locator('#join:not([disabled])');
    await joinButton.waitFor({ state: 'visible' });
    const lobbyReadyMs = await page.evaluate(() => performance.now());
    const expected = await waitForKiosk(page, options);
    const startViewport = await state(page);
    const windowState = await pageCdp.send('Browser.getWindowForTarget').then(
      (result) => (result as { bounds: { windowState?: string } }).bounds.windowState ?? null,
      () => null,
    );
    await screenshot('start.png');
    const before = await clockProbe(page);
    const cpu =
      mode === 'cpu'
        ? await startCpu(browser, launched.child.pid!, stand.serverPid, out, signal)
        : null;
    const joinMs = await page.evaluate(() => performance.mark('su-perf:join').startTime);
    const route = await (async () => {
      await joinButton.click();
      await page.waitForFunction(
        () => window.__SU_DEBUG__?.motion().connection === 'playing',
        undefined,
        { polling: 100 },
      );
      return captureRoute(page, pageCdp, mode, options, out, signal);
    })().catch(async (error) => {
      await cpu?.finish();
      throw error;
    });
    const cpuData = await cpu?.finish();
    const after = await clockProbe(page);
    const probe =
      mode === 'gpu'
        ? await (async () => {
            await page
              .waitForFunction(() => window.__SU_PERF_CITY__?.pending() === 0, undefined, {
                timeout: 6000,
                polling: 100,
              })
              .catch(() => undefined);
            const data = await page.evaluate(() => window.__SU_PERF_CITY__!.snapshot());
            await writeJson(join(out, 'probe.json'), data);
            return data;
          })()
        : null;
    const endViewport = await state(page);
    const visibilityChanges = await visibility.jsonValue();
    const contextInfo = await webglInfo(page);
    await screenshot('end.png');
    const { endReport, windows, histories } = route;
    const rendering = endReport.rendering;
    if (!rendering) throw new Error('Game renderer unavailable after the route');
    const renderer = contextInfo?.renderer ?? rendering.renderer.renderer;
    const rendererClass = classifyRenderer(renderer);
    const measured = measure(histories, windows, probe);
    const playingAtMs =
      measured.events.find((e) => e.name === 'connection.state' && e.fields.to === 'playing')
        ?.atMs ?? windows[0].start.atMs;
    const passport = renderPassport(
      rendering,
      measured.samples.at(-1),
      contextInfo?.buffer ?? null,
    );
    const issues = new Set<string>();
    const hidden = visibilityChanges.some(
      (x) => x.atMs >= windows[0].start.atMs && x.atMs <= windows.at(-1)!.end.atMs && x.hidden,
    );
    if (hidden || startViewport.hidden || endViewport.hidden) issues.add('page-hidden');
    if (probe?.lost || measured.events.some((e) => e.name === 'graphics.lost'))
      issues.add('context-lost');
    if (windowState !== 'fullscreen') issues.add('kiosk-window-not-fullscreen');
    if (
      !contextInfo ||
      contextInfo.buffer.width !== expected.bufferWidth ||
      contextInfo.buffer.height !== expected.bufferHeight ||
      [startViewport, endViewport].some(
        (v) => v.width !== expected.width || v.height !== expected.height || v.dpr !== 1,
      ) ||
      probe?.viewports.some(
        (v) =>
          v.atMs >= windows[0].start.atMs &&
          v.atMs <= windows.at(-1)!.end.atMs &&
          (v.width !== expected.width || v.height !== expected.height || v.dpr !== 1),
      ) ||
      measured.samples.some(
        (s) =>
          s.atMs >= windows[0].start.atMs &&
          s.atMs < windows.at(-1)!.end.atMs &&
          (s.fields.renderWidth !== expected.bufferWidth ||
            s.fields.renderHeight !== expected.bufferHeight),
      )
    )
      issues.add('render-size-mismatch');
    if (rendererClass !== 'hardware') issues.add(rendererClass + '-renderer');
    if (options.smoke) issues.add('smoke-mode');
    if (
      !/\bIntel\b.*UHD Graphics 620.*Direct3D11/i.test(renderer) ||
      host.platform !== 'win32' ||
      host.physicalCores !== 4 ||
      host.logicalProcessors !== 8 ||
      !host.driver ||
      !(
        /\bT480\b/i.test(host.windows?.family ?? '') ||
        /^20L[56]/i.test(host.model ?? '') ||
        /\bT480\b/i.test(host.model ?? '')
      )
    )
      issues.add('reference-host-mismatch');
    if (host.refreshHz !== options.refreshHz) issues.add('refresh-mismatch');
    if (host.ac !== true) issues.add('ac-power-unverified');
    if (
      host.displayWidth !== 1920 ||
      host.displayHeight !== 1080 ||
      expected.width !== 1920 ||
      expected.height !== 1080 ||
      (host.windows?.appliedDpi != null && host.windows.appliedDpi !== 96)
    )
      issues.add('display-settings-mismatch');
    if (
      !host.powerPlanGuid ||
      !['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'e9a42b02-d5df-448d-aa00-03f14749eb61'].includes(
        host.powerPlanGuid.toLowerCase(),
      )
    )
      issues.add('power-plan-mismatch');
    if (
      options.quality !== rendering.quality ||
      options.route.url.initialZoom !== rendering.camera.zoom ||
      rendering.camera.mode !== (options.route.camera ?? 'overview') ||
      !passport.timeFixed ||
      options.route.url.time !== rendering.hour
    )
      issues.add('render-settings-mismatch');
    if (
      options.route.url.weather === 'clear' &&
      Object.values(rendering.weather).some((v) => Math.abs(v) > 0.001)
    )
      issues.add('weather-mismatch');
    if (
      mode === 'gpu' &&
      !['not-collected', 'unsupported'].includes(endReport.measurements.gpuTimer.status)
    )
      issues.add('built-in-gpu-timer-active');
    if (
      measured.events.some(
        (e) =>
          e.name === 'frame.boundary' &&
          windows.some((w) => e.atMs >= w.start.atMs && e.atMs < w.end.atMs),
      )
    )
      issues.add('frame-boundary');
    if (errors.length) issues.add('browser-errors');
    if (endReport.metrics.occupancy !== 1 || endReport.metrics.connection !== 'playing')
      issues.add('guest-room-mismatch');
    if (
      endReport.publication.worldEpoch !== stand.info.worldEpoch ||
      endReport.publication.layoutHash !== stand.info.layoutHash ||
      endReport.publication.layoutRevision !== stand.info.layoutRevision
    )
      issues.add('publication-changed');
    const passes = measured.windows.filter((w) => isMovement(w.keys));
    if (passes.some((p) => (p.distanceM ?? 0) < 1)) issues.add('distance-short');
    for (const { name, turn, distanceM } of measured.windows) {
      if (!turn) continue;
      const tolerance = turn.start.mode === 'first-person' ? 1 : 12;
      if (Math.abs(turn.observedDeg - turn.targetDeg) > tolerance || (distanceM ?? Infinity) > 0.25)
        issues.add('turn-path-mismatch');
      if (turn.corrections && /^turn/.test(name)) issues.add('turn-input-interrupted');
    }
    if (windows.some((w) => w.turn) && measured.windows.some((w) => w.coverage.aboveReadyFrames))
      issues.add('shown-radius-exceeds-ready');
    if (route.visual.some((w) => w.frames.some((f) => f.possibleBlankFrame)))
      issues.add('possible-blank-frame');
    const delayed = route.resourceDelay?.evidence;
    if (route.resourceDelay && !delayed) issues.add('delayed-resource-not-requested');
    else if (
      delayed &&
      (!delayed.releasedUtcMs ||
        !delayed.responseUtcMs ||
        delayed.status === null ||
        delayed.status >= 400)
    )
      issues.add('delayed-resource-incomplete');
    const resourceArrivalMs = delayed?.responseUtcMs
      ? delayed.responseUtcMs - endReport.history.clock.timeOriginUtcMs - before.offsetMs
      : null;
    const cpuResult = cpuData
      ? await correlateCpu(
          out,
          cpuData,
          measured,
          {
            before,
            after,
            timeOriginUtcMs: endReport.history.clock.timeOriginUtcMs,
          },
          host,
        )
      : null;
    if (
      cpuResult &&
      (!cpuResult.logicalCountersAvailable ||
        cpuResult.traceIssue ||
        cpuResult.traceDataLoss ||
        cpuResult.profileSamples === null ||
        (cpuResult.traceClockSpreadMs ?? Infinity) > 1 ||
        cpuResult.utcClockDriftMs > 5)
    )
      issues.add('cpu-diagnostics-incomplete');
    const resources = endReport.streaming?.resources;
    const entryResources = histories
      .flatMap((h) => h.samples.records)
      .filter((s) => s.name === 'network.sample' && s.atMs <= playingAtMs)
      .sort((a, b) => a.atMs - b.atMs)
      .at(-1);
    return {
      endReport,
      issues: [...issues],
      browser: {
        ...browserVersion,
        chrome,
        flags,
        renderer,
        rendererClass,
        webgl: contextInfo,
        timerSupported: rendering.capabilities.timerQuerySupported,
        emulatedViewport: options.smoke,
        windowState,
        startViewport,
        endViewport,
        visibilityChanges,
        probeDisjointEvents: probe?.disjointEvents ?? null,
        probeContextLost: probe?.lost ?? null,
        errors: [...new Set(errors)].slice(0, 100),
        screenshotErrors,
      },
      render: passport,
      entry: {
        ...measureEntry(histories, probe, joinMs, playingAtMs),
        lobbyReadyMs,
        joinMs,
        playingMs: playingAtMs,
        playingObservedMs: windows[0].start.atMs,
        resourceSampleAtMs: entryResources?.atMs ?? null,
        downloads: entryResources?.fields.downloads ?? null,
        cacheHits: entryResources?.fields.cacheHits ?? null,
        responseBodyBytes: entryResources?.fields.responseBodyBytes ?? null,
        endResources: resources
          ? {
              downloads: resources.downloads,
              cacheHits: resources.cacheHits,
              responseBodyBytes: resources.responseBodyBytes,
            }
          : null,
      },
      delayedResource: route.resourceDelay && {
        ...route.resourceDelay,
        responsePageMs: resourceArrivalMs,
        // A short HTTP-to-render window for inspecting the handoff alongside its frame IDs.
        followingFrameIds:
          resourceArrivalMs === null
            ? []
            : measured.frames
                .filter((f) => f.atMs >= resourceArrivalMs && f.atMs < resourceArrivalMs + 2000)
                .map((f) => f.frameId),
      },
      visual: route.visual,
      nearResidency: measureNearResidency(histories, windows, measured.events),
      spawn: windows[0].start.position,
      rttMs: await page.evaluate(() => window.__SU_DEBUG__!.motion().rttMs),
      frames: measured.frames,
      passages: measured.windows,
      cpu: cpuResult,
    };
  })().finally(async () => {
    signal.removeEventListener('abort', abort);
    cleanShutdown = await gracefulClose(browser, launched, browserCdp);
  });
  return { ...result, cleanShutdown };
}

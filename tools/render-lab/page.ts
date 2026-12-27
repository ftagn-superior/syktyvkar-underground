import { duration, routes, type Route } from './camera';
import { open, type Mode, type Stats } from './runtime';

const canvas = document.querySelector('canvas')!;
const options = new URLSearchParams(location.search);
const mode = (options.get('mode') ?? 'B') as Mode;
const route = (options.get('route') ?? 'zoom3') as Route;
const measure = options.has('bench');
if (!['0', 'A', 'B', 'C'].includes(mode) || !routes.includes(route))
  throw Error('Unknown mode or route');

async function start() {
  const worker = mode === 'C' ? new Worker('./worker.js', { type: 'module' }) : null;
  function message<T>(body: object, transfer: Transferable[] = []) {
    return new Promise<{ value: T; main: number }>((resolve, reject) => {
      const start = performance.now();
      let posted = 0;
      worker!.onerror = (e) => reject(Error(e.message));
      worker!.onmessage = (event) => {
        const begin = performance.now();
        const value = event.data;
        if (value.error) reject(Error(value.error));
        else resolve({ value, main: posted + (performance.now() - begin) });
      };
      worker!.postMessage(body, transfer);
      posted = performance.now() - start;
    });
  }
  const driver = worker ? undefined : await open(canvas, mode, measure);
  const target = worker ? canvas.transferControlToOffscreen() : undefined;
  const { renderer, mapVersion, timer } =
    driver ??
    (
      await message<Pick<NonNullable<typeof driver>, 'renderer' | 'mapVersion' | 'timer'>>(
        { canvas: target, measure },
        [target!],
      )
    ).value;
  async function step(index: number, fade?: boolean) {
    const res = driver
      ? { value: await driver.step(route, index, fade), main: 0 }
      : await message<Stats>({ route, index, fade });
    const { work, ...s } = res.value;
    return {
      index,
      ...s,
      main: driver ? work : res.main,
      worker: driver ? null : work,
    };
  }
  const initial = await step(0);
  const fullMs = performance.now();
  if (!measure) {
    const animate = async () => {
      const index = Math.min(duration * 60, Math.floor((performance.now() - fullMs) * 0.06));
      await step(index);
      if (index < duration * 60) requestAnimationFrame(animate);
    };
    requestAnimationFrame(animate);
  }
  async function capture() {
    if (!worker) return canvas.toDataURL();
    const { value } = await message<Blob>({ capture: true });
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(value);
    });
  }
  return { capture, info: { mode, route, renderer, mapVersion, timer, initial, fullMs }, step };
}
Object.assign(window, { lab: start() });

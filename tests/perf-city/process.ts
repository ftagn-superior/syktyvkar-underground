import { spawn, type ChildProcess } from 'node:child_process';
import { open, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export const delay = (ms: number, signal?: AbortSignal) =>
  ms > 0 ? sleep(ms, undefined, { signal }) : Promise.resolve();

export async function writeJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}

export async function startChild(
  command: string,
  args: string[],
  log: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean; signal?: AbortSignal } = {},
) {
  options.signal?.throwIfAborted();
  const fd = await open(log, 'a');
  try {
    const child = spawn(command, args, {
      ...options,
      windowsHide: true,
      stdio: ['ignore', fd.fd, fd.fd],
    });
    let settled = false;
    const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>(
      (resolve) => {
        child.once('error', (error) => {
          settled = true;
          resolve({ code: null, signal: null, error });
        });
        child.once('exit', (code, signal) => {
          settled = true;
          resolve({ code, signal });
        });
      },
    );
    return {
      child,
      exited,
      get settled() {
        return settled;
      },
      log,
    };
  } finally {
    await fd.close();
  }
}

export type Child = Awaited<ReturnType<typeof startChild>>;

export async function expectSuccess(process: Child) {
  const result = await process.exited;
  if (result.code !== 0)
    throw new Error(
      `Process failed (${result.error?.message ?? result.signal ?? result.code}); see ${process.log}`,
    );
}

export async function stopChild(process: Child, graceMs = 8000) {
  if (process.settled) return;
  await terminate(process.child, process.exited, graceMs);
}

async function terminate(child: ChildProcess, exited: Child['exited'], graceMs: number) {
  child.kill();
  const timer = new AbortController();
  try {
    const done = await Promise.race([
      exited.then(() => true),
      delay(graceMs, timer.signal).then(() => false),
    ]);
    if (!done) {
      child.kill('SIGKILL');
      await exited;
    }
  } finally {
    timer.abort();
  }
}

export async function until<T>(
  read: () => Promise<T | null>,
  message: string,
  timeoutMs: number,
  signal: AbortSignal,
  process?: Child,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    if (process?.settled) {
      await expectSuccess(process);
      throw new Error(`Process exited before readiness; see ${process.log}`);
    }
    const value = await read();
    if (value !== null) return value;
    await delay(200, signal);
  }
  throw new Error(message);
}

import { execFile } from 'node:child_process';
import { arch, cpus, availableParallelism, release, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const winScript = fileURLToPath(
  new URL('../../tools/perf-city/win-counters.ps1', import.meta.url),
);
export const powershell = 'powershell.exe';
export const psFlags = [
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-File',
  winScript,
];
type Video = {
  name: string;
  driver: string;
  width: number;
  height: number;
  refreshHz: number | null;
};
type WindowsHost = {
  model: string;
  manufacturer: string;
  family: string | null;
  cpu: string[];
  physicalCores: number;
  logicalProcessors: number;
  osVersion: string;
  osBuild: string;
  ramBytes: number;
  ac: boolean | null;
  powerLine: string | null;
  powerPlan: string;
  powerPlanGuid: string;
  appliedDpi: number | null;
  video: Video[];
};

export async function inspectHost() {
  let windows: WindowsHost | null = null;
  let windowsStatus = 'Windows CIM counters are unavailable on this OS';
  if (process.platform === 'win32') {
    try {
      const { stdout } = await promisify(execFile)(powershell, [...psFlags, '-HostInfo'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 25_000,
      });
      windows = JSON.parse(stdout);
      windowsStatus = 'reported';
    } catch (error) {
      windowsStatus = error instanceof Error ? error.message : String(error);
    }
  }
  const video =
    windows?.video.find((v) => /UHD Graphics 620/i.test(v.name) && (v.refreshHz ?? 0) > 1) ??
    windows?.video.find((v) => (v.refreshHz ?? 0) > 1) ??
    null;
  return {
    platform: process.platform,
    arch: arch(),
    osRelease: release(),
    model: windows?.model ?? null,
    cpu: windows?.cpu ?? [...new Set(cpus().map((cpu) => cpu.model))],
    physicalCores: windows?.physicalCores ?? null,
    logicalProcessors: windows?.logicalProcessors ?? cpus().length,
    availableParallelism: availableParallelism(),
    ramBytes: windows?.ramBytes ?? totalmem(),
    ac: windows?.ac ?? null,
    powerPlan: windows?.powerPlan ?? null,
    powerPlanGuid: windows?.powerPlanGuid ?? null,
    refreshHz: video?.refreshHz ?? null,
    gpu: video?.name ?? null,
    driver: video?.driver ?? null,
    displayWidth: video?.width ?? null,
    displayHeight: video?.height ?? null,
    windows,
    windowsStatus,
  };
}

export type Host = Awaited<ReturnType<typeof inspectHost>>;

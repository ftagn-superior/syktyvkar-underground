import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    releaseFixturesDirectory: string;
  }
}

export default async function setup(project: TestProject) {
  const directory = await mkdtemp(join(tmpdir(), 'su-release-fixtures-'));
  project.provide('releaseFixturesDirectory', directory);
  return () => rm(directory, { recursive: true, force: true });
}

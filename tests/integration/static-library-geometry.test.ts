import { flatRingBlockRelease, RING_BLOCK_FIXTURE_TIMEOUT } from '../helpers/ring-block-release.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { createAuthoritativeWorld } from '../../packages/simulation/src/server.js';
import { readRelease } from '../helpers/static-extraction.js';
import type { Vec3 } from '../../packages/contracts/src/index.js';

it(
  'preserves capsule access at historical gates, fence corners, routes and spawns',
  async () => {
    const bytes = await readFile('tests/fixtures/static-library-v1/passages.json.gz');
    const evidence: { probes: { label: string; point: Vec3; clear: boolean }[] } = JSON.parse(
      gunzipSync(bytes).toString('utf8'),
    );
    expect(evidence.probes).toHaveLength(1898);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      'ac133cebffb0d53bd6ba84bf31c455cfe52ca6355638df5ff90b1687f4c8fbd0',
    );
    const { world } = await readRelease(await flatRingBlockRelease());
    const physics = await createAuthoritativeWorld({ ...world, initialItems: [] });
    try {
      const differences = evidence.probes.flatMap(({ label, point, clear }) => {
        const current = !!physics.findSpawn(undefined, [point]);
        return current === clear ? [] : [{ label, point, before: clear, after: current }];
      });
      expect(differences).toEqual([]);
    } finally {
      physics.dispose();
    }
  },
  RING_BLOCK_FIXTURE_TIMEOUT,
);

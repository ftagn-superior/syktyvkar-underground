import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  assertRingSupportGeometryUnchanged,
  readRevalidatedRingTerrainInputs,
} from '../../tools/world-build/src/ring-terrain-revalidation.js';

describe('production source revalidation for existing terrain authoring', () => {
  it('accepts metadata and lighting edits while rejecting changed generated contacts', async () => {
    const catalog = JSON.parse(
      await readFile(
        'content/worlds/ring-block/terrain-candidate/model-classification.json',
        'utf8',
      ),
    ) as Parameters<typeof assertRingSupportGeometryUnchanged>[0];
    const observed = {
      catalogFile: 'content/buildings/ring-block/catalog.json',
      catalogSha256: catalog.catalogSha256,
      models: catalog.models.map((model) => ({
        assetId: model.assetId,
        source: { ...model.source, descriptorSha256: '1'.repeat(64), recipeSha256: '2'.repeat(64) },
        evidence: { modelInputSha256: model.evidence.modelInputSha256 },
      })),
    } as Parameters<typeof assertRingSupportGeometryUnchanged>[1];
    expect(() => assertRingSupportGeometryUnchanged(catalog, observed)).not.toThrow();
    observed.models[0].evidence.modelInputSha256 = '0'.repeat(64);
    expect(() => assertRingSupportGeometryUnchanged(catalog, observed)).toThrow(
      /Generated support geometry changed/,
    );
  });

  it('refuses to apply the historical support approval after the live registry changes', async () => {
    await expect(readRevalidatedRingTerrainInputs()).rejects.toThrow(
      'Registered ring models changed',
    );
  }, 90_000);
});

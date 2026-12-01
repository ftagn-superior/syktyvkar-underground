import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  validateWorldLayoutSnapshot,
  type WorldLayoutSnapshot,
} from '../../packages/contracts/src/index.js';
import { hash } from '../../packages/world-release/src/index.js';
import {
  readRingTerrainCandidate,
  RING_TERRAIN_CANDIDATE_DIRECTORY as directory,
} from '../../tools/world-build/src/ring-terrain-candidate.js';
import { validateFoundationSupportRule } from '../../packages/terrain-build/src/private-data.js';
import { readRingAnchorDecisions } from '../../tools/world-build/src/ring-anchor-authoring.js';
import type { RingKitSupportDecision } from '../../tools/world-build/src/ring-kit-authoring.js';
import type {
  RingModelSupportCatalog,
  RingKitSupportCandidate,
} from '../../tools/world-build/src/ring-support-authoring.js';
import type { readFullRingTerrainInputs } from '../../tools/world-build/src/ring-full-terrain.js';
import type { readRingTerrainPadInputs } from '../../tools/world-build/src/ring-pads.js';
const historicalLayout = process.env.SU_TEST_HISTORICAL_MAP_LAYOUT;
export const hasHistoricalRingLayout = !!historicalLayout;

/** The original, untracked layout from S-45 is used only for the historical geography checks. */
export async function readHistoricalRingLayout(expected: string): Promise<WorldLayoutSnapshot> {
  if (!historicalLayout) throw new Error('SU_TEST_HISTORICAL_MAP_LAYOUT is required');
  const snapshot: unknown = await pinned(historicalLayout, expected);
  validateWorldLayoutSnapshot(snapshot);
  return snapshot;
}

// The terrain algorithm tests use recorded authoring inputs and their original pins.
async function pinned(file: string, expected: string) {
  const bytes = await readFile(file);
  assert.equal(hash(bytes), expected, `Historical grid input changed: ${file}`);
  return JSON.parse(bytes.toString());
}

export async function readRecordedRingTerrainInputs() {
  const { inputs } = JSON.parse(
    await readFile(`${directory}/full-terrain-provenance.json`, 'utf8'),
  );
  const supportPath = `${directory}/model-supports.json`;
  const { decisions, modelClassificationSha256, candidateRulesSha256 } = await pinned(
    `${directory}/kit-support-decisions.json`,
    inputs[`${directory}/kit-support-decisions.json`],
  );
  const recorded = await pinned(
    `${directory}/model-classification.json`,
    modelClassificationSha256,
  );
  assert.equal(recorded.supportsSha256, inputs[supportPath]);
  const { rules } = await pinned(supportPath, recorded.supportsSha256);
  const catalog: RingModelSupportCatalog = {
    formatVersion: 1,
    status: 'unapplied-authoring-inputs',
    models: recorded.models,
    rules: rules.map(validateFoundationSupportRule),
  };
  const kits: RingKitSupportDecision[] = decisions.map((decision: RingKitSupportDecision) => ({
    ...decision,
    rule: validateFoundationSupportRule(decision.rule),
  }));
  const candidates: RingKitSupportCandidate[] = (
    await pinned(`${directory}/kit-support-candidates.json`, candidateRulesSha256)
  ).models;
  return { catalog, kits, candidates };
}

export async function readRevalidatedPadFixture(): Promise<
  Awaited<ReturnType<typeof readRingTerrainPadInputs>>
> {
  const config = JSON.parse(await readFile(`${directory}/ring-pads.json`, 'utf8'));
  assert.equal(config.sourceGrid, 'pilot-grid-4m.json');
  await pinned(`${directory}/${config.sourceGrid}`, config.sourceGridSha256);
  const { rules } = await pinned(`${directory}/model-supports.json`, config.supportRulesSha256);
  return {
    base: await readRingTerrainCandidate('pilot'),
    rules: rules.map(validateFoundationSupportRule),
    config,
  };
}

export async function readRevalidatedFullGridFixture(): Promise<
  Awaited<ReturnType<typeof readFullRingTerrainInputs>>
> {
  const config = JSON.parse(await readFile(`${directory}/full-terrain-pads.json`, 'utf8'));
  assert.equal(config.sourceGrid, 'full-grid-4m.json');
  const [, snapshot, inheritedBuildings, inheritedPublic] = await Promise.all([
    pinned(`${directory}/${config.sourceGrid}`, config.sourceGridSha256),
    readHistoricalRingLayout(config.sourceExportSha256),
    pinned(`${directory}/${config.buildingPads.file}`, config.buildingPads.sha256),
    pinned(`${directory}/${config.publicPads.file}`, config.publicPads.sha256),
  ]);
  const { catalog, kits } = await readRecordedRingTerrainInputs();
  const anchors = await readRingAnchorDecisions(catalog);
  return {
    base: await readRingTerrainCandidate('full'),
    snapshot,
    inheritedBuildings,
    inheritedPublic,
    config,
    catalog,
    kits,
    anchors,
  };
}

import {
  canonicalJson,
  changedWorldGraphicsGroups,
  validateGraphicsCoverage,
  type StaticObjectInstance,
  type WorldDefinition,
  type WorldManifest,
} from '@su/contracts';
import { selectSupportRule } from '@su/terrain-build/supports';
import { terrainSupportId, type AuthoringRelease } from './release.js';
export function staticChangeIds(release: AuthoringRelease, owner: StaticObjectInstance) {
  const result = new Set([owner.entityId]);
  if (release.terrain?.formatVersion === 2) {
    const rule = selectSupportRule(release.terrain.supports, owner);
    if (rule) {
      result.add(terrainSupportId(release.definition.worldId, owner.entityId, 'foundation'));
      for (const approach of rule.approaches ?? [])
        result.add(
          terrainSupportId(release.definition.worldId, owner.entityId, `approach:${approach.id}`),
        );
    }
  }
  return result;
}
/** Only this owner and its declared derived geometry may differ in a live operation. */
export function expectedStaticChange(
  release: AuthoringRelease,
  before: { definition: WorldDefinition; manifest: WorldManifest },
  candidate: { world: WorldDefinition; publication: { manifest: WorldManifest } },
  owner: StaticObjectInstance,
) {
  const derived = new Set<string>();
  const terrain = release.terrain;
  const rule =
    terrain?.formatVersion === 2 ? selectSupportRule(terrain.supports, owner) : undefined;
  if (rule) {
    derived.add(terrainSupportId(candidate.world.worldId, owner.entityId, 'foundation'));
    for (const approach of rule.approaches ?? [])
      derived.add(
        terrainSupportId(candidate.world.worldId, owner.entityId, `approach:${approach.id}`),
      );
  }
  const allowed = new Set([owner.entityId, ...derived]);
  if (!expectedStaticWorldChange(before.definition, candidate.world, allowed)) return false;
  const next = candidate.publication.manifest;
  if (
    canonicalJson(
      before.manifest.graphics && {
        sourceVersion: before.manifest.graphics.sourceVersion,
        policyVersion: before.manifest.graphics.policyVersion,
      },
    ) !==
    canonicalJson(
      next.graphics && {
        sourceVersion: next.graphics.sourceVersion,
        policyVersion: next.graphics.policyVersion,
      },
    )
  )
    return false;
  try {
    if (before.manifest.graphics)
      validateGraphicsCoverage(
        before.definition,
        before.manifest.grid,
        before.manifest.graphics.groups,
      );
    if (next.graphics) validateGraphicsCoverage(candidate.world, next.grid, next.graphics.groups);
  } catch {
    return false;
  }
  const affected = new Set(
    [...(before.manifest.graphics?.groups ?? []), ...(next.graphics?.groups ?? [])]
      .filter((g) => g.memberIds.some((id) => allowed.has(id)))
      .map((g) => g.groupId),
  );
  if (changedWorldGraphicsGroups(before.manifest, next).some((id) => !affected.has(id)))
    return false;
  for (const group of before.manifest.graphics?.groups ?? []) {
    if (affected.has(group.groupId)) continue;
    for (const resource of group.far.resources)
      for (const path of [resource.modelFile, resource.partsFile])
        if (before.manifest.files[path] !== next.files[path]) return false;
  }
  const priorSupports = before.manifest.generatedSupports ?? {};
  const nextSupports = next.generatedSupports ?? {};
  for (const id of new Set([...Object.keys(priorSupports), ...Object.keys(nextSupports)])) {
    if (
      !derived.has(id) &&
      canonicalJson(priorSupports[id] ?? null) !== canonicalJson(nextSupports[id] ?? null)
    )
      return false;
  }
  if (
    canonicalJson(before.manifest.grid) !== canonicalJson(next.grid) ||
    before.manifest.worldFile !== next.worldFile
  )
    return false;
  for (const id of new Set([...Object.keys(before.manifest.assets), ...Object.keys(next.assets)])) {
    if (derived.has(id)) continue;
    const prior = before.manifest.assets[id],
      after = next.assets[id];
    if (
      !prior ||
      !after ||
      canonicalJson(prior) !== canonicalJson(after) ||
      (before.definition.buildingAssets[id] !== candidate.world.buildingAssets[id] &&
        canonicalJson(before.definition.buildingAssets[id]) !==
          canonicalJson(candidate.world.buildingAssets[id]))
    )
      return false;
    for (const file of [prior.modelFile, prior.collisionFile, prior.partsFile])
      if (file && before.manifest.files[file] !== next.files[file]) return false;
  }
  return before.manifest.files[before.manifest.worldFile] === next.files[next.worldFile];
}

export function expectedStaticWorldChange(
  before: WorldDefinition,
  after: WorldDefinition,
  allowed: ReadonlySet<string>,
) {
  const protectedWorld = ({ buildings, buildingAssets: _assets, ...header }: WorldDefinition) => ({
    header,
    buildings: buildings
      .filter((i) => !allowed.has(i.entityId))
      .sort((a, b) => a.entityId.localeCompare(b.entityId)),
  });
  const priorWorld = protectedWorld(before),
    nextWorld = protectedWorld(after);
  if (
    canonicalJson(priorWorld.header) !== canonicalJson(nextWorld.header) ||
    priorWorld.buildings.length !== nextWorld.buildings.length ||
    priorWorld.buildings.some((building, index) => {
      const nextBuilding = nextWorld.buildings[index];
      return building !== nextBuilding && canonicalJson(building) !== canonicalJson(nextBuilding);
    })
  )
    return false;
  for (const id of new Set([
    ...Object.keys(before.buildingAssets),
    ...Object.keys(after.buildingAssets),
  ])) {
    if (
      !allowed.has(id) &&
      before.buildingAssets[id] !== after.buildingAssets[id] &&
      canonicalJson(before.buildingAssets[id]) !== canonicalJson(after.buildingAssets[id])
    )
      return false;
  }
  return true;
}

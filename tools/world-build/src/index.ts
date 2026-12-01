import {
  VisualGroupBuilder,
  visualTemplate,
  type VisualSource,
  type VisualTemplate,
} from '@su/visual-build';
import { silhouette } from './visual-source.js';
import { mergeParts } from './merge.js';
import { copyFile, readFile, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, sep } from 'node:path';
import { validateBytes } from 'gltf-validator';
import {
  BUS_FILE_MAX_BYTES,
  BUS_MAP_FILE,
  BUS_NETWORK_FILE,
  validateBusNetwork,
  WORLD_FORMAT_VERSION,
  GRAPHICS_POLICY_VERSION,
  type WorldManifest,
  type ItemCatalog,
  validateWorld,
  validateWorldCell,
  validateBuildingPhysicsAsset,
  validateTerrainGrid,
  type BuildingPhysicsAsset,
  type WorldHeader,
  type WorldCell,
  createWorldGrid,
  worldCellBounds,
  cellsIntersectingBounds,
  mergeWorldCells,
  validateWorldHeader,
  WORLD_RESOURCE_LIMITS,
  type WorldDefinition,
  type WorldSource,
  type TreeRenderRecipe,
  type StaticLightSource,
  type BuildingParts,
  type TerrainGrid,
  validateWorldPlacementAssets,
  type WorldPlacementPolicy,
} from '@su/contracts';
import {
  createWorldPublication,
  writeWorldPublication,
  writeAuthoringMetadata,
  pruneWorldPublication,
  jsonBytes,
  authoringMetadata,
  hash,
} from '@su/world-release';
import { encodeStaticGlb, staticMeshBounds } from './glb.js';
import { compileStaticAsset } from '@su/terrain-build/assets';
import { prepareTerrainBuildContext, rectangle } from '@su/terrain-build';
import {
  TERRAIN_GENERATOR_VERSION,
  TERRAIN_GENERATOR_VERSION_V2,
  validateFoundationSupportRule,
  validateTerrainCoverage,
  validateTerrainPrivateData,
  type TerrainPrivateData,
  type FoundationSupportRuleV2,
  type TerrainPlacementModel,
} from '@su/terrain-build/private-data';
import { createGroundTerrain, type GroundTerrainSpacing } from './ground-terrain.js';
import { buildTerrainTiles } from './terrain-tiles.js';
import { generateHouse, type HouseRecipe } from './house.js';
import { generateStreamingCells } from './streaming-lab.js';
import {
  generateFootprint,
  generateGround,
  type FootprintRecipe,
  type GroundRecipe,
} from './city.js';
import { generateKit, type KitRecipe } from './kit.js';
import { treeRenderRecipe } from './tree-instances.js';
import { buildTerrainAuthoring } from './terrain-authoring.js';
import {
  readTerrainReleaseSource,
  assertTerrainReleaseIdentity,
  type TerrainReleaseIdentity,
} from './terrain-release-source.js';
import {
  readWorldModelSources,
  createWorldModelCatalog,
  writeWorldModelCatalog,
  readPlacementPolicySource,
} from './model-catalog.js';

/** Миры, которые собирает `pnpm world:build`. Первый обслуживается сервером по умолчанию. */
export const WORLDS = ['ring-block', 'physics-lab', 'streaming-lab', 'terrain-lab'] as const;
const generators = {
  house: (id: string, recipe: unknown) => generateHouse(id, recipe as HouseRecipe),
  footprint: (id: string, recipe: unknown) => generateFootprint(id, recipe as FootprintRecipe),
  ground: (id: string, recipe: unknown) => generateGround(id, recipe as GroundRecipe),
  kit: (id: string, recipe: unknown) => generateKit(id, recipe as KitRecipe),
};

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
function sourceFile(directory: string, path: unknown): string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.includes('\\') ||
    path.split('/').some((p) => p === '' || p === '.' || p === '..')
  )
    throw new Error('Asset file paths must be relative to their source directory');
  const absolute = resolve(directory, path);
  if (!absolute.startsWith(resolve(directory) + sep))
    throw new Error('Asset source path escapes its directory');
  return absolute;
}

async function compileAsset(
  assetId: string,
  descriptorPath: string,
  groundRecipe?: GroundRecipe,
  visuals?: Map<string, VisualTemplate>,
) {
  const descriptor = await readJson(descriptorPath);
  if (descriptor.formatVersion !== 1 || (!groundRecipe && descriptor.assetId !== assetId))
    throw new Error(`Invalid asset descriptor: ${assetId}`);
  if (descriptor.renderMode !== undefined && descriptor.renderMode !== 'thin-instance')
    throw new Error(`Unsupported asset render mode: ${assetId}`);
  const directory = dirname(descriptorPath);
  let model: Uint8Array | undefined, physics: BuildingPhysicsAsset;
  let treeParts: BuildingParts | undefined;
  let tree: TreeRenderRecipe | undefined;
  let lights: StaticLightSource[] | undefined;
  let glow = false;
  const kind = descriptor.source?.kind;
  const generator = Object.hasOwn(generators, kind)
    ? generators[kind as keyof typeof generators]
    : undefined;
  if (generator) {
    const recipe = groundRecipe ?? (await readJson(sourceFile(directory, descriptor.source.file)));
    const raw = generator(assetId, { ...recipe, merge: false });
    const generated = { ...raw, parts: recipe.merge ? mergeParts(raw.parts) : raw.parts };
    if (visuals) {
      visuals.set(
        assetId,
        silhouette(
          assetId,
          kind,
          { ...recipe, merge: false },
          raw.parts,
          'lights' in raw ? (raw.lights as StaticLightSource[]) : [],
        ),
      );
    }
    physics = generated.physics;
    if ('lights' in generated) lights = generated.lights as StaticLightSource[] | undefined;
    glow = generated.parts.some((part) => part.glow);
    if (kind === 'kit') tree = treeRenderRecipe(assetId, recipe);
    if (assetId.startsWith('tree-') && !tree)
      throw new Error(`Tree must use the current instancing profile: ${assetId}`);
    if (tree) {
      physics = { ...physics, bounds: staticMeshBounds(generated.parts) };
      treeParts = {
        formatVersion: 1,
        assetId,
        tree,
        parts: generated.parts.map(({ partId, role, occlusionGroup }, nodeIndex) => ({
          partId,
          role,
          occlusionGroup,
          nodeIndex,
        })),
      };
    } else model = encodeStaticGlb(generated.parts);
  } else if (descriptor.source?.kind === 'glb') {
    if (visuals) throw new Error(`Imported GLB requires an explicit HLOD silhouette: ${assetId}`);
    model = await readFile(sourceFile(directory, descriptor.source.file));
    physics = validateBuildingPhysicsAsset(
      await readJson(sourceFile(directory, descriptor.source.collisionFile)),
    );
    if (physics.assetId !== assetId) throw new Error('Imported collision asset ID mismatch');
  } else throw new Error(`Unsupported asset source: ${assetId}`);
  return compileBytes(assetId, model, physics, treeParts, descriptor.renderMode, {
    ...(lights ? { lights } : {}),
    ...(glow ? { glow: true as const } : {}),
  });
}

async function compileBytes(
  assetId: string,
  model: Uint8Array | undefined,
  physics: BuildingPhysicsAsset,
  treeParts?: BuildingParts,
  renderMode?: BuildingParts['renderMode'],
  visuals?: Pick<BuildingParts, 'lights' | 'glow'>,
) {
  if (model !== undefined) {
    if (model.byteLength > WORLD_RESOURCE_LIMITS.modelBytes)
      throw new Error(`Model byte limit: ${assetId}`);
    const validation = await validateBytes(model, { uri: `${assetId}.glb`, writeTimestamp: false });
    if (validation.issues.numErrors)
      throw new Error(
        `Invalid glTF ${assetId}: ${validation.issues.messages
          .filter((m) => m.code)
          .slice(0, 5)
          .map((m) => m.message)
          .join('; ')}`,
      );
  }
  return compileStaticAsset(assetId, model, physics, treeParts, renderMode, visuals);
}

export interface BuildWorldOptions {
  graphicsPolicy?: WorldSource['graphicsPolicy'];
  /** Explicit historical flat build or separately authored terrain candidate. */
  terrainRelease?: false;
  /** Opt in only for a new authored transport release. */
  physicsPacks?: boolean;
  /** Separate immutable authoring catalog and explicit placement policy. */
  modelCatalogOutput?: string;
  terrainVariant?: 'hill' | 'flat';
  /** Explicit output-only candidate. Rules are private inputs, never prebuilt foundations. */
  groundTerrain?: {
    spacing: GroundTerrainSpacing;
    grid?: TerrainGrid;
    /** Add bare ground around the source recipe. A 20 m design grid has its own explicit lattice. */
    extendToWorldBounds?: true;
    supports?: FoundationSupportRuleV2[];
    placementModels?: TerrainPlacementModel[];
    /** Reviewed offline changes for a new authored release, never startup adjustments. */
    header?: Pick<WorldHeader, 'bounds' | 'spawnPoints' | 'initialItems'> &
      Partial<Pick<WorldHeader, 'landmarks'>>;
    statics?: WorldDefinition['entities'];
    seedY?: Record<string, number>;
  };
}

/** Compile source inputs in memory. Canonical pins are checked only when publishing. */
export async function prepareWorldBuild(
  source = 'content/worlds/ring-block/world.json',
  output?: string,
  options: BuildWorldOptions = {},
) {
  const authored = (await readJson(source)) as WorldSource;
  if (
    authored.formatVersion !== WORLD_FORMAT_VERSION ||
    !Array.isArray(authored.cells) ||
    authored.cells.length > 10_000 ||
    typeof authored.assetCatalog !== 'string' ||
    typeof authored.itemCatalog !== 'string'
  )
    throw new Error(
      `World source must use formatVersion ${WORLD_FORMAT_VERSION}, cells, itemCatalog and assetCatalog`,
    );
  const buildGraphics = (options.graphicsPolicy ?? authored.graphicsPolicy) === 'two-level';
  if (authored.worldId === 'ring-block' && !buildGraphics)
    throw new Error('ring-block requires full graphics coverage');
  const sourceDirectory = dirname(resolve(source));
  let canonicalTerrain: Awaited<ReturnType<typeof readTerrainReleaseSource>> | undefined;
  if (authored.terrainRelease !== undefined && options.terrainRelease !== false) {
    if (authored.terrain || authored.generator || options.groundTerrain || options.terrainVariant)
      throw new Error(
        'Canonical terrain cannot compete with another generator; use terrainRelease:false for an explicit override',
      );
    canonicalTerrain = await readTerrainReleaseSource(
      source,
      authored.worldId,
      authored.terrainRelease,
    );
    if (
      options.physicsPacks !== undefined &&
      options.physicsPacks !== canonicalTerrain.options.physicsPacks
    )
      throw new Error(
        'Canonical terrain fixes its physics transport; use terrainRelease:false for an explicit override',
      );
    options = { ...canonicalTerrain.options, ...options };
  }
  if (
    options.groundTerrain &&
    (authored.terrain || authored.generator || (!canonicalTerrain && output === undefined))
  )
    throw new Error('Ground terrain requires an explicit output and a non-generated flat source');
  const supportRules = options.groundTerrain?.supports;
  if (supportRules !== undefined) {
    if (!Array.isArray(supportRules)) throw new Error('Ground terrain supports must be an array');
    supportRules.forEach(validateFoundationSupportRule);
  }
  if (authored.terrain && authored.generator)
    throw new Error('Terrain and world generators cannot compete');
  const itemCatalogFile = resolve(sourceDirectory, authored.itemCatalog);
  const itemCatalog = await readJson(itemCatalogFile);
  const bounds = options.groundTerrain?.header?.bounds ?? authored.bounds;
  const grid = createWorldGrid(bounds, authored.cellSize ?? 125);
  const terrain = authored.terrain
    ? buildTerrainAuthoring(
        authored,
        grid,
        itemCatalog,
        await readJson(sourceFile(sourceDirectory, authored.terrain.heightfield)),
        await readJson(sourceFile(sourceDirectory, authored.terrain.surfaces)),
        await readJson(sourceFile(sourceDirectory, authored.terrain.anchors)),
        options.terrainVariant ?? 'hill',
      )
    : undefined;
  const base: WorldHeader = {
    formatVersion: WORLD_FORMAT_VERSION,
    worldId: authored.worldId,
    bounds,
    simulation: authored.simulation,
    spawnPoints:
      options.groundTerrain?.header?.spawnPoints ?? terrain?.spawnPoints ?? authored.spawnPoints,
    itemCatalog,
    initialItems:
      options.groundTerrain?.header?.initialItems ?? terrain?.initialItems ?? authored.initialItems,
    // Необязательное поле не записывается вовсе, чтобы не менять хеши миров без подписей.
    ...((options.groundTerrain?.header?.landmarks ?? authored.landmarks)
      ? { landmarks: options.groundTerrain?.header?.landmarks ?? authored.landmarks }
      : {}),
    ...(authored.routes ? { routes: authored.routes } : {}),
  };
  // For a canonical release, the catalog used to validate seed references is
  // chosen at publication time. It can be a historical catalog during items:sync.
  if (!canonicalTerrain) validateWorldHeader(base);
  const outputDirectory = output ?? `dist/worlds/${base.worldId}`;
  const catalogPath = resolve(sourceDirectory, authored.assetCatalog);
  const modelSources = await readWorldModelSources(catalogPath);
  const policySource = await readPlacementPolicySource(source, authored, modelSources);
  const runtimeAssetIds: Record<string, string[]> = Object.fromEntries(
    Object.keys(modelSources.models).map((id) => [id, []]),
  );
  for (const id of terrain?.assets.keys() ?? [])
    if (Object.hasOwn(modelSources.models, id))
      throw new Error(`Terrain asset conflicts with catalog: ${id}`);
  let authoredCells: WorldCell[];
  if (authored.generator) {
    if (authored.generator.kind !== 'streaming-lab' || authored.cells.length !== 0)
      throw new Error('A generated world must use only the streaming-lab generator');
    authoredCells = generateStreamingCells(authored);
  } else {
    if (authored.cells.length === 0 && !terrain) throw new Error('World source requires cells');
    authoredCells = await Promise.all(
      authored.cells.map(async (path) =>
        validateWorldCell(await readJson(sourceFile(sourceDirectory, path))),
      ),
    );
  }
  if (new Set(authoredCells.map((cell) => cell.cellId)).size !== authoredCells.length)
    throw new Error('Duplicate world cell ID');
  if (authored.entities?.length)
    authoredCells.push({
      formatVersion: 2,
      cellId: 'source-statics',
      statics: authored.entities,
      buildings: [],
    });
  const merged = mergeWorldCells(authoredCells);
  const seedY = options.groundTerrain?.seedY;
  if (seedY) {
    const ids = new Set(merged.buildings.map((instance) => instance.entityId));
    for (const [id, y] of Object.entries(seedY))
      if (!ids.has(id) || !Number.isFinite(y))
        throw new Error(`Invalid explicit terrain seed height: ${id}`);
  }
  for (const rule of supportRules ?? []) {
    if (!Object.hasOwn(modelSources.models, rule.assetId))
      throw new Error(`Unknown terrain support asset: ${rule.assetId}`);
  }
  const visualTemplates = new Map<string, VisualTemplate>();
  const buildings: WorldDefinition['buildings'] = [];
  const fixedInstanceIds: string[] = [...(terrain?.fixed ?? [])];
  const compiled = new Map<string, Awaited<ReturnType<typeof compileAsset>>>();
  let privateTerrain: TerrainPrivateData | undefined = terrain?.privateData;
  for (const [id, asset] of terrain?.assets ?? []) {
    compiled.set(id, await compileBytes(id, encodeStaticGlb(asset.parts), asset.physics));
    visualTemplates.set(
      id,
      visualTemplate(id.startsWith('terrain-') ? 'ground' : 'support', asset.parts),
    );
  }
  for (const instance of [...merged.buildings, ...(terrain?.buildings ?? [])]) {
    if (terrain?.assets.has(instance.assetId)) {
      buildings.push(instance);
      continue;
    }
    if (!Object.hasOwn(modelSources.models, instance.assetId))
      throw new Error(`Unknown building asset ${instance.assetId}`);
    const { path: descriptorPath, descriptor } = modelSources.models[instance.assetId];
    if (descriptor.source?.kind !== 'ground') {
      buildings.push(
        seedY && Object.hasOwn(seedY, instance.entityId)
          ? { ...instance, position: { ...instance.position, y: seedY[instance.entityId] } }
          : instance,
      );
      if (!compiled.has(instance.assetId))
        compiled.set(
          instance.assetId,
          await compileAsset(
            instance.assetId,
            descriptorPath,
            undefined,
            buildGraphics ? visualTemplates : undefined,
          ),
        );
      continue;
    }
    // Ground alone is partitioned; all city building identities and source refs stay intact.
    const q = instance.rotation;
    if (Math.abs(q.x) + Math.abs(q.y) + Math.abs(q.z) > 1e-8 || Math.abs(q.w - 1) > 1e-8)
      throw new Error('Ground tiling requires axis-aligned source placement');
    const recipe = (await readJson(
      sourceFile(dirname(descriptorPath), descriptor.source.file),
    )) as GroundRecipe;
    const extent = {
      min: {
        x: recipe.min[0] + instance.position.x,
        y: -recipe.depth + instance.position.y,
        z: recipe.min[1] + instance.position.z,
      },
      max: {
        x: recipe.max[0] + instance.position.x,
        y: 0.05 + instance.position.y,
        z: recipe.max[1] + instance.position.z,
      },
    };
    if (options.groundTerrain) {
      if (privateTerrain) throw new Error('Ground terrain requires exactly one source ground');
      const converted = createGroundTerrain(
        recipe,
        instance,
        options.groundTerrain.spacing,
        options.groundTerrain.spacing === 20 ? options.groundTerrain.grid : undefined,
      );
      if (options.groundTerrain.grid && options.groundTerrain.spacing !== 20) {
        const explicit = validateTerrainGrid(options.groundTerrain.grid);
        const original = converted.grid;
        const extended = options.groundTerrain.extendToWorldBounds === true;
        if (
          explicit.spacing !== original.spacing ||
          (extended
            ? explicit.origin.x > original.origin.x ||
              explicit.origin.z > original.origin.z ||
              explicit.origin.x + (explicit.columns - 1) * explicit.spacing <
                recipe.max[0] + instance.position.x ||
              explicit.origin.z + (explicit.rows - 1) * explicit.spacing <
                recipe.max[1] + instance.position.z ||
              !Number.isInteger((original.origin.x - explicit.origin.x) / explicit.spacing) ||
              !Number.isInteger((original.origin.z - explicit.origin.z) / explicit.spacing)
            : explicit.columns !== converted.grid.columns ||
              explicit.rows !== converted.grid.rows ||
              explicit.origin.x !== converted.grid.origin.x ||
              explicit.origin.z !== converted.grid.origin.z)
        )
          throw new Error(
            'Explicit terrain grid must match the ground extent and selected spacing, or explicitly extend its lattice',
          );
        converted.grid = structuredClone(explicit);
      }
      if (options.groundTerrain.extendToWorldBounds && !options.groundTerrain.grid)
        throw new Error('Terrain extension requires an explicit height grid');
      validateTerrainGrid(converted.grid);
      validateTerrainCoverage(converted.grid, base.bounds);
      privateTerrain = validateTerrainPrivateData({
        formatVersion: supportRules === undefined ? 1 : 2,
        generatorVersion:
          supportRules === undefined ? TERRAIN_GENERATOR_VERSION : TERRAIN_GENERATOR_VERSION_V2,
        worldId: base.worldId,
        grid: converted.grid,
        supports: supportRules ?? [],
      });
      const context = prepareTerrainBuildContext(converted.grid, converted.surfaces);
      for (const cellId of cellsIntersectingBounds(
        base.bounds,
        grid,
        options.groundTerrain.extendToWorldBounds ? base.bounds : extent,
      )) {
        const cell = worldCellBounds(base.bounds, grid, cellId);
        const assetId = `${instance.assetId}-${cellId.replace('_', '-')}`;
        const boundary = rectangle(
          (cell.min.x + cell.max.x) / 2,
          (cell.min.z + cell.max.z) / 2,
          cell.max.x - cell.min.x,
          cell.max.z - cell.min.z,
        );
        const tiles = buildTerrainTiles({
          assetId,
          grid: converted.grid,
          surfaces: converted.surfaces,
          context,
          boundary,
          color: converted.color,
          merge: recipe.merge === true,
          worldBounds: base.bounds,
        });
        for (const { suffix, asset, visual } of tiles) {
          const id = assetId + suffix;
          const entityId = `${instance.entityId}-${cellId}${suffix}`;
          if (compiled.has(id) || Object.hasOwn(modelSources.models, id))
            throw new Error(`Terrain asset conflicts with catalog: ${id}`);
          // Terrain vertices are in world coordinates, including any source ground translation.
          buildings.push({
            entityId,
            assetId: id,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          });
          fixedInstanceIds.push(entityId);
          compiled.set(id, asset);
          visualTemplates.set(id, visual);
          runtimeAssetIds[instance.assetId].push(id);
        }
      }
      continue;
    }
    for (const cellId of cellsIntersectingBounds(base.bounds, grid, extent)) {
      const cell = worldCellBounds(base.bounds, grid, cellId);
      const assetId = `${instance.assetId}-${cellId.replace('_', '-')}`;
      const tile: GroundRecipe = {
        ...recipe,
        min: [
          Math.max(extent.min.x, cell.min.x) - instance.position.x,
          Math.max(extent.min.z, cell.min.z) - instance.position.z,
        ],
        max: [
          Math.min(extent.max.x, cell.max.x) - instance.position.x,
          Math.min(extent.max.z, cell.max.z) - instance.position.z,
        ],
      };
      fixedInstanceIds.push(`${instance.entityId}-${cellId}`);
      buildings.push({ ...instance, entityId: `${instance.entityId}-${cellId}`, assetId });
      compiled.set(
        assetId,
        await compileAsset(
          assetId,
          descriptorPath,
          tile,
          buildGraphics ? visualTemplates : undefined,
        ),
      );
      if (!runtimeAssetIds[instance.assetId].includes(assetId))
        runtimeAssetIds[instance.assetId].push(assetId);
    }
  }
  if (options.groundTerrain && !privateTerrain) throw new Error('Ground terrain source is missing');
  if (options.groundTerrain?.placementModels) {
    if (privateTerrain?.formatVersion !== 2)
      throw new Error('Runtime terrain placement requires v2 supports');
    privateTerrain = validateTerrainPrivateData({
      ...privateTerrain,
      placementModels: options.groundTerrain.placementModels,
      placementGroundIds: [...fixedInstanceIds].sort(),
    });
  }
  // A catalog model is available even when this seed has no instance of it yet.
  for (const [assetId, { path, descriptor }] of Object.entries(modelSources.models)) {
    if (descriptor.source.kind !== 'ground') {
      runtimeAssetIds[assetId] = [assetId];
      if (!compiled.has(assetId))
        compiled.set(
          assetId,
          await compileAsset(assetId, path, undefined, buildGraphics ? visualTemplates : undefined),
        );
    }
  }
  for (const rule of supportRules ?? [])
    if (!compiled.has(rule.assetId))
      throw new Error(`Terrain support requires a published model asset: ${rule.assetId}`);
  const world: WorldDefinition = {
    ...base,
    entities: options.groundTerrain?.statics ?? merged.statics,
    buildings,
    buildingAssets: Object.fromEntries([...compiled].map(([id, asset]) => [id, asset.physics])),
  };
  if (!canonicalTerrain) validateWorld(world);
  const visualSource: VisualSource = {
    formatVersion: 1,
    policyVersion: GRAPHICS_POLICY_VERSION,
    worldId: world.worldId,
    templates: Object.fromEntries(visualTemplates),
  };
  const visualBytes = buildGraphics ? jsonBytes(visualSource) : undefined,
    visualHash = visualBytes ? hash(visualBytes) : undefined;
  const graphics = buildGraphics
    ? new VisualGroupBuilder().build(world, grid, visualSource, visualHash)
    : undefined;
  const terrainBytes = privateTerrain ? jsonBytes(privateTerrain) : undefined;
  const terrainHash = terrainBytes ? hash(terrainBytes) : undefined;
  return {
    world,
    grid,
    compiled: Object.fromEntries(compiled),
    physicsPacks: options.physicsPacks,
    graphics,
    fixedInstanceIds,
    terrainBytes,
    terrainHash,
    visualBytes,
    visualHash,
    canonicalTerrain,
    itemCatalogFile,
    sourceDirectory,
    outputDirectory,
    modelSources,
    runtimeAssetIds,
    terrainAssetIds: [...(terrain?.assets.keys() ?? [])],
    policySource,
    modelCatalogDirectory:
      options.modelCatalogOutput ??
      (output ? resolve(outputDirectory, 'model-catalog') : `dist/model-catalogs/${base.worldId}`),
  };
}

type PreparedWorldBuild = Awaited<ReturnType<typeof prepareWorldBuild>>;

function preparedPublication(
  prepared: PreparedWorldBuild,
  itemCatalog = prepared.world.itemCatalog,
) {
  const { grid, compiled, graphics, physicsPacks, fixedInstanceIds, terrainHash, visualHash } =
    prepared;
  // The world publication validates the definition, including seed references and the header budget.
  const world = { ...prepared.world, itemCatalog };
  const publication = createWorldPublication(world, grid, compiled, { graphics, physicsPacks });
  const metadata = authoringMetadata(
    world,
    publication.manifest,
    fixedInstanceIds,
    terrainHash ? { file: `private/terrain.${terrainHash}.json`, sha256: terrainHash } : undefined,
    visualHash
      ? { file: `private/visual-source.${visualHash}.json`, sha256: visualHash }
      : undefined,
  );
  const identity: TerrainReleaseIdentity = {
    assetReleaseVersion: metadata.assetReleaseVersion,
    seedVersion: metadata.seedVersion,
    mapVersion: publication.manifest.mapVersion,
  };
  return { world, publication, identity };
}

/** Reuse the compiled city when proving a catalog change against a canonical pin. */
export function releaseIdentity(
  prepared: PreparedWorldBuild,
  itemCatalog: ItemCatalog,
): TerrainReleaseIdentity {
  if (!prepared.canonicalTerrain)
    throw new Error('Catalog substitution requires a canonical terrain release');
  return preparedPublication(prepared, itemCatalog).identity;
}

export async function buildWorld(
  source = 'content/worlds/ring-block/world.json',
  output?: string,
  options: BuildWorldOptions = {},
): Promise<WorldManifest> {
  const prepared = await prepareWorldBuild(source, output, options);
  const { world, publication, identity } = preparedPublication(prepared);
  const {
    canonicalTerrain,
    compiled,
    fixedInstanceIds,
    modelSources,
    runtimeAssetIds,
    terrainAssetIds,
    policySource,
    sourceDirectory,
    outputDirectory,
    terrainBytes,
    visualBytes,
    modelCatalogDirectory,
  } = prepared;
  if (canonicalTerrain) assertTerrainReleaseIdentity(identity, canonicalTerrain.expected);
  const modelCatalog = createWorldModelCatalog(
    modelSources,
    publication.manifest,
    identity.assetReleaseVersion,
    runtimeAssetIds,
    terrainAssetIds,
  );
  const placementPolicy: WorldPlacementPolicy | undefined = policySource
    ? {
        formatVersion: 1,
        worldId: world.worldId,
        assetReleaseVersion: modelCatalog.assetReleaseVersion,
        assetIds: [...policySource.assetIds].sort(),
      }
    : undefined;
  if (placementPolicy)
    validateWorldPlacementAssets(
      placementPolicy,
      modelCatalog,
      publication.manifest,
      world,
      Object.fromEntries(
        Object.entries(compiled).map(([assetId, asset]) => [
          assetId,
          JSON.parse(new TextDecoder().decode(asset.parts)),
        ]),
      ),
      fixedInstanceIds,
    );
  await writeWorldPublication(publication, outputDirectory);
  await writeAuthoringMetadata(
    world,
    publication.manifest,
    fixedInstanceIds,
    outputDirectory,
    terrainBytes,
    visualBytes,
  );
  await writeBusFiles(sourceDirectory, outputDirectory);
  await writeWorldModelCatalog(modelCatalog, modelCatalogDirectory, placementPolicy);
  const manifest = publication.manifest;
  return manifest;
}
/**
 * Автобусы входят в выпуск мира отдельными файлами рядом с manifest: сервер и клиент не
 * читают `content/`. Источник — `bus-network/` рядом с world.json (`pnpm world:bus:network`);
 * без него прежние файлы удаляются, и автобусов в мире нет.
 */
export async function writeBusFiles(
  sourceDirectory: string,
  outputDirectory: string,
): Promise<void> {
  for (const [from, to] of [
    ['network.json', BUS_NETWORK_FILE],
    ['map.json', BUS_MAP_FILE],
  ] as const) {
    const source = resolve(sourceDirectory, 'bus-network', from);
    const target = resolve(outputDirectory, to);
    const size = await stat(source).then(
      (s) => s.size,
      () => undefined,
    );
    if (size === undefined) {
      await rm(target, { force: true });
      continue;
    }
    if (size > BUS_FILE_MAX_BYTES) throw new Error(`Bus file is too large: ${source}`);
    if (to === BUS_NETWORK_FILE && !validateBusNetwork(JSON.parse(await readFile(source, 'utf8'))))
      throw new Error(`Invalid bus network: ${source}`);
    await copyFile(source, target);
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const worldId of WORLDS) {
    const manifest = await buildWorld(
      `content/worlds/${worldId}/world.json`,
      `dist/worlds/${worldId}`,
      { modelCatalogOutput: `dist/model-catalogs/${worldId}` },
    );
    const removed = await pruneWorldPublication(`dist/worlds/${worldId}`);
    console.log(
      `World ${manifest.worldId}: ${manifest.mapVersion.slice(0, 12)} (${Object.keys(manifest.assets).length} assets, ${removed} obsolete files removed)`,
    );
  }
}

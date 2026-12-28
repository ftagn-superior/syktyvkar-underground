import HavokPhysics from '@babylonjs/havok';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';
import { Vector3, Quaternion } from '@babylonjs/core/Maths/math.vector.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import { HavokPlugin } from '@babylonjs/core/Physics/v2/Plugins/havokPlugin.js';
import { PhysicsBody } from '@babylonjs/core/Physics/v2/physicsBody.js';
import {
  PhysicsShapeBox,
  PhysicsShapeCapsule,
  type PhysicsShape,
} from '@babylonjs/core/Physics/v2/physicsShape.js';
import {
  PhysicsMotionType,
  PhysicsPrestepType,
} from '@babylonjs/core/Physics/v2/IPhysicsEnginePlugin.js';
import { PhysicsEngine } from '@babylonjs/core/Physics/v2/physicsEngine.js';
import { PhysicsRaycastResult } from '@babylonjs/core/Physics/physicsRaycastResult.js';
import { ShapeCastResult } from '@babylonjs/core/Physics/shapeCastResult.js';
import { ProximityCastResult } from '@babylonjs/core/Physics/proximityCastResult.js';
import '@babylonjs/core/Physics/v2/physicsEngineComponent.js';
import '@babylonjs/core/Physics/joinedPhysicsEngineComponent.js';
import { BuildingColliders } from './building-colliders.js';
import { createItemShape } from './item-shapes.js';
import {
  queryItemSupports,
  queryShapeSupports,
  type ItemSupportSweep,
} from './item-support-query.js';
import { HavokContacts } from './havok-contacts.js';
import { SimulatedCharacter, MAX_PLAYER_SLOPE_COSINE } from './simulated-character.js';
import { plain, rotation, vector } from './physics-pose.js';
import {
  canonicalJson,
  buildingBounds,
  ITEM_REACH,
  GROUND_ANIMATION_SPACE,
  initialItemState,
  itemShapeParts,
  itemSupportDistance,
  type ItemType,
  type ItemState,
  type ItemPose,
  type ItemError,
  type StaticPlacementError,
  validPose,
  type EntityDefinition,
  type PlayerState,
  type Quat,
  type SimulationSnapshot,
  type LocalSimulationSnapshot,
  type WorldHeader,
  type StaticEntityDefinition,
  type BuildingInstance,
  type BuildingPhysicsAsset,
  type Vec3,
  type WorldDefinition,
} from '@su/contracts';

export type WasmBinary = ArrayBuffer | Uint8Array;
// A module is shared; each world owns and releases its own Havok world and bodies.
let havokModule: ReturnType<typeof HavokPhysics> | undefined;
function loadHavok(wasmBinary?: WasmBinary) {
  return (havokModule ??= HavokPhysics(
    wasmBinary
      ? {
          wasmBinary:
            wasmBinary instanceof Uint8Array ? Uint8Array.from(wasmBinary).buffer : wasmBinary,
        }
      : {},
  ));
}
const identity = (): Quat => ({ x: 0, y: 0, z: 0, w: 1 });
const PLAYER_SPAWN_PENETRATION = 0.005;
const ITEM_PLACEMENT_PENETRATION = 0.01;

export type PlayerSpawnFailure =
  | 'INVALID_POSITION'
  | 'OUT_OF_BOUNDS'
  | 'BLOCKED'
  | 'NO_SUPPORT'
  | 'UNSTABLE_SUPPORT'
  | 'STEEP_SUPPORT';
export type PlayerSpawnCheck = { ok: true } | { ok: false; reason: PlayerSpawnFailure };

interface BodyRecord {
  node: TransformNode;
  body: PhysicsBody;
  shape: PhysicsShape;
  definition: Omit<EntityDefinition, 'kind'> & { kind: 'obstacle' | 'item' };
  revision: number;
  item?: ItemState;
  recovering?: boolean;
}
type ItemBodyRecord = BodyRecord & { item: ItemState };
/** Renderer-free physics adapter. Only advance() can advance the common world. */
export class PhysicsWorld {
  readonly engine: NullEngine;
  readonly scene: Scene;
  readonly plugin: HavokPlugin;
  readonly physics: PhysicsEngine;
  readonly characters = new Map<string, SimulatedCharacter>();
  readonly objects = new Map<string, BodyRecord>();
  /** The same records indexed for dynamic work; static city geometry never enters these loops. */
  private readonly items = new Map<string, ItemBodyRecord>();
  readonly remotePlayers = new Map<
    string,
    { node: TransformNode; body: PhysicsBody; shape: PhysicsShape }
  >();
  readonly spawnShape: PhysicsShapeCapsule;
  private animationSpaceShape?: PhysicsShapeBox;
  readonly gravity: Vector3;
  private buildings: BuildingColliders;
  private staticReferences = new Map<
    string,
    { version: string; signature: string; references: number; building: boolean }
  >();
  disposed = false;
  private readonly contacts?: HavokContacts;
  constructor(
    readonly definition: WorldDefinition | WorldHeader,
    havok: Awaited<ReturnType<typeof HavokPhysics>>,
    readonly prediction: boolean,
  ) {
    this.engine = new NullEngine({
      renderWidth: 1,
      renderHeight: 1,
      textureSize: 1,
      deterministicLockstep: false,
      lockstepMaxSteps: 1,
    });
    this.scene = new Scene(this.engine);
    this.scene.useRightHandedSystem = true;
    this.gravity = vector(definition.simulation.gravity);
    this.plugin = new HavokPlugin(true, havok);
    if (!prediction) this.contacts = new HavokContacts(this.plugin, this.items);
    this.scene.enablePhysics(this.gravity, this.plugin);
    this.physics = this.scene.getPhysicsEngine() as PhysicsEngine;
    this.spawnShape = this.createPlayerCapsule();
    this.buildings = new BuildingColliders(this.scene);
    try {
      if ('entities' in definition) {
        for (const item of definition.entities) this.retainStatic(item, 'initial');
        if (!prediction)
          for (const seed of definition.initialItems) this.addItem(initialItemState(seed));
        for (const instance of definition.buildings) {
          const asset = definition.buildingAssets[instance.assetId];
          if (!asset) throw new Error(`Unknown building asset: ${instance.assetId}`);
          this.retainStatic(instance, 'initial', asset);
        }
      } else {
        if (!prediction) throw new Error('Authoritative physics requires the complete world');
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  /** Call between fixed steps. A reference is held by each connected cell. */
  retainStatic(
    item: StaticEntityDefinition | BuildingInstance,
    version: string,
    asset?: BuildingPhysicsAsset,
  ): void {
    if (this.disposed) throw new Error('Physics world is disposed');
    const signature = canonicalJson(item);
    const existing = this.staticReferences.get(item.entityId);
    if (existing) {
      if (existing.version !== version || existing.signature !== signature)
        throw new Error(`Conflicting static entity/version: ${item.entityId}`);
      existing.references++;
      return;
    }
    if (
      this.objects.has(item.entityId) ||
      this.characters.has(item.entityId) ||
      this.remotePlayers.has(item.entityId)
    )
      throw new Error(`Occupied entity ID: ${item.entityId}`);
    if ('assetId' in item) {
      if (!asset) throw new Error(`Missing collider: ${item.assetId}`);
      if (asset.colliders.length) this.buildings.add(item, asset);
    } else this.objects.set(item.entityId, this.createBody(item));
    this.staticReferences.set(item.entityId, {
      version,
      signature,
      references: 1,
      building: 'assetId' in item,
    });
  }
  releaseStatic(entityId: string): void {
    const entry = this.staticReferences.get(entityId);
    if (!entry || --entry.references > 0) return;
    this.staticReferences.delete(entityId);
    if (entry.building) this.buildings.remove(entityId);
    else {
      const record = this.objects.get(entityId)!;
      record.body.dispose();
      record.shape.dispose();
      record.node.dispose();
      this.objects.delete(entityId);
    }
  }
  staticDiagnostics() {
    return {
      entities: this.staticReferences.size,
      references: [...this.staticReferences.values()].reduce(
        (sum, entry) => sum + entry.references,
        0,
      ),
      buildings: this.buildings.diagnostics(),
      bodies: this.physics.getBodies().length,
      items: this.items.size,
      remotePlayers: this.remotePlayers.size,
    };
  }
  private createBody(
    definition: Omit<EntityDefinition, 'kind'> & { kind: 'obstacle' | 'item' },
    itemType?: ItemType,
  ): BodyRecord {
    const node = new TransformNode(definition.entityId, this.scene);
    node.position.copyFrom(vector(definition.position));
    node.rotationQuaternion = Quaternion.Identity();
    const dynamic = definition.kind === 'item';
    const body = new PhysicsBody(
      node,
      dynamic
        ? this.prediction
          ? PhysicsMotionType.ANIMATED
          : PhysicsMotionType.DYNAMIC
        : PhysicsMotionType.STATIC,
      false,
      this.scene,
    );
    const shape = itemType
      ? createItemShape(itemType, this.scene)
      : new PhysicsShapeBox(
          Vector3.Zero(),
          Quaternion.Identity(),
          vector(definition.size),
          this.scene,
        );
    shape.material = { friction: definition.friction, restitution: definition.restitution };
    body.shape = shape;
    if (dynamic && !this.prediction) {
      body.setMassProperties({ mass: definition.mass });
      body.setLinearDamping(0.15);
      body.setAngularDamping(0.3);
      body.setCollisionCallbackEnabled(true);
    }
    return { node, body, shape, definition, revision: 0 };
  }
  private createPlayerCapsule(): PhysicsShapeCapsule {
    const { height, radius } = this.definition.simulation.character;
    return new PhysicsShapeCapsule(
      new Vector3(0, height / 2 - radius, 0),
      new Vector3(0, -height / 2 + radius, 0),
      radius,
      this.scene,
    );
  }
  createCharacter(id: string, position: Vec3, state?: PlayerState) {
    const character = new SimulatedCharacter(id, position, this.definition, this.scene, state);
    this.contacts?.watchCharacter(id, character.controller, character.body);
    this.characters.set(id, character);
    return character;
  }
  setCharacterSpeedScale(id: string, speedScale: number): boolean {
    return this.characters.get(id)?.setSpeedScale(speedScale) ?? false;
  }
  removeCharacter(id: string) {
    this.contacts?.impacts.clear(true);
    this.characters.get(id)?.controller.dispose();
    this.characters.delete(id);
  }
  state(id: string): PlayerState {
    const player = this.characters.get(id);
    if (!player) throw new Error(`Unknown character: ${id}`);
    return player.state();
  }
  private itemState(record: ItemBodyRecord): ItemState {
    return {
      ...record.item,
      entityId: record.definition.entityId,
      kind: 'item',
      revision: record.revision,
      position: plain(record.node.position),
      rotation: rotation(record.node.rotationQuaternion ?? Quaternion.Identity()),
      velocity: plain(record.body.getLinearVelocity()),
      angularVelocity: plain(record.body.getAngularVelocity()),
    };
  }
  snapshot(): SimulationSnapshot {
    if (this.prediction) throw new Error('Authoritative snapshot requires the full server world');
    return {
      scope: 'authoritative',
      players: Array.from(this.characters.values(), (character) => character.state()),
      items: Array.from(this.items.values(), (record) => this.itemState(record)),
    };
  }
  /** Restoring through public controller construction drops stale contact manifolds. */
  restoreCharacter(state: PlayerState) {
    this.removeCharacter(state.entityId);
    this.createCharacter(state.entityId, state.position, state);
  }
  teleport(body: PhysicsBody, node: TransformNode, position: Vec3, q: Quat = identity()) {
    this.contacts?.impacts.clear(true);
    node.position.copyFrom(vector(position));
    node.rotationQuaternion = new Quaternion(q.x, q.y, q.z, q.w);
    node.computeWorldMatrix(true);
    const prestep = body.getPrestepType();
    body.setPrestepType(PhysicsPrestepType.TELEPORT);
    this.plugin.setPhysicsBodyTransformation(body, node);
    body.setPrestepType(prestep);
    body.setLinearVelocity(Vector3.Zero());
    body.setAngularVelocity(Vector3.Zero());
  }
  /** Conservative X/Z bounds of the pending path, including turns between answers. */
  hasNearbyProxy(path: Iterable<PlayerState>): boolean {
    if (!this.remotePlayers.size && !this.items.size) return false;
    let left = Infinity,
      right = -Infinity,
      back = Infinity,
      front = -Infinity;
    for (const {
      position: { x, z },
    } of path) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      back = Math.min(back, z);
      front = Math.max(front, z);
    }
    const { radius } = this.definition.simulation.character;
    const near = ({ x, z }: Vec3, size: number) => {
      const margin = 1 + radius + size;
      return x >= left - margin && x <= right + margin && z >= back - margin && z <= front + margin;
    };
    for (const { node } of this.remotePlayers.values())
      if (near(node.position, radius)) return true;
    for (const { node, definition } of this.items.values()) {
      const { x, y, z } = definition.size;
      if (near(node.position, Math.hypot(x, y, z) / 2)) return true;
    }
    return false;
  }
  setRemoteSnapshot(snapshot: LocalSimulationSnapshot | SimulationSnapshot, ownId: string) {
    if (!this.prediction) throw new Error('Remote proxies belong to prediction');
    const ids = new Set(snapshot.items.map((i) => i.entityId));
    for (const id of this.items.keys()) if (!ids.has(id)) this.removeItem(id);
    for (const item of snapshot.items) {
      const record = this.items.get(item.entityId);
      if (!record) {
        this.addItem(item);
        continue;
      }
      this.teleport(record.body, record.node, item.position, item.rotation);
      record.revision = item.revision;
      record.item = item;
    }
    const active = new Set(
      snapshot.players.filter((p) => p.entityId !== ownId).map((p) => p.entityId),
    );
    for (const [id, remote] of this.remotePlayers)
      if (!active.has(id)) {
        remote.body.dispose();
        remote.shape.dispose();
        remote.node.dispose();
        this.remotePlayers.delete(id);
      }
    for (const player of snapshot.players) {
      if (player.entityId === ownId) continue;
      let remote = this.remotePlayers.get(player.entityId);
      if (!remote) {
        const node = new TransformNode(player.entityId, this.scene);
        node.position.copyFrom(vector(player.position));
        const body = new PhysicsBody(node, PhysicsMotionType.ANIMATED, false, this.scene);
        const shape = this.createPlayerCapsule();
        body.shape = shape;
        remote = { node, body, shape };
        this.remotePlayers.set(player.entityId, remote);
      }
      this.teleport(remote.body, remote.node, player.position, player.rotation);
    }
  }
  spawnPosition(point: Vec3, excludeId?: string): Vec3 {
    return this.spawnCandidate(point, excludeId).position;
  }
  private spawnCandidate(point: Vec3, excludeId?: string) {
    let normal = this.surfaceRay(
      { ...point, y: point.y + 0.1 },
      { ...point, y: point.y - 0.1 },
      excludeId,
    )?.normal;
    // A ray exactly on the shared edge of two legacy box slabs can miss both
    // faces in Havok. Probe inside the capsule footprint, one millimetre away.
    if (!normal)
      for (const [dx, dz] of [
        [0.001, 0],
        [-0.001, 0],
        [0, 0.001],
        [0, -0.001],
      ]) {
        normal = this.surfaceRay(
          { x: point.x + dx, y: point.y + 0.1, z: point.z + dz },
          { x: point.x + dx, y: point.y - 0.1, z: point.z + dz },
          excludeId,
        )?.normal;
        if (normal) break;
      }
    const radius = this.definition.simulation.character.radius;
    // A vertical capsule's spherical foot needs extra clearance on a slope.
    const slopeClearance = normal && normal.y > 0.5 ? radius * (1 / normal.y - 1) : 0;
    return {
      supported: !!normal && normal.y >= 0.5,
      position: {
        x: point.x,
        y: point.y + this.definition.simulation.character.height / 2 + 0.02 + slopeClearance,
        z: point.z,
      },
    };
  }
  overlaps(shape: PhysicsShape, position: Vec3, ignoreBody?: PhysicsBody): boolean {
    if (this.buildings.contains(position)) return true;
    return this.proximity(shape, vector(position), Quaternion.Identity(), 0.005, ignoreBody).hasHit;
  }
  private proximity(
    shape: PhysicsShape,
    position: Vector3,
    rotation: Quaternion,
    maxDistance: number,
    ignoreBody?: PhysicsBody,
  ): ProximityCastResult {
    const hitResult = new ProximityCastResult();
    this.plugin.shapeProximity(
      {
        shape,
        position,
        rotation,
        maxDistance,
        shouldHitTriggers: false,
        ignoreBody,
      },
      new ProximityCastResult(),
      hitResult,
    );
    return hitResult;
  }
  private supportBelow(
    shape: PhysicsShape,
    position: Vector3,
    rotation: Quaternion,
    ignoreBody?: PhysicsBody,
  ): ShapeCastResult {
    const support = new ShapeCastResult();
    this.plugin.shapeCast(
      {
        shape,
        rotation,
        startPosition: position.add(new Vector3(0, 0.02, 0)),
        endPosition: position.add(new Vector3(0, -0.06, 0)),
        shouldHitTriggers: false,
        ignoreBody,
      },
      new ShapeCastResult(),
      support,
    );
    return support;
  }
  /** Read-only queries at the exact body center; authoring spawn points use spawnPosition(). */
  checkPlayerSpawnPosition(center: Vec3, excludeId?: string): PlayerSpawnCheck {
    if (!center || ![center.x, center.y, center.z].every(Number.isFinite))
      return { ok: false, reason: 'INVALID_POSITION' };
    const { height, radius } = this.definition.simulation.character;
    for (const axis of ['x', 'y', 'z'] as const) {
      const extent = axis === 'y' ? height / 2 : radius;
      if (
        center[axis] - extent < this.definition.bounds.min[axis] ||
        center[axis] + extent > this.definition.bounds.max[axis]
      )
        return { ok: false, reason: 'OUT_OF_BOUNDS' };
    }
    // Mesh queries see surfaces only, so also reject a capsule enclosed by a solid.
    if (this.buildings.contains(center)) return { ok: false, reason: 'BLOCKED' };
    const ignoreBody = this.characters.get(excludeId ?? '')?.body;
    const position = vector(center);
    const upright = Quaternion.Identity();
    const overlap = this.proximity(this.spawnShape, position, upright, 0, ignoreBody);
    if (overlap.hasHit && overlap.hitDistance < -PLAYER_SPAWN_PENETRATION)
      return { ok: false, reason: 'BLOCKED' };
    const support = this.supportBelow(this.spawnShape, position, upright, ignoreBody);
    if (!support.hasHit) return { ok: false, reason: 'NO_SUPPORT' };
    // Only retained world geometry is stable: sleeping items and players remain dynamic.
    if (!support.body || !this.staticReferences.has(support.body.transformNode.name))
      return { ok: false, reason: 'UNSTABLE_SUPPORT' };
    if (support.hitNormal.y < MAX_PLAYER_SLOPE_COSINE)
      return { ok: false, reason: 'STEEP_SUPPORT' };
    return { ok: true };
  }
  findDefaultPlayerSpawn(excludeId?: string): Vec3 | undefined {
    for (const point of this.definition.spawnPoints) {
      const center = this.spawnPosition(point);
      if (this.checkPlayerSpawnPosition(center, excludeId).ok) return center;
    }
  }
  findSpawn(excludeId?: string, requested?: Vec3, requireSupport = true): Vec3 | undefined {
    const points = requested ? [requested] : this.definition.spawnPoints;
    const selfBody = excludeId ? this.characters.get(excludeId)?.body : undefined;
    for (const point of points) {
      const { position, supported } = this.spawnCandidate(point, excludeId);
      if ((supported || !requireSupport) && !this.overlaps(this.spawnShape, position, selfBody))
        return position;
    }
  }
  advance(dt: number) {
    if (this.disposed) throw new Error('Physics world is disposed');
    if (!Number.isFinite(dt) || dt <= 0 || dt > 0.1) throw new Error('Invalid physics timestep');
    this.contacts?.beginStep(dt);
    for (const character of this.characters.values()) {
      if (character.lateInput) {
        const current = character.input;
        character.input = character.lateInput;
        character.lateInput = undefined;
        character.advance(dt, this.gravity, this.plugin, this.contacts, true);
        character.input = current;
      }
      character.advance(dt, this.gravity, this.plugin, this.contacts);
    }
    this.plugin.executeStep(dt, this.physics.getBodies());
    if (!this.prediction) this.returnLostItems();
    this.contacts?.impacts.endStep();
  }
  drainImpacts() {
    return this.contacts?.impacts.drain() ?? [];
  }
  suppressImpacts(entityId: string, seconds = 0.25) {
    this.contacts?.impacts.suppress(entityId, seconds);
  }
  addItem(state: ItemState) {
    if (this.objects.has(state.entityId)) throw new Error('Duplicate physical item');
    const type = this.definition.itemCatalog.types[state.typeId];
    if (!type) throw new Error(`Unknown item type ${state.typeId}`);
    const record: ItemBodyRecord = {
      ...this.createBody(
        {
          ...type,
          entityId: state.entityId,
          kind: 'item',
          position: state.position,
        },
        type,
      ),
      item: structuredClone(state),
      revision: state.revision,
    };
    this.teleport(record.body, record.node, state.position, state.rotation);
    if (!this.prediction) {
      record.body.setLinearVelocity(vector(state.velocity));
      record.body.setAngularVelocity(vector(state.angularVelocity));
    }
    this.objects.set(state.entityId, record);
    this.items.set(state.entityId, record);
  }
  removeItem(id: string) {
    const record = this.objects.get(id);
    if (!record?.item) return;
    this.contacts?.impacts.clear(true);
    record.body.dispose();
    record.shape.dispose();
    record.node.dispose();
    this.objects.delete(id);
    this.items.delete(id);
  }
  /** Preserve live position and velocity unless persistence describes a new placement. */
  reconcileItems(items: ItemState[]) {
    const ids = new Set(items.map((item) => item.entityId));
    for (const id of this.items.keys()) if (!ids.has(id)) this.removeItem(id);
    for (const item of items)
      if (this.items.get(item.entityId)?.item.placementVersion !== item.placementVersion) {
        this.removeItem(item.entityId);
        this.addItem(item);
      }
  }
  replaceItems(items: ItemState[]) {
    this.contacts?.impacts.clear();
    for (const id of this.items.keys()) this.removeItem(id);
    for (const item of items) this.addItem(item);
  }
  surfaceRay(from: Vec3, to: Vec3, ignorePlayer?: string) {
    const hit = new PhysicsRaycastResult();
    this.plugin.raycast(vector(from), vector(to), hit, {
      ignoreBody: this.characters.get(ignorePlayer ?? '')?.body,
      shouldHitTriggers: false,
    });
    return hit.hasHit
      ? {
          point: plain(hit.hitPointWorld),
          normal: plain(hit.hitNormalWorld),
          entityId: hit.body?.transformNode.name,
        }
      : undefined;
  }
  /** Cosmetic ground poses reserve space without moving, resizing or rotating the capsule.
   * A static, nearly level 3x3 support grid excludes ledges and movable props. The box
   * encloses the yaw-invariant body disk: authoring checks actual vertex distance from
   * the physical root, including root offsets and transition poses, for every skin.
   */
  checkAnimationSpace(playerId: string): boolean {
    const player = this.characters.get(playerId);
    if (!player?.isGrounded) return false;
    const h = this.definition.simulation.character.height;
    const center = player.controller.getPosition();
    const floor = center.y - h / 2;
    const radius = h * GROUND_ANIMATION_SPACE.halfWidth;
    const ceiling = h * GROUND_ANIMATION_SPACE.height;
    const { min, max } = this.definition.bounds;
    if (
      center.x - radius < min.x ||
      center.x + radius > max.x ||
      center.z - radius < min.z ||
      center.z + radius > max.z ||
      floor + ceiling > max.y
    )
      return false;
    const hit = new PhysicsRaycastResult();
    for (const x of [-radius, 0, radius])
      for (const z of [-radius, 0, radius]) {
        this.plugin.raycast(
          new Vector3(center.x + x, floor + 0.08, center.z + z),
          new Vector3(center.x + x, floor - 0.08, center.z + z),
          hit,
          { ignoreBody: player.body, shouldHitTriggers: false },
        );
        if (
          !hit.hasHit ||
          hit.hitNormalWorld.y < 0.995 ||
          Math.abs(hit.hitPointWorld.y - floor) > 0.04 ||
          hit.body?.getMotionType() !== PhysicsMotionType.STATIC
        )
          return false;
        if (this.buildings.contains(new Vector3(center.x + x, floor + ceiling / 2, center.z + z)))
          return false;
      }
    this.animationSpaceShape ??= new PhysicsShapeBox(
      Vector3.Zero(),
      Quaternion.Identity(),
      new Vector3(radius * 2, ceiling, radius * 2),
      this.scene,
    );
    const overlap = this.proximity(
      this.animationSpaceShape,
      new Vector3(center.x, floor + GROUND_ANIMATION_SPACE.floorGap + ceiling / 2, center.z),
      Quaternion.Identity(),
      0,
      player.body,
    );
    return !overlap.hasHit || overlap.hitDistance >= -0.001;
  }
  canReach(playerId: string, position: Vec3, targetId?: string): ItemError | undefined {
    const player = this.characters.get(playerId);
    if (!player) return 'WORLD_NOT_READY';
    const from = player.controller.getPosition();
    const to = vector(position);
    const distance = Vector3.Distance(from, to);
    if (distance > ITEM_REACH) return 'OUT_OF_REACH';
    const hit = new PhysicsRaycastResult();
    this.plugin.raycast(from, to, hit, {
      ignoreBody: player.body,
      shouldHitTriggers: false,
    });
    if (
      hit.hasHit &&
      hit.body !== this.objects.get(targetId ?? '')?.body &&
      hit.hitDistance < distance - 0.02
    )
      return 'BLOCKED';
  }
  checkPlacement(
    typeId: string,
    pose: ItemPose,
    playerId?: string,
    ignoreId?: string,
    requireSupport = true,
    savedContact = false,
  ): ItemError | undefined {
    const type = this.definition.itemCatalog.types[typeId];
    if (!type || !validPose(pose)) return 'INVALID_INPUT';
    const p = vector(pose.position),
      q = new Quaternion(
        pose.rotation.x,
        pose.rotation.y,
        pose.rotation.z,
        pose.rotation.w,
      ).normalize();
    for (const axis of ['x', 'y', 'z'] as const) {
      const direction = { x: 0, y: 0, z: 0 };
      direction[axis] = 1;
      if (
        p[axis] + itemSupportDistance(type, rotation(q), direction) >
        this.definition.bounds.max[axis]
      )
        return 'OUT_OF_BOUNDS';
      direction[axis] = -1;
      if (
        p[axis] - itemSupportDistance(type, rotation(q), direction) <
        this.definition.bounds.min[axis]
      )
        return 'OUT_OF_BOUNDS';
    }
    // Triangle queries do not detect a shape wholly enclosed by a solid mesh.
    for (const part of itemShapeParts(type)) {
      const center = vector(part.center).applyRotationQuaternion(q).add(p);
      if (this.buildings.contains(center)) return 'BLOCKED';
      if (part.kind === 'box')
        for (const x of [-0.5, 0.5])
          for (const y of [-0.5, 0.5])
            for (const z of [-0.5, 0.5]) {
              const corner = new Vector3(x * part.size.x, y * part.size.y, z * part.size.z)
                .add(vector(part.center))
                .applyRotationQuaternion(q)
                .add(p);
              if (this.buildings.contains(corner, savedContact ? ITEM_PLACEMENT_PENETRATION : 0))
                return 'BLOCKED';
            }
    }
    if (this.buildings.contains(p)) return 'BLOCKED';
    if (playerId) {
      const error = this.canReach(playerId, pose.position, ignoreId);
      if (error) return error;
    }
    const shape = createItemShape(type, this.scene);
    try {
      const ignoreBody = this.objects.get(ignoreId ?? '')?.body;
      const hit = this.proximity(shape, p, q, 0, ignoreBody);
      if (hit.hasHit && hit.hitDistance < -ITEM_PLACEMENT_PENETRATION) return 'BLOCKED';
      if (!requireSupport) return;
      const support = this.supportBelow(shape, p, q, ignoreBody);
      if (
        !support.hasHit ||
        support.hitNormal.y < 0.4 ||
        [...this.characters.values()].some((c) => c.body === support.body) ||
        [...this.remotePlayers.values()].some((c) => c.body === support.body)
      )
        return 'NO_SUPPORT';
    } finally {
      shape.dispose();
    }
  }
  /** All contacts for an item's real shape; this query never advances physics. */
  queryItemSupports(typeId: string, pose: ItemPose, sweep: ItemSupportSweep) {
    const type = this.definition.itemCatalog.types[typeId];
    if (!type) throw new Error(`Unknown item type: ${typeId}`);
    return queryItemSupports(this.scene, this.plugin, this.physics.getBodies(), type, pose, sweep);
  }
  /** Actual upright player capsule, using a world-space centre rather than a ground datum. */
  queryPlayerSupports(center: Vec3, sweep: ItemSupportSweep) {
    return queryShapeSupports(
      this.plugin,
      this.physics.getBodies(),
      this.spawnShape,
      { position: center, rotation: identity() },
      sweep,
    );
  }
  /** The live editor accepts exactly one box asset. Queries use Havok's actual shapes. */
  checkStaticPlacement(
    instance: BuildingInstance,
    asset: BuildingPhysicsAsset,
    ignoredStaticIds?: ReadonlySet<string>,
  ): StaticPlacementError | undefined {
    if (ignoredStaticIds?.size)
      return this.buildings.without(ignoredStaticIds, () =>
        this.checkStaticPlacement(instance, asset),
      );
    const collider = asset.colliders[0];
    if (asset.colliders.length !== 1 || collider?.kind !== 'box') return 'INVALID_INPUT';
    const q = new Quaternion(
      instance.rotation.x,
      instance.rotation.y,
      instance.rotation.z,
      instance.rotation.w,
    );
    const localQ = new Quaternion(
      collider.rotation.x,
      collider.rotation.y,
      collider.rotation.z,
      collider.rotation.w,
    );
    const center = vector(collider.position)
      .applyRotationQuaternion(q)
      .add(vector(instance.position));
    const orientation = q.multiply(localQ).normalize();
    const physical = buildingBounds(
      { ...instance, position: plain(center), rotation: rotation(orientation) },
      {
        min: { x: -collider.size.x / 2, y: -collider.size.y / 2, z: -collider.size.z / 2 },
        max: { x: collider.size.x / 2, y: collider.size.y / 2, z: collider.size.z / 2 },
      },
    );
    for (const b of [physical, buildingBounds(instance, asset.bounds)])
      for (const axis of ['x', 'y', 'z'] as const)
        if (
          b.min[axis] < this.definition.bounds.min[axis] - 1e-8 ||
          b.max[axis] > this.definition.bounds.max[axis] + 1e-8
        )
          return 'OUT_OF_BOUNDS';
    for (const x of [-0.5, 0, 0.5])
      for (const y of [-0.5, 0, 0.5])
        for (const z of [-0.5, 0, 0.5]) {
          const point = new Vector3(x * collider.size.x, y * collider.size.y, z * collider.size.z)
            .applyRotationQuaternion(orientation)
            .add(center);
          if (this.buildings.contains(point)) return 'BLOCKED';
        }
    const shape = new PhysicsShapeBox(
      Vector3.Zero(),
      Quaternion.Identity(),
      vector(collider.size),
      this.scene,
    );
    try {
      const hit = this.proximity(shape, center, orientation, 0);
      if (hit.hasHit && hit.hitDistance < -0.005) return 'BLOCKED';
    } finally {
      shape.dispose();
    }
  }
  addStatic(instance: BuildingInstance, asset: BuildingPhysicsAsset) {
    this.retainStatic(instance, 'initial', asset);
  }
  /** Authoritative worlds retain a single initial reference for each complete instance. */
  removeStatic(entityId: string) {
    this.releaseStatic(entityId);
    this.contacts?.impacts.clear(true);
  }
  /**
   * Stage changed buildings between fixed steps; native shapes remain inactive until commit.
   * Existing dynamic bodies/controllers are never recreated, so sleep state, contacts,
   * angular velocities and inputs cannot be rewound by an awaited database commit.
   * All allocation/validation happens before commit; abandon disposes only the staging layer.
   */
  prepareStaticReplacement(definition: WorldDefinition, changedIds?: ReadonlySet<string>) {
    if (this.prediction || !('buildings' in this.definition) || this.disposed)
      throw new Error('Static replacement requires a live authoritative world');
    // Authoritative rooms intentionally initialize dynamics from ItemStore with an
    // empty seed list. Seeds are publication metadata, not live bodies to recreate.
    const header = ({
      buildings: _b,
      buildingAssets: _a,
      initialItems: _seeds,
      ...rest
    }: WorldDefinition) => rest;
    if (canonicalJson(header(definition)) !== canonicalJson(header(this.definition)))
      throw new Error('Live static replacement cannot change the world header or primitives');
    const before = new Map(
      this.definition.buildings.map((instance) => [instance.entityId, instance]),
    );
    const after = new Map(definition.buildings.map((instance) => [instance.entityId, instance]));
    const changed = changedIds ?? new Set([...before.keys(), ...after.keys()]);
    if (changedIds) {
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (changed.has(id)) continue;
        const a = before.get(id),
          b = after.get(id);
        if (
          !a ||
          !b ||
          canonicalJson(a) !== canonicalJson(b) ||
          (this.definition.buildingAssets[a.assetId] !== definition.buildingAssets[b.assetId] &&
            canonicalJson(this.definition.buildingAssets[a.assetId]) !==
              canonicalJson(definition.buildingAssets[b.assetId]))
        )
          throw new Error(`Unlisted static replacement: ${id}`);
      }
    }
    const staged = new BuildingColliders(this.scene);
    const references = new Map([...this.staticReferences].filter(([id]) => !changed.has(id)));
    try {
      for (const instance of definition.buildings) {
        if (!changed.has(instance.entityId)) continue;
        if (
          references.has(instance.entityId) ||
          this.objects.has(instance.entityId) ||
          this.characters.has(instance.entityId) ||
          this.remotePlayers.has(instance.entityId)
        )
          throw new Error(`Occupied replacement entity ID: ${instance.entityId}`);
        const asset = definition.buildingAssets[instance.assetId];
        if (!asset) throw new Error(`Unknown replacement asset: ${instance.assetId}`);
        if (asset.colliders.length) staged.add(instance, asset);
        references.set(instance.entityId, {
          version: 'initial',
          signature: canonicalJson(instance),
          references: 1,
          building: true,
        });
      }
      staged.suspend();
    } catch (error) {
      staged.dispose();
      throw error;
    }
    let pending = true;
    return {
      commit: () => {
        if (!pending) return;
        pending = false;
        for (const id of changed) this.buildings.remove(id);
        staged.transferTo(this.buildings);
        this.staticReferences = references;
        Object.assign(this.definition, definition);
        this.contacts?.impacts.clear(true);
      },
      dispose: () => {
        if (!pending) return;
        pending = false;
        staged.dispose();
      },
    };
  }
  /** Stored dynamic poses can be airborne; new placement still requires support. */
  checkSavedItem(item: ItemState): ItemError | undefined {
    if (!validPose(item) || !validPose(item.safePose)) return 'INVALID_INPUT';
    for (const vector of [item.velocity, item.angularVelocity]) {
      if (!vector || ![vector.x, vector.y, vector.z].every(Number.isFinite)) return 'INVALID_INPUT';
    }
    return (
      this.checkPlacement(item.typeId, item, undefined, item.entityId, false, true) ??
      this.checkPlacement(item.typeId, item.safePose, undefined, item.entityId, false, true)
    );
  }
  returnLostItems() {
    const { min, max } = this.definition.bounds;
    for (const item of this.items.values()) {
      const p = item.node.position;
      if (
        p.y >= min.y &&
        p.y <= max.y &&
        p.x >= min.x &&
        p.x <= max.x &&
        p.z >= min.z &&
        p.z <= max.z
      )
        continue;
      const safe = item.item.safePose;
      const candidates: ItemPose[] = [safe];
      for (let radius = 1; radius <= 4; radius++)
        for (const [x, z] of [
          [radius, 0],
          [-radius, 0],
          [0, radius],
          [0, -radius],
        ])
          candidates.push({
            position: {
              x: safe.position.x + x * (item.definition.size.x + 0.2),
              y: safe.position.y,
              z: safe.position.z + z * (item.definition.size.z + 0.2),
            },
            rotation: safe.rotation,
          });
      for (const spawn of this.definition.spawnPoints)
        candidates.push({
          position: { ...spawn, y: spawn.y + item.definition.size.y / 2 + 0.02 },
          rotation: identity(),
        });
      const next = candidates.find(
        (pose) => !this.checkPlacement(item.item.typeId, pose, undefined, item.definition.entityId),
      );
      if (!next) {
        item.body.setLinearVelocity(Vector3.Zero());
        item.body.setAngularVelocity(Vector3.Zero());
        item.body.setMotionType(PhysicsMotionType.ANIMATED);
        item.recovering = true;
        continue;
      }
      if (item.recovering) {
        item.body.setMotionType(PhysicsMotionType.DYNAMIC);
        item.recovering = false;
      }
      this.teleport(item.body, item.node, next.position, next.rotation);
      item.item.safePose = structuredClone(next);
      item.revision++;
    }
  }
  dispose() {
    this.contacts?.dispose();
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.characters.keys()]) this.removeCharacter(id);
    this.buildings.dispose();
    for (const item of [...this.objects.values(), ...this.remotePlayers.values()]) {
      item.body.dispose();
      item.shape.dispose();
      item.node.dispose();
    }
    this.objects.clear();
    this.items.clear();
    this.staticReferences.clear();
    this.remotePlayers.clear();
    this.spawnShape.dispose();
    this.animationSpaceShape?.dispose();
    this.scene.dispose();
    this.engine.dispose();
  }
}
export async function createPhysicsWorld(
  definition: WorldDefinition | WorldHeader,
  wasmBinary: WasmBinary | undefined,
  prediction: boolean,
) {
  return new PhysicsWorld(definition, await loadHavok(wasmBinary), prediction);
}

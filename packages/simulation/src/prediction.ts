import {
  type MoveInput,
  type ItemPose,
  type Vec3,
  type PlayerState,
  type LocalSimulationSnapshot,
  type SimulationSnapshot,
  type WorldHeader,
  type StaticEntityDefinition,
  type BuildingInstance,
  type BuildingPhysicsAsset,
  type WorldDefinition,
} from '@su/contracts';
import { createPhysicsWorld, type PhysicsWorld, type WasmBinary } from './physics-world.js';
const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function agrees(a: PlayerState, b: PlayerState): boolean {
  const q = a.rotation,
    r = b.rotation;
  return (
    a.revision === b.revision &&
    a.grounded === b.grounded &&
    (a.speedScale ?? 1) === (b.speedScale ?? 1) &&
    // A freshly restored controller can settle 5 mm lower on the same flat support.
    Math.abs(a.position.y - b.position.y) <= (a.grounded ? 0.006 : 0.003) &&
    Math.hypot(a.position.x - b.position.x, a.position.z - b.position.z) <= 0.003 &&
    distance(a.velocity, b.velocity) <= 0.01 &&
    Math.abs(q.x * r.x + q.y * r.y + q.z * r.z + q.w * r.w) >= 1 - 2e-6
  );
}

export class PredictionWorld {
  private readonly pending = new Map<number, PlayerState>();
  private ownId: string | undefined;
  constructor(private readonly world: PhysicsWorld) {}
  reconcile(player: PlayerState, snapshot: LocalSimulationSnapshot | SimulationSnapshot): void {
    this.world.setRemoteSnapshot(snapshot, player.entityId);
    this.restore(player);
  }
  /** True only when the acknowledged state and all later inputs are already simulated. */
  accept(
    tick: number,
    player: PlayerState,
    snapshot: LocalSimulationSnapshot | SimulationSnapshot,
    sent = tick,
  ): boolean {
    const mine = this.pending.get(tick);
    this.syncRemote(snapshot, player.entityId);
    if (
      mine &&
      this.ownId === player.entityId &&
      this.pending.has(sent) &&
      agrees(mine, player) &&
      !this.world.hasNearbyProxy(this.pending.values())
    ) {
      for (const known of this.pending.keys()) if (known <= tick) this.pending.delete(known);
      return true;
    }
    this.restore(player);
    return false;
  }
  forget(): void {
    this.pending.clear();
  }
  private restore(player: PlayerState) {
    this.forget();
    if (this.ownId && this.ownId !== player.entityId) this.world.removeCharacter(this.ownId);
    this.ownId = player.entityId;
    this.world.restoreCharacter(player);
  }
  /** Refresh visibility/proxies without restoring or advancing the own controller. */
  syncRemote(snapshot: LocalSimulationSnapshot | SimulationSnapshot, ownId: string): void {
    // A proxy that moved away could have affected the original steps.
    if (this.pending.size && this.world.hasNearbyProxy(this.pending.values())) this.forget();
    this.world.setRemoteSnapshot(snapshot, ownId);
  }
  step(
    input: MoveInput,
    dt = 1 / this.world.definition.simulation.tickRate,
    tick?: number,
  ): PlayerState {
    if (!this.ownId) throw new Error('Prediction needs an authoritative state before stepping');
    this.world.characters.get(this.ownId)!.input = input;
    this.world.advance(dt);
    const state = this.getState();
    if (tick !== undefined) this.pending.set(tick, state);
    return state;
  }
  getState(): PlayerState {
    if (!this.ownId) throw new Error('Prediction needs an authoritative state');
    return this.world.state(this.ownId);
  }
  retainStatic(
    item: StaticEntityDefinition | BuildingInstance,
    version: string,
    asset?: BuildingPhysicsAsset,
  ) {
    this.world.retainStatic(item, version, asset);
    this.forget();
  }
  releaseStatic(entityId: string) {
    this.world.releaseStatic(entityId);
    this.forget();
  }
  staticDiagnostics() {
    return this.world.staticDiagnostics();
  }
  clear() {
    this.forget();
    if (this.ownId) this.world.removeCharacter(this.ownId);
    this.world.setRemoteSnapshot({ scope: 'local', players: [], items: [] }, this.ownId ?? '');
    this.ownId = undefined;
  }
  surfaceRay(from: Vec3, to: Vec3) {
    return this.world.surfaceRay(from, to, this.ownId);
  }
  checkPlacement(typeId: string, pose: ItemPose) {
    return this.world.checkPlacement(typeId, pose, this.ownId);
  }
  dispose() {
    this.world.dispose();
  }
}
export async function createPredictionWorld(
  definition: WorldDefinition,
  wasmBinary?: WasmBinary,
): Promise<PredictionWorld> {
  return new PredictionWorld(await createPhysicsWorld(definition, wasmBinary, true));
}

/** A header is sufficient: only connected cells contribute static physics. */
export async function createLocalPredictionWorld(
  header: WorldHeader,
  wasmBinary?: WasmBinary,
): Promise<PredictionWorld> {
  return new PredictionWorld(await createPhysicsWorld(header, wasmBinary, true));
}

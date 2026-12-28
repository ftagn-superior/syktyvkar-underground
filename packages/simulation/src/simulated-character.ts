import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import {
  PhysicsCharacterController,
  CharacterSupportedState,
} from '@babylonjs/core/Physics/v2/characterController.js';
import type { PhysicsEngine } from '@babylonjs/core/Physics/v2/physicsEngine.js';
import type { HavokPlugin } from '@babylonjs/core/Physics/v2/Plugins/havokPlugin.js';
import { PhysicsMotionType } from '@babylonjs/core/Physics/v2/IPhysicsEnginePlugin.js';
import type { PhysicsBody } from '@babylonjs/core/Physics/v2/physicsBody.js';
import type { Scene } from '@babylonjs/core/scene.js';
import { PhysicsRaycastResult } from '@babylonjs/core/Physics/physicsRaycastResult.js';
import { ProximityCastResult } from '@babylonjs/core/Physics/proximityCastResult.js';
import { ShapeCastResult } from '@babylonjs/core/Physics/shapeCastResult.js';
import {
  NEUTRAL_INPUT,
  normalizeInput,
  type WorldHeader,
  type PlayerState,
  type MoveInput,
  type Vec3,
} from '@su/contracts';
import type { HavokContacts } from './havok-contacts.js';
import { vector, rotation, plain } from './physics-pose.js';

export const MAX_PLAYER_SLOPE_COSINE = 0.5;
const MAX_STEP_HEIGHT = 0.2;
const down = new Vector3(0, -1, 0);

/** One capsule and its movement state, used by both authority and prediction. */
export class SimulatedCharacter {
  readonly controller: PhysicsCharacterController;
  readonly body: PhysicsBody;
  readonly revision: number;
  private yaw: number;
  private grounded: boolean;
  private speedScale: number;
  /** Earlier command for this tick only. */
  lateInput?: MoveInput;
  private move: Readonly<MoveInput> = NEUTRAL_INPUT;

  constructor(
    private readonly entityId: string,
    position: Vec3,
    private readonly world: Pick<WorldHeader, 'simulation'>,
    scene: Scene,
    state?: PlayerState,
  ) {
    const config = this.world.simulation.character;
    const controller = new PhysicsCharacterController(
      vector(position),
      { capsuleHeight: config.height, capsuleRadius: config.radius },
      scene,
    );
    controller.characterMass = config.mass;
    controller.characterStrength = 500;
    this.speedScale = state?.speedScale ?? 1;
    controller.maxCharacterSpeedForSolver = config.sprintSpeed * this.speedScale;
    controller.keepDistance = 0.015;
    controller.keepContactTolerance = 0.05;
    controller.maxSlopeCosine = MAX_PLAYER_SLOPE_COSINE;
    controller.setVelocity(vector(state?.velocity ?? Vector3.ZeroReadOnly));
    // The public registry identifies the controller's engine-owned proxy without accessing private fields.
    const body = (scene.getPhysicsEngine() as PhysicsEngine)
      .getBodies()
      .find((candidate) => candidate.shape === controller.shape);
    if (!body) {
      controller.dispose();
      throw new Error(`Physics body for character controller "${entityId}" is missing.`);
    }
    this.body = body;
    this.body.transformNode.name = entityId;
    this.controller = controller;
    const q = state?.rotation;
    this.yaw = q ? Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.z * q.z)) : 0;
    this.revision = state?.revision ?? 0;
    this.grounded = state?.grounded ?? false;
  }

  get isGrounded(): boolean {
    return this.grounded;
  }

  set input(value: MoveInput) {
    this.move = normalizeInput(value) ?? NEUTRAL_INPUT;
  }
  get input(): Readonly<MoveInput> {
    return this.move;
  }
  setSpeedScale(value: number): boolean {
    if (!Number.isFinite(value) || value <= 0) return false;
    this.speedScale = value;
    this.controller.maxCharacterSpeedForSolver =
      this.world.simulation.character.sprintSpeed * value;
    return true;
  }
  state(): PlayerState {
    return {
      entityId: this.entityId,
      kind: 'player',
      revision: this.revision,
      position: plain(this.controller.getPosition()),
      rotation: rotation(Quaternion.RotationAxis(Vector3.UpReadOnly, this.yaw)),
      velocity: plain(this.controller.getVelocity()),
      angularVelocity: { x: 0, y: 0, z: 0 },
      grounded: this.grounded,
      ...(this.speedScale === 1 ? {} : { speedScale: this.speedScale }),
    };
  }

  advance(
    dt: number,
    gravity: Vector3,
    plugin: HavokPlugin,
    contacts?: HavokContacts,
    catchUp = false,
  ) {
    const input = this.move;
    const config = this.world.simulation.character;
    const speed = (input.sprint ? config.sprintSpeed : config.speed) * this.speedScale;
    const wasGrounded = this.grounded;
    const support = this.controller.checkSupport(dt, down);
    this.grounded = support.supportedState === CharacterSupportedState.SUPPORTED;
    const normal = this.climbNormal(support.averageSurfaceNormal, plugin);
    const walkable = this.grounded && normal.y >= this.controller.maxSlopeCosine;
    const slopeRise = (x: number, z: number) => -(normal.x * x + normal.z * z) / normal.y;
    // There is no jump: upward speed without support is left over from a contact
    // and must not launch the player.
    // A missed tick already advanced free fall. Sweep the extra horizontal motion
    // through Havok, preserving slope travel, but leave falling to the current tick.
    const fallSpeed = Math.min(this.controller.getVelocity().y, 0);
    const supportSpeed = catchUp ? 0 : support.averageSurfaceVelocity.y;
    const vertical = walkable
      ? supportSpeed + slopeRise(input.moveX, input.moveZ) * speed
      : catchUp
        ? 0
        : fallSpeed + gravity.y * dt;
    this.controller.setVelocity(new Vector3(input.moveX * speed, vertical, input.moveZ * speed));
    contacts?.sampleCharacter(this.controller, this.body);
    if (input.facingYaw !== undefined) this.yaw = input.facingYaw;
    else if (Math.hypot(input.moveX, input.moveZ) > 0.001)
      this.yaw = Math.atan2(input.moveX, input.moveZ);
    const before = this.controller.getPosition().clone();
    this.controller.maxStepHeight =
      this.grounded && !support.isSurfaceDynamic && this.hasStepAhead(plugin) ? MAX_STEP_HEIGHT : 0;
    this.controller.integrate(dt, support, catchUp ? Vector3.ZeroReadOnly : gravity);
    // The support may raise the character only by its slope over the distance really
    // covered. Anything above is the solver sliding up a wall edge, or a climb that
    // goes on after a wall has stopped the run.
    const moved = this.controller.getPosition().subtract(before);
    const rise = walkable ? supportSpeed * dt + Math.max(slopeRise(moved.x, moved.z), 0) : 0;
    const lift = Math.max(moved.y - rise, 0);
    const lifted = lift > 0.001;
    // At a convex change of slope a tangent velocity can leave the ground even
    // without a jump. Sweep the whole capsule down over at most one walkable
    // step, using the same colliders on the server and during prediction.
    if (
      (wasGrounded || this.grounded) &&
      !support.isSurfaceDynamic &&
      (vertical < -0.001 || !this.grounded || lifted)
    ) {
      const position = this.controller.getPosition();
      const distance = speed * Math.hypot(input.moveX, input.moveZ) * dt * 0.6 + 0.05 + lift;
      const hit = new ShapeCastResult();
      plugin.shapeCast(
        {
          shape: this.controller.shape,
          rotation: Quaternion.Identity(),
          startPosition: position,
          endPosition: position.add(new Vector3(0, -distance, 0)),
          shouldHitTriggers: false,
          ignoreBody: this.body,
        },
        new ShapeCastResult(),
        hit,
      );
      if (
        hit.hasHit &&
        hit.hitNormal.y >= this.controller.maxSlopeCosine &&
        hit.body?.getMotionType() === PhysicsMotionType.STATIC
      ) {
        const drop = hit.hitFraction * distance - this.controller.keepDistance;
        if (drop > 0.001) this.controller.setPosition(position.add(new Vector3(0, -drop, 0)));
        if (lifted) {
          const { x, y, z } = this.controller.getVelocity();
          this.controller.setVelocity(new Vector3(x, Math.min(y, rise / dt), z));
        }
        this.grounded = true;
      }
    }
    if (catchUp && !walkable && !this.grounded) {
      const { x, z } = this.controller.getVelocity();
      this.controller.setVelocity(new Vector3(x, fallSpeed, z));
    }
    if (this.grounded && !support.isSurfaceDynamic && (moved.x !== 0 || moved.z !== 0))
      this.clearWall(plugin);
  }

  // A capsule can roll partway up a tall edge. Enabling step-up unconditionally
  // lets the solver use the remaining height as a second step on the same edge.
  // Check for a reachable tread first. Havok still sweeps up, forward and down
  // with the entire capsule to check headroom and the landing.
  private hasStepAhead(plugin: HavokPlugin): boolean {
    const { moveX, moveZ } = this.move;
    const length = Math.hypot(moveX, moveZ);
    if (length < 0.001) return false;
    const { height, radius } = this.world.simulation.character;
    const reach = (radius + this.controller.keepDistance) / length;
    const from = this.controller.getPosition().add(new Vector3(moveX * reach, 0, moveZ * reach));
    const foot = from.y - height / 2;
    const hit = new PhysicsRaycastResult();
    plugin.raycast(from, new Vector3(from.x, foot, from.z), hit, {
      ignoreBody: this.body,
      shouldHitTriggers: false,
    });
    if (
      !hit.hasHit ||
      hit.hitNormalWorld.y < this.controller.maxSlopeCosine ||
      hit.body?.getMotionType() !== PhysicsMotionType.STATIC
    )
      return false;
    // Measure tread to tread. The capsule hovers above the floor by its
    // contact margin, which must not count towards the allowed riser height.
    const top = hit.hitPointWorld.y;
    if (top <= foot || top > foot + MAX_STEP_HEIGHT) return false;
    const center = this.controller.getPosition();
    plugin.raycast(center, new Vector3(center.x, foot - MAX_STEP_HEIGHT, center.z), hit, {
      ignoreBody: this.body,
      shouldHitTriggers: false,
    });
    return hit.hasHit && top - hit.hitPointWorld.y <= MAX_STEP_HEIGHT + 0.001;
  }

  // At a wall/foundation seam the solver may leave the capsule touching the wall
  // after settling. Restore the controller's clearance so a downward spawn
  // sweep finds the floor first. Never lift the character. Check a second
  // face at corners.
  private clearWall(plugin: HavokPlugin) {
    const hit = new ProximityCastResult();
    const query = {
      shape: this.controller.shape,
      position: this.controller.getPosition(),
      rotation: Quaternion.Identity(),
      maxDistance: this.controller.keepDistance,
      shouldHitTriggers: false,
      ignoreBody: this.body,
    };
    const local = new ProximityCastResult();
    for (let face = 0; face < 2; face++) {
      plugin.shapeProximity(query, local, hit);
      if (
        !hit.hasHit ||
        hit.hitDistance >= query.maxDistance ||
        hit.body?.getMotionType() !== PhysicsMotionType.STATIC
      )
        return;
      const { x, y, z } = hit.hitNormal;
      if (Math.abs(y) >= this.controller.maxSlopeCosine) return;
      // The projection must restore clearance along the original normal.
      const scale = (this.controller.keepDistance - hit.hitDistance) / (x * x + z * z);
      query.position = query.position.add(new Vector3(x * scale, 0, z * scale));
      this.controller.setPosition(query.position);
    }
  }

  /**
   * The support normal averages every contact, including the edge of a wall seam or a low
   * ledge, so a run into a wall looked like a steep climb. When it asks for a climb, trust
   * the surface right below the capsule if that one is gentler.
   */
  private climbNormal(average: Vector3, plugin: HavokPlugin): Vector3 {
    const { moveX, moveZ } = this.move;
    const climb = (n: Vector3) =>
      -(n.x * moveX + n.z * moveZ) / Math.max(n.y, this.controller.maxSlopeCosine);
    if (!this.grounded || climb(average) <= 0) return average;
    const from = this.controller.getPosition();
    const reach = this.world.simulation.character.height / 2 + 0.5;
    const hit = new PhysicsRaycastResult();
    plugin.raycast(from, from.add(new Vector3(0, -reach, 0)), hit, {
      ignoreBody: this.body,
      shouldHitTriggers: false,
    });
    const below = hit.hasHit ? hit.hitNormalWorld : Vector3.UpReadOnly;
    return climb(below) < climb(average) - 0.001 ? below : average;
  }
}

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
const down = new Vector3(0, -1, 0);

/** One capsule and its movement state, used by both authority and prediction. */
export class SimulatedCharacter {
  readonly controller: PhysicsCharacterController;
  readonly body: PhysicsBody;
  readonly revision: number;
  private yaw: number;
  private grounded: boolean;
  private speedScale: number;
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
    controller.maxStepHeight = 0;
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

  advance(dt: number, gravity: Vector3, plugin: HavokPlugin, contacts?: HavokContacts) {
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
    const vertical = walkable
      ? support.averageSurfaceVelocity.y + slopeRise(input.moveX, input.moveZ) * speed
      : Math.min(this.controller.getVelocity().y, 0) + gravity.y * dt;
    this.controller.setVelocity(new Vector3(input.moveX * speed, vertical, input.moveZ * speed));
    contacts?.sampleCharacter(this.controller, this.body);
    if (input.facingYaw !== undefined) this.yaw = input.facingYaw;
    else if (Math.hypot(input.moveX, input.moveZ) > 0.001)
      this.yaw = Math.atan2(input.moveX, input.moveZ);
    const before = this.controller.getPosition().clone();
    this.controller.integrate(dt, support, gravity);
    // The support may raise the character only by its slope over the distance really
    // covered. Anything above is the solver sliding up a wall edge, or a climb that
    // goes on after a wall has stopped the run.
    const moved = this.controller.getPosition().subtract(before);
    const rise = walkable
      ? support.averageSurfaceVelocity.y * dt + Math.max(slopeRise(moved.x, moved.z), 0)
      : 0;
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

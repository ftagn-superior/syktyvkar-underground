import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import type { HavokPlugin } from '@babylonjs/core/Physics/v2/Plugins/havokPlugin.js';
import type { PhysicsBody } from '@babylonjs/core/Physics/v2/physicsBody.js';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import type { PhysicsCharacterController } from '@babylonjs/core/Physics/v2/characterController.js';
import type { ItemState } from '@su/contracts';
import { ImpactCollector } from './impacts.js';
import { plain } from './physics-pose.js';

interface ContactItem {
  node: TransformNode;
  body: PhysicsBody;
  item: ItemState;
}

/** Converts native contacts to gameplay impacts using velocities sampled before integration. */
export class HavokContacts {
  readonly impacts = new ImpactCollector();
  private readonly impactBodyIds = new WeakMap<PhysicsBody, number>();
  private nextImpactBodyId = 0;
  private readonly impactMotion = new Map<
    PhysicsBody,
    { velocity: Vector3; angular: Vector3; center: Vector3 }
  >();

  constructor(
    plugin: HavokPlugin,
    private readonly items: ReadonlyMap<string, ContactItem>,
  ) {
    plugin.onCollisionObservable.add((event) => {
      if (!event.point || !event.normal) return;
      const a = this.items.get(event.collider.transformNode.name);
      const b = this.items.get(event.collidedAgainst.transformNode.name);
      const item = a ?? b;
      if (!item) return;
      const relative = this.impactVelocity(event.collider, event.point).subtract(
        this.impactVelocity(event.collidedAgainst, event.point),
      );
      this.impacts.record(
        this.impactPair(event.collider, event.collidedAgainst),
        {
          entityId: item.item.entityId,
          typeId: item.item.typeId,
          position: plain(event.point),
        },
        event.impulse,
        Math.max(0, Vector3.Dot(relative, event.normal)),
      );
    });
  }

  watchCharacter(id: string, controller: PhysicsCharacterController, body: PhysicsBody) {
    controller.onTriggerCollisionObservable.add((event) => {
      const item = this.items.get(event.collider.transformNode.name);
      if (!item) return;
      const impulse = event.impulse.length();
      if (impulse <= 0) return;
      const direction = event.impulse.scale(1 / impulse);
      const relative = this.impactVelocity(body, event.impulsePosition).subtract(
        this.impactVelocity(event.collider, event.impulsePosition),
      );
      this.impacts.record(
        this.impactPair(body, event.collider),
        {
          entityId: item.item.entityId,
          typeId: item.item.typeId,
          position: plain(event.impulsePosition),
          actorId: id,
        },
        impulse,
        Math.max(0, Vector3.Dot(relative, direction)),
        true,
      );
    });
  }
  beginStep(dt: number) {
    this.impacts.beginStep(dt);
    this.impactMotion.clear();
    for (const record of this.items.values())
      this.impactMotion.set(record.body, {
        velocity: record.body.getLinearVelocity(),
        angular: record.body.getAngularVelocity(),
        center: record.node.position.clone(),
      });
  }
  sampleCharacter(controller: PhysicsCharacterController, body: PhysicsBody) {
    this.impactMotion.set(body, {
      velocity: controller.getVelocity().clone(),
      angular: Vector3.Zero(),
      center: controller.getPosition().clone(),
    });
  }
  private impactPair(a: PhysicsBody, b: PhysicsBody): string {
    for (const body of [a, b])
      if (!this.impactBodyIds.has(body)) this.impactBodyIds.set(body, ++this.nextImpactBodyId);
    const aa = this.impactBodyIds.get(a)!,
      bb = this.impactBodyIds.get(b)!;
    return aa < bb ? `${aa}/${bb}` : `${bb}/${aa}`;
  }
  private impactVelocity(body: PhysicsBody, point: Vector3): Vector3 {
    const motion = this.impactMotion.get(body);
    return motion
      ? motion.velocity.add(Vector3.Cross(motion.angular, point.subtract(motion.center)))
      : Vector3.Zero();
  }
  dispose() {
    this.impactMotion.clear();
    this.impacts.clear();
  }
}

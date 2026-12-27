import type { Camera } from '@babylonjs/core/Cameras/camera';
import { Frustum } from '@babylonjs/core/Maths/math.frustum';
import { Matrix } from '@babylonjs/core/Maths/math.vector';
import { blendSeconds, clips, type Move, rowAt } from './motion';

export interface Pedestrian {
  x: number;
  y: number;
  z: number;
  yaw: number;
  move: Move;
  phase: number;
}

export class Batch {
  count = 0;
  readonly places = new Float32Array(this.capacity * 4);
  readonly states = new Float32Array(this.capacity * 4);
  constructor(private readonly capacity: number) {}

  add(p: Pedestrian, next: number, previous: number, blend: number, appearance: number) {
    const k = 4 * this.count++;
    const a = this.places,
      b = this.states;
    a[k] = p.x;
    a[k + 1] = p.y;
    a[k + 2] = p.z;
    a[k + 3] = p.yaw;
    b[k] = next;
    b[k + 1] = previous;
    b[k + 2] = blend;
    b[k + 3] = appearance;
  }
}

// A stable array index identifies a person, including through culling and LOD changes.
export class Batches {
  readonly near = new Batch(this.capacity);
  readonly far = new Batch(this.capacity);
  visible = 0;
  private readonly planes = Frustum.GetPlanes(Matrix.Identity());
  private readonly current = new Int8Array(this.capacity).fill(-1);
  private readonly phase = new Float32Array(this.capacity);
  private readonly previous = new Int8Array(this.capacity);
  private readonly fromPhase = new Float32Array(this.capacity);
  private readonly changed = new Float64Array(this.capacity).fill(-Infinity);
  private size = 0;
  constructor(private readonly capacity: number) {}

  fill(camera: Camera, people: readonly Pedestrian[], seconds: number) {
    if (people.length > this.capacity) throw new RangeError('Crowd capacity exceeded');
    camera.getViewMatrix();
    camera.getProjectionMatrix();
    Frustum.GetPlanesToRef(camera.getTransformationMatrix(), this.planes);
    const eye = camera.globalPosition;
    this.near.count = this.far.count = this.visible = 0;
    for (let i = 0; i < people.length; i++) {
      const p = people[i];
      if (i >= this.size) {
        this.current[i] = p.move;
        this.changed[i] = -Infinity;
      }
      // Finish the active crossfade before accepting another clip.
      let elapsed = seconds - this.changed[i];
      if (this.current[i] !== p.move && elapsed >= blendSeconds) {
        this.previous[i] = this.current[i];
        this.fromPhase[i] = this.phase[i];
        this.current[i] = p.move;
        this.changed[i] = seconds;
        elapsed = 0;
      }
      if (this.current[i] === p.move) this.phase[i] = p.phase;
      if (!this.inView(p.x, p.y + 0.93, p.z)) continue;
      this.visible++;
      const dx = p.x - eye.x,
        dy = p.y + 0.93 - eye.y,
        dz = p.z - eye.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      const fade = Math.min(1, Math.max(0, (d2 - 18 * 18) / (25 * 25 - 18 * 18)));
      const row = rowAt(this.current[i], this.phase[i]);
      const prev =
        elapsed < blendSeconds
          ? rowAt(this.previous[i], this.fromPhase[i] + elapsed / clips[this.previous[i]].period)
          : row;
      const blend = Math.min(1, elapsed / blendSeconds);
      // Integer part indexes the palette. The fraction carries the dissolve and the sign selects the LOD.
      const key = i + 0.5 * fade;
      if (fade < 1) this.near.add(p, row, prev, blend, key);
      if (fade > 0) this.far.add(p, row, prev, blend, -key);
    }
    this.size = people.length;
  }

  private inView(x: number, y: number, z: number) {
    // Conservative sphere, including raised elbows, running shoes and the tallest hats.
    for (let k = 0; k < 6; k++) {
      const plane = this.planes[k],
        n = plane.normal;
      if (n.x * x + n.y * y + n.z * z + plane.d < -1.32) return false;
    }
    return true;
  }
}

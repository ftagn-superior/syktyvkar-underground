import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import type { Vec3, Quat } from '@su/contracts';

export const vector = (v: Vec3) => new Vector3(v.x, v.y, v.z);
export const plain = (v: Vec3): Vec3 => ({ x: v.x, y: v.y, z: v.z });
export const rotation = (q: Quat): Quat => ({ x: q.x, y: q.y, z: q.z, w: q.w });

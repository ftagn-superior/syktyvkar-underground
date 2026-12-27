/** Model space in metres, +Y up, +Z forward. No engine types in the bake. */
export enum Move {
  Idle,
  Phone,
  Walk,
  Brisk,
  Run,
  Look,
  Sit,
}
export enum Joint {
  Body,
  Head,
  LThigh,
  LShin,
  LFoot,
  RThigh,
  RShin,
  RFoot,
  LArm,
  LForearm,
  RArm,
  RForearm,
  Phone,
}

export const samples = 48;
export const columns = (Joint.Phone + 1) * 3;
export const blendSeconds = 0.15;
export const clips = [
  // Metres per full cycle, contact samples per foot, nominal seconds per cycle.
  { name: 'idle', stride: 0, stance: 0, period: 3.8 },
  { name: 'phone', stride: 0, stance: 0, period: 3 },
  { name: 'walk', stride: 1.14, stance: 27, period: 0.94 },
  { name: 'brisk', stride: 1.38, stance: 24, period: 0.76 },
  { name: 'run', stride: 1.86, stance: 18, period: 0.62 },
  { name: 'look', stride: 0, stance: 0, period: 3.6 },
  { name: 'sit', stride: 0, stance: 0, period: 4.1 },
] as const;

export function phaseAt(move: Move, metres: number, heightScale: number, seconds: number) {
  const { stride, period } = clips[move];
  const cycles = stride ? metres / (stride * heightScale) : seconds / period;
  return cycles - Math.floor(cycles);
}

export const rowAt = (move: Move, phase: number) =>
  move * (samples + 1) + (phase - Math.floor(phase)) * samples;

const { sin, cos, PI, hypot, atan2, sqrt } = Math;

function bakePose(data: Float32Array, move: Move, frame: number) {
  const phase = frame / samples;
  const { stride, stance } = clips[move];
  const t = phase * 2 * PI;
  const seated = move === Move.Sit;
  const phone = move === Move.Phone;
  const run = move === Move.Run;
  const swing = stride ? -sin(t - (PI * stance) / samples) : 0;
  const gait = stride / 1.14;
  const look = move === Move.Look ? sin(t) ** 3 : 0;
  const lean = run ? 0.18 : seated || phone ? 0.09 : 0.028 * gait;
  const hip = seated
    ? 0.526
    : stride
      ? (run ? 0.636 : 0.683) + (run ? -0.049 : 0.023) * cos(2 * t - (2 * PI * stance) / samples)
      : 0.707 + 0.004 * sin(t);
  const twist = 0.108 * gait * swing + 0.36 * look;
  const sway = stride ? -0.022 * cos(t - (PI * stance) / samples) : 0.009 * sin(t);
  const base = (move * (samples + 1) + frame) * columns * 4;

  // Three affine rows. The local +Y axis of each segment points towards its parent.
  function put(bone: Joint, x: number, y: number, z: number, pitch = 0, yaw = 0, length = 1) {
    const a = cos(pitch),
      b = sin(pitch),
      c = cos(yaw),
      d = sin(yaw);
    data.set(
      [c, d * b * length, d * a, x, 0, a * length, -b, y, -d, c * b * length, c * a, z],
      base + bone * 12,
    );
  }
  put(Joint.Body, sway, hip, 0, lean, twist);
  put(
    Joint.Head,
    sway,
    hip + 0.783 * cos(lean),
    0.783 * sin(lean),
    phone ? 0.36 + 0.035 * sin(t) : 0.04 * sin(t) + lean * 0.4,
    1.17 * look + twist * 0.25 + (seated ? 0.29 : 0.065) * sin(t),
  );

  for (const side of [-1, 1]) {
    const thigh = side < 0 ? Joint.LThigh : Joint.RThigh;
    const arm = side < 0 ? Joint.LArm : Joint.RArm;
    const p = (phase + (side < 0 ? 0 : 0.5)) % 1;
    const support = stance / samples;
    const u = stride ? Math.max(0, (p - support) / (1 - support)) : 0;
    // The swing adds one stride. At either end its derivative is zero,
    // leaving exactly the negative body speed throughout contact.
    const z = seated
      ? 0.414
      : stride
        ? stride * (support / 2 - p + u * u * (3 - 2 * u))
        : side * 0.048;
    const lift = sin(u * PI) ** 2 * (run ? 0.235 : 0.101);
    const y = 0.093 + lift;
    const x = side * 0.122;
    const dz = hip - y;
    const d = hypot(dz, z);
    const femur = seated || run ? 0.328 : stride ? 0.316 : 0.311;
    const bend = sqrt(Math.max(0, femur ** 2 - (d / 2) ** 2)) / d;
    const ky = (hip + y) / 2 + z * bend,
      kz = z / 2 + dz * bend;
    put(thigh, x, hip, 0, atan2(-kz, hip - ky), 0, hypot(hip - ky, kz) / 0.328);
    put(thigh + 1, x, ky, kz, atan2(kz - z, ky - y), 0, hypot(ky - y, z - kz) / 0.328);
    put(thigh + 2, x, y, z, 0.3 * sin(2 * PI * u) * sin(PI * u));

    const reading = phone && side > 0;
    const reach = side * swing * gait;
    const shoulder = reading ? -0.94 : seated ? -0.34 : 0.12 + (run ? 0.36 : 0.1) - 0.49 * reach;
    const elbow = reading
      ? -2.72 + 0.045 * sin(t)
      : seated
        ? -1.02
        : shoulder - (run ? 1.42 : 0.38 + 0.12 * reach);
    const yaw = reading ? -0.54 : -side * 0.08;
    const ax = sway + side * 0.294 * cos(twist);
    const ay = hip + 0.462 * cos(lean),
      az = 0.462 * sin(lean) - side * 0.294 * sin(twist);
    const ex = ax - 0.242 * sin(shoulder) * sin(yaw);
    const ey = ay - 0.242 * cos(shoulder),
      ez = az - 0.242 * sin(shoulder) * cos(yaw);
    put(arm, ax, ay, az, shoulder, yaw);
    put(arm + 1, ex, ey, ez, elbow, yaw);
    if (side > 0) {
      put(
        Joint.Phone,
        ex - 0.24 * sin(elbow) * sin(yaw) - 0.045,
        ey - 0.24 * cos(elbow) + 0.05,
        ez - 0.24 * sin(elbow) * cos(yaw),
        0.27,
        yaw * 0.5,
      );
    }
  }
}

export function bakeMotion() {
  const data = new Float32Array(columns * (samples + 1) * clips.length * 4);
  for (let i = 0; i < clips.length; i++) {
    for (let j = 0; j < samples; j++) bakePose(data, i, j);
    const start = i * (samples + 1) * columns * 4;
    data.copyWithin(start + samples * columns * 4, start, start + columns * 4);
  }
  return data;
}

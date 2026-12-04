/** Deterministic Voss–McCartney pink noise with a white component at the highest octave. */
export function fillPinkNoise(samples: Float32Array) {
  let seed = 98423,
    sum = 0;
  const bands = new Float64Array(12);
  const white = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x80000000 - 1;
  };
  for (let i = 0; i < samples.length; i++) {
    const row = Math.min(31 - Math.clz32((i + 1) & -(i + 1)), bands.length - 1);
    sum -= bands[row];
    bands[row] = white();
    sum += bands[row];
    samples[i] = (sum + white()) * 0.05;
  }
}

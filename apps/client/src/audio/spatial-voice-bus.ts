/** Shared stereo peak limiter for the sum of spatial voices. Unity through −1 dBFS,
 * then a smooth knee approaching full scale. The dry chat path bypasses this bus. */
export function createSpatialVoiceBus(
  ctx: BaseAudioContext,
  destination: AudioNode = ctx.destination,
) {
  const knee = 10 ** (-1 / 20);
  const curve = new Float32Array(4097);
  for (let i = 0; i < curve.length; i++) {
    const x = (4 * i) / (curve.length - 1) - 2;
    const excess = Math.abs(x) - knee;
    curve[i] =
      excess <= 0 ? x : Math.sign(x) * (knee + (1 - knee) * Math.tanh(excess / (1 - knee)));
  }
  const input = new GainNode(ctx, { gain: 0.5 });
  // The native frontal HRTF rolls off bass. A common shelf preserves the level of both
  // full-band and Opus-filtered pink noise without altering interaural level differences.
  const bass = new BiquadFilterNode(ctx, { type: 'lowshelf', frequency: 60, gain: 14 });
  const normalTreble = 0;
  const treble = new BiquadFilterNode(ctx, {
    type: 'highshelf',
    frequency: 4000,
    gain: normalTreble,
  });
  const limiter = new WaveShaperNode(ctx, { curve });
  input.connect(bass).connect(treble).connect(limiter).connect(destination);
  return {
    input,
    // Native HRTF delay changes can produce a short high-frequency impulse even when
    // Babylon splits a reversal. Only soften treble during that kernel transition.
    smoothTurn() {
      const t = ctx.currentTime,
        gain = treble.gain;
      const current = gain.value;
      gain.cancelScheduledValues(t);
      gain.setValueAtTime(current, t);
      gain.linearRampToValueAtTime(-12, t + 0.003);
      gain.setValueAtTime(-12, t + 0.115);
      gain.linearRampToValueAtTime(normalTreble, t + 0.15);
    },
    close() {
      input.disconnect();
      bass.disconnect();
      treble.disconnect();
      limiter.disconnect();
    },
  };
}

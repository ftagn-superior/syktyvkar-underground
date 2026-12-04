import { fillPinkNoise } from './voice-signal';
import { CreateAudioEngineAsync } from '@babylonjs/core/AudioV2/webAudio/webAudioEngine';
import { voiceGain } from '../../packages/contracts/src/voice';
import { createVoicePanner, VoiceGraph } from '../../apps/client/src/voice/voice-graph';
import { applyListenerPose } from '../../apps/client/src/audio/listener-pose';
import { createSpatialVoiceBus } from '../../apps/client/src/audio/spatial-voice-bus';

const rate = 48000;
const db = (ratio: number) => 10 * Math.log10(ratio);
const power = (samples: Float32Array) =>
  samples.reduce((sum, s) => sum + s * s, 0) / samples.length;
const peak = (samples: Float32Array) => samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
const frame = { listener: { x: 0, y: 0, z: 0 }, cameraAngle: Math.PI / 2, ramp: 0 };
function point(degrees: number, distance: number) {
  const rad = (degrees * Math.PI) / 180;
  return { x: distance * Math.sin(rad), y: 0, z: -distance * Math.cos(rad) };
}
function signal(ctx: OfflineAudioContext, frequency: number, inputs: number) {
  const b = ctx.createBuffer(inputs, ctx.length, ctx.sampleRate);
  const a = b.getChannelData(0);
  if (frequency) {
    for (let i = 0; i < a.length; i++)
      a[i] = Math.sin((2 * Math.PI * frequency * i) / ctx.sampleRate) * 10 ** (-1 / 20);
  } else fillPinkNoise(a);
  if (inputs === 2) b.copyToChannel(a, 1);
  return b;
}

async function render(
  degrees: number,
  channels: number,
  frequency = 0,
  mode: 'spatial' | 'dry' | 'main' = 'spatial',
  distance = 1.2,
  inputs = 1,
  sampleRate = rate,
) {
  const ctx = new OfflineAudioContext(channels, (frequency ? 1 : 5) * sampleRate, sampleRate);
  ctx.destination.channelCount = channels;
  const source = ctx.createBufferSource();
  source.buffer = signal(ctx, frequency, inputs);
  if (mode === 'main') {
    const level = ctx.createGain();
    level.gain.value = voiceGain(distance);
    source.connect(level).connect(ctx.destination);
  } else {
    const graph = new VoiceGraph(ctx, () => createSpatialVoiceBus(ctx).input);
    source.connect(graph.input);
    graph.update(
      mode === 'spatial' ? frame : undefined,
      point(degrees, distance),
      voiceGain(distance),
    );
  }
  source.start();
  const result = await ctx.startRendering();
  return Array.from({ length: channels }, (_, i) =>
    result.getChannelData(i).subarray(sampleRate / 2),
  );
}

function lag(dry: Float32Array, wet: Float32Array) {
  let best = -Infinity,
    index = 0;
  for (let lag = 0; lag <= 1024; lag++) {
    let cross = 0,
      energy = 0;
    for (let j = 0; j < 8192; j++) {
      const sample = wet[j + lag];
      cross += dry[j] * sample;
      energy += sample * sample;
    }
    const normalized = cross / Math.sqrt(energy);
    if (normalized > best) {
      best = normalized;
      index = lag;
    }
  }
  return index;
}

export async function acoustics() {
  const dry = (await render(0, 2, 0, 'main'))[0];
  const front = (await render(0, 2))[0];
  const dualMono = (await render(0, 2, 0, 'spatial', 1.2, 2))[0];
  const [wet44100] = await render(0, 2, 0, 'spatial', 1.2, 1, 44100);
  const [dry44100] = await render(0, 2, 0, 'main', 1.2, 1, 44100);
  const rows = [];
  for (let azimuth = 0; azimuth < 360; azimuth += 45) {
    const stereo = await render(azimuth, 2);
    const [mono] = await render(azimuth, 1);
    const tone = await render(azimuth, 2, 4000);
    rows.push({
      azimuth,
      stereo: db((power(stereo[0]) + power(stereo[1])) / (2 * power(dry))),
      mono: db(power(mono) / power(dry)),
      rightMinusLeft: db(power(tone[1]) / power(tone[0])),
      peakDb: db(Math.max(...tone.map(peak)) ** 2),
    });
  }
  const mainMono = (await render(0, 1, 0, 'main'))[0];
  const monoOff = (await render(90, 1, 0, 'dry'))[0];
  const sidePeaks = [];
  for (const frequency of [250, 500, 1000, 2000, 4000, 8000]) {
    const tone = await render(90, 2, frequency);
    sidePeaks.push({ frequency, peakDb: db(Math.max(...tone.map(peak)) ** 2) });
  }
  const range = [];
  for (const distance of [3, 100, 300]) {
    const [spatial] = await render(0, 2, 0, 'spatial', distance);
    const [main] = await render(0, 2, 0, 'main', distance);
    range.push(db(power(spatial) / power(main)));
  }
  return {
    rows,
    dualMonoDb: db(power(dualMono) / power(front)),
    front44100: db(power(wet44100) / power(dry44100)),
    range,
    sidePeaks,
    monoOff: db(power(monoOff) / power(mainMono)),
    lagSamples: lag(dry, front),
  };
}

export async function load(count: number) {
  const ctx = new OfflineAudioContext(2, 10 * rate, rate);
  const rampMs = ctx.listener.positionX ? 10 : 0;
  for (let i = 0; i < count; i++) {
    const tone = new OscillatorNode(ctx, { frequency: 300 + 37 * i });
    const p = createVoicePanner(ctx);
    tone.connect(p).connect(ctx.destination);
    tone.start();
    for (const [param, project] of [
      [p.positionX, Math.cos],
      [p.positionZ, Math.sin],
    ] as const) {
      // One curve reproduces the position ramps without timing main-thread wakeups or
      // processing a backlog of 625 scheduled ramps in the renderer.
      if (rampMs) {
        const curve = new Float32Array(5001);
        for (let k = 0; k < curve.length; k++) {
          const ms = k * 2,
            tick = ms - (ms % 16);
          const previous = project(i + Math.max(0, tick - 16) / 1350),
            target = project(i + tick / 1350);
          curve[k] = 10 * (previous + (target - previous) * Math.min(1, (ms - tick) / rampMs));
        }
        param.setValueCurveAtTime(curve, 0, 10);
      } else {
        for (let ms = 0; ms < 10000; ms += 16)
          param.setValueAtTime(10 * project(i + ms / 1350), ms / 1000);
      }
    }
  }
  const start = performance.now();
  const b = await ctx.startRendering();
  const ms = performance.now() - start;
  if (!power(b.getChannelData(0).subarray(rate))) throw Error('silent benchmark');
  return ms;
}

/** Render the one-update yaw change through the same Babylon listener as the game.
 * Firefox lacks OfflineAudioContext.suspend(), so it needs a live device clock. */
export async function turn() {
  const block = 1024;
  const length = 40 * block;
  const offline = new OfflineAudioContext(2, length, rate);
  const ctx =
    typeof offline.suspend === 'function' ? offline : new AudioContext({ sampleRate: rate });
  const engine = await CreateAudioEngineAsync({
    audioContext: ctx as AudioContext,
    disableDefaultUI: true,
    listenerEnabled: true,
    listenerAutoUpdate: false,
    resumeOnPause: false,
  });
  try {
    const tone = new OscillatorNode(ctx, { frequency: 1000 });
    const p = createVoicePanner(ctx);
    p.setPosition(7, 0, -7);
    const recorder =
      ctx instanceof OfflineAudioContext ? undefined : ctx.createScriptProcessor(block, 2, 1);
    const bus = createSpatialVoiceBus(ctx, recorder ?? ctx.destination);
    tone
      .connect(new GainNode(ctx, { gain: 0.1 }))
      .connect(p)
      .connect(bus.input);
    const orient = (angle: number) => {
      if (applyListenerPose(engine, frame.listener, angle, !!ctx.listener.positionX))
        bus.smoothTurn();
    };
    orient(Math.PI / 2);
    tone.start();
    let tape: AudioBuffer;
    if (ctx instanceof OfflineAudioContext) {
      const frames = Array.from({ length: 8 }, (_, i) => ctx.suspend((25 * block) / rate + i / 60));
      const rendering = ctx.startRendering();
      for (const boundary of frames) {
        await boundary;
        orient((3 * Math.PI) / 2);
        await ctx.resume();
      }
      tape = await rendering;
    } else {
      await ctx.resume();
      recorder!.connect(ctx.destination);
      tape = ctx.createBuffer(2, length, rate);
      await new Promise<void>((done, fail) => {
        let n = 0;
        const timer = setTimeout(
          () => fail(Error('No real-time audio clock for turn measurement')),
          8000,
        );
        recorder!.onaudioprocess = (event) => {
          for (let i = 0; i < 2; i++)
            tape.copyToChannel(event.inputBuffer.getChannelData(i), i, n * block);
          n++;
          if (n >= 25 && n < 33) orient((3 * Math.PI) / 2);
          if (n === 40) {
            clearTimeout(timer);
            recorder!.onaudioprocess = null;
            done();
          }
        };
      });
      recorder!.disconnect();
    }
    const filterCtx = new OfflineAudioContext(2, length, rate);
    const source = filterCtx.createBufferSource();
    source.buffer = tape;
    let last: AudioNode = source;
    // Eighth-order Butterworth high-pass. Web Audio highpass Q is expressed in dB.
    for (let k = 0; k < 4; k++)
      last = last.connect(
        new BiquadFilterNode(filterCtx, {
          type: 'highpass',
          frequency: 8000,
          Q: 20 * Math.log10(1 / (2 * Math.cos(((2 * k + 1) * Math.PI) / 16))),
        }),
      );
    last.connect(filterCtx.destination);
    source.start();
    const high = await filterCtx.startRendering();
    const slice = (b: AudioBuffer, i: number) => b.getChannelData(i).subarray(21 * 1024, 36 * 1024);
    const max = (b: AudioBuffer) => Math.max(peak(slice(b, 0)), peak(slice(b, 1)));
    const pre =
      power(tape.getChannelData(1).subarray(16 * 1024, 20 * 1024)) /
      power(tape.getChannelData(0).subarray(16 * 1024, 20 * 1024));
    const post =
      power(tape.getChannelData(1).subarray(35 * 1024)) /
      power(tape.getChannelData(0).subarray(35 * 1024));
    return {
      parameterRamp: engine.parameterRampDuration,
      listenerRamp: ctx.listener.positionX ? engine.parameterRampDuration : 0,
      burstDb: 20 * Math.log10(max(high) / max(tape)),
      preDb: db(pre),
      postDb: db(post),
    };
  } finally {
    engine.dispose();
  }
}

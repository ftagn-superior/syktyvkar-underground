import type { Vec3 } from '@su/contracts';
import { voiceDirection, type Hemisphere, type VoiceListenerFrame } from './voice-spatial';

const TAU = 0.05;
const MIX_SETTLED = 10 * TAU;
export const HRTF_GAIN = 1;

export function createVoicePanner(ctx: BaseAudioContext) {
  return new PannerNode(ctx, {
    panningModel: 'HRTF',
    distanceModel: 'inverse',
    rolloffFactor: 0,
    refDistance: 1,
    coneInnerAngle: 360,
    coneOuterAngle: 360,
    channelCount: 1,
    channelCountMode: 'explicit',
  });
}

function mixGain(param: AudioParam, value: number, time: number) {
  param.cancelScheduledValues(time);
  param.setTargetAtTime(value, time, TAU);
  param.setValueAtTime(value, time + MIX_SETTLED);
}

function move(param: AudioParam, value: number, time: number, ramp: number) {
  param.cancelScheduledValues(time);
  if (ramp) {
    param.setValueAtTime(param.value, time);
    param.linearRampToValueAtTime(value, time + ramp);
  } else param.setValueAtTime(value, time);
}

/** One consumer, sharing the world's native listener. Its dry path works before engine readiness. */
export class VoiceGraph {
  readonly input: GainNode;
  readonly output: GainNode;
  private dry: GainNode;
  private wet: GainNode;
  private panner?: PannerNode;
  private unavailable = false;
  private connected = false;
  private spatial = false;
  private gain = 0;
  private silentSince?: number;
  private dryAt = 0;
  private lastPosition?: Vec3;
  private hemisphere: Hemisphere = 1;
  azimuthDeg?: number;

  constructor(private ctx: BaseAudioContext) {
    this.input = new GainNode(ctx, { gain: 0, channelCount: 1, channelCountMode: 'explicit' });
    this.dry = ctx.createGain();
    this.wet = new GainNode(ctx, { gain: 0 });
    this.output = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit' });
    this.input.connect(this.dry).connect(this.output);
    this.wet.connect(this.output);
  }
  get mode() {
    return this.spatial ? ('spatial' as const) : ('dry' as const);
  }
  get pannerActive() {
    return this.connected;
  }

  update(frame: VoiceListenerFrame | undefined, speaker: Vec3 | undefined, gain: number) {
    const t = this.ctx.currentTime;
    this.silentSince = gain === 0 ? (this.silentSince ?? t) : undefined;
    if (frame && speaker && gain > 0 && !this.unavailable && !this.panner) {
      try {
        this.panner = createVoicePanner(this.ctx);
        this.panner.connect(this.wet);
      } catch {
        this.unavailable = true;
      }
    }
    const spatial = !!(frame && speaker && this.panner && !this.unavailable);
    if (spatial && frame && speaker && this.panner && (gain > 0 || this.connected)) {
      const dir = voiceDirection(frame.listener, frame.cameraAngle, speaker, this.hemisphere);
      if (dir) {
        this.azimuthDeg = dir.azimuthDeg;
        this.hemisphere = dir.hemisphere;
        const { x, y, z } = dir.position;
        const last = this.lastPosition;
        if (!last || x !== last.x || y !== last.y || z !== last.z) {
          const ramp = this.connected ? frame.ramp : 0;
          move(this.panner.positionX, x, t, ramp);
          move(this.panner.positionY, y, t, ramp);
          move(this.panner.positionZ, z, t, ramp);
          this.lastPosition = dir.position;
        }
      }
      if (!this.connected && gain > 0) {
        this.input.connect(this.panner);
        this.connected = true;
      }
    } else this.azimuthDeg = undefined;

    if (spatial !== this.spatial) {
      mixGain(this.wet.gain, spatial ? HRTF_GAIN : 0, t);
      mixGain(this.dry.gain, spatial ? 0 : 1, t);
      this.spatial = spatial;
      if (!spatial) this.dryAt = t;
    }
    if (gain !== this.gain) {
      this.input.gain.setTargetAtTime(gain, t, TAU);
      this.gain = gain;
    }
    if (
      this.connected &&
      this.panner &&
      ((!spatial && t - this.dryAt >= MIX_SETTLED) ||
        (this.silentSince !== undefined && t - this.silentSince >= 1))
    ) {
      this.input.disconnect(this.panner);
      this.connected = false;
      this.lastPosition = undefined;
    }
  }

  close() {
    this.input.disconnect();
    this.dry.disconnect();
    this.panner?.disconnect();
    this.wet.disconnect();
    this.output.disconnect();
  }
}

/** Per-ear meters are only allocated for the voice diagnostics overlay. */
export class VoiceMeters {
  private split: ChannelSplitterNode;
  private mono: AnalyserNode;
  private ears: AnalyserNode[];
  private samples = new Float32Array(2048);
  constructor(output: AudioNode) {
    const ctx = output.context;
    this.mono = ctx.createAnalyser();
    output.connect(this.mono);
    this.split = ctx.createChannelSplitter(2);
    output.connect(this.split);
    this.ears = [0, 1].map((channel) => {
      const ear = ctx.createAnalyser();
      this.split.connect(ear, channel);
      return ear;
    });
  }
  private level(node: AnalyserNode) {
    node.getFloatTimeDomainData(this.samples);
    let power = 0;
    for (const sample of this.samples) power += sample * sample;
    return 10 * Math.log10(Math.max(1e-16, power / this.samples.length));
  }
  private peakHz(node: AnalyserNode) {
    node.getFloatFrequencyData(this.samples);
    let bin = 0;
    for (let i = 1; i < node.frequencyBinCount; i++)
      if (this.samples[i] > this.samples[bin]) bin = i;
    return (bin * node.context.sampleRate) / node.fftSize;
  }
  read() {
    const [left, right] = this.ears;
    return {
      db: this.level(this.mono),
      leftDb: this.level(left),
      rightDb: this.level(right),
      leftHz: this.peakHz(left),
      rightHz: this.peakHz(right),
    };
  }
  close() {
    this.split.disconnect();
    this.mono.disconnect();
    for (const ear of this.ears) ear.disconnect();
  }
}

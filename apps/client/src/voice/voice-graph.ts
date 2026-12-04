import type { Vec3 } from '@su/contracts';
import { voiceDirection, type Hemisphere, type VoiceListenerFrame } from './voice-spatial';

const TAU = 0.05;
const MIX_SETTLED = 10 * TAU;
// Front pink noise at 48 kHz, calibrated against the dry graph on Chromium and Firefox.
export const HRTF_GAIN = 1.27;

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
  readonly meters?: VoiceMeters;
  private dry: GainNode;
  private wet: GainNode;
  // undefined until first audible use, null when the native graph is unavailable.
  private panner?: PannerNode | null;
  private connected = false;
  private spatial = false;
  private gain = 0;
  private silentSince?: number;
  private dryAt = 0;
  private lastPosition?: Vec3;
  private hemisphere: Hemisphere = 1;
  direction?: ReturnType<typeof voiceDirection>;

  constructor(
    private ctx: BaseAudioContext,
    private spatialOutput: () => AudioNode,
    debug = false,
  ) {
    this.input = ctx.createGain();
    this.input.gain.value = 0;
    this.input.channelCount = 1;
    this.input.channelCountMode = 'explicit';
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.wet.gain.value = 0;
    this.input.connect(this.dry).connect(ctx.destination);
    if (debug) this.meters = new VoiceMeters(this.dry, this.wet);
  }
  get mode(): 'spatial' | 'dry' {
    return this.spatial ? 'spatial' : 'dry';
  }
  get pannerActive() {
    return this.connected;
  }

  private spatialPanner(audible: boolean) {
    if (this.panner === undefined && audible) {
      try {
        this.panner = createVoicePanner(this.ctx);
        this.wet.connect(this.spatialOutput());
        this.panner.connect(this.wet);
      } catch {
        this.panner = null;
      }
    }
    return this.panner;
  }

  update(frame: VoiceListenerFrame | undefined, speaker: Vec3 | undefined, gain: number) {
    const t = this.ctx.currentTime;
    this.silentSince = gain === 0 ? (this.silentSince ?? t) : undefined;
    const panner = frame && speaker && this.spatialPanner(gain > 0);
    if (panner && frame && speaker && (gain > 0 || this.connected)) {
      const dir = voiceDirection(frame.listener, frame.cameraAngle, speaker, this.hemisphere);
      this.direction = dir;
      if (dir) {
        this.hemisphere = dir.hemisphere;
        const { x, y, z } = dir.position;
        const last = this.lastPosition;
        if (!last || x !== last.x || y !== last.y || z !== last.z) {
          const ramp = this.connected ? frame.ramp : 0;
          move(panner.positionX, x, t, ramp);
          move(panner.positionY, y, t, ramp);
          move(panner.positionZ, z, t, ramp);
          this.lastPosition = dir.position;
        }
      }
      if (!this.connected && gain > 0) {
        this.input.connect(panner);
        this.connected = true;
      }
    } else this.direction = undefined;

    const spatial = !!panner;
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
    this.meters?.close();
  }
}

/** Per-ear meters are only allocated for the voice diagnostics overlay. */
export class VoiceMeters {
  private sum: GainNode;
  private split: ChannelSplitterNode;
  private mono: AnalyserNode;
  private ears: AnalyserNode[];
  private samples = new Float32Array(2048);
  constructor(dry: AudioNode, wet: AudioNode) {
    const ctx = dry.context;
    this.sum = ctx.createGain();
    this.sum.channelCount = 2;
    this.sum.channelCountMode = 'explicit';
    dry.connect(this.sum);
    wet.connect(this.sum);
    this.mono = ctx.createAnalyser();
    this.sum.connect(this.mono);
    this.split = ctx.createChannelSplitter(2);
    this.sum.connect(this.split);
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
    this.sum.disconnect();
    this.split.disconnect();
    this.mono.disconnect();
    for (const ear of this.ears) ear.disconnect();
  }
}

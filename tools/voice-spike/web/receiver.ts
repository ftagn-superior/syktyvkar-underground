import type { types as rtc } from 'mediasoup-client';
import { voiceGain, type Vec3, type VoiceRange } from '@su/contracts';

export interface Sample {
  at: number;
  packets: number;
  lost: number;
  concealed: number | null;
  samples: number | null;
  db: number;
  lastPacketAt: number;
  packetClock: 'rtc' | 'sample';
  delivering: boolean;
}
export class Receiver {
  readonly history: Sample[] = [];
  delivering = false;
  private readonly stream: MediaStream;
  private readonly element = new Audio();
  private readonly source: MediaStreamAudioSourceNode;
  private readonly gain: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly wave = new Float32Array(2048);
  constructor(
    readonly consumer: rtc.Consumer,
    readonly speaker: string,
    private ctx: AudioContext,
  ) {
    this.stream = new MediaStream([consumer.track]);
    // Chromium needs a media element pulling remote samples even for a Web Audio graph.
    this.element.muted = true;
    this.element.srcObject = this.stream;
    void this.element.play().catch(() => {});
    this.source = ctx.createMediaStreamSource(this.stream);
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = this.wave.length;
    this.source.connect(this.gain).connect(this.analyser).connect(ctx.destination);
  }
  private target = -1;
  position(a: Vec3 | undefined, b: Vec3 | undefined, range: VoiceRange) {
    const target = a && b ? voiceGain(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z), range) : 0;
    if (this.target === target) return;
    this.gain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.05);
    this.target = target;
  }
  sample(stat: RTCInboundRtpStreamStats | undefined, at: number) {
    this.analyser.getFloatTimeDomainData(this.wave);
    let sum = 0;
    for (const x of this.wave) sum += x * x;
    const db = 10 * Math.log10(Math.max(1e-12, sum / this.wave.length));
    const previous = this.history.at(-1),
      packets = stat?.packetsReceived ?? 0;
    const timestamp = stat?.lastPacketReceivedTimestamp;
    const lastPacketAt = timestamp
      ? timestamp > 1e12
        ? timestamp
        : performance.timeOrigin + timestamp
      : packets !== previous?.packets
        ? at
        : (previous?.lastPacketAt ?? 0);
    this.history.push({
      at,
      packets,
      lost: stat?.packetsLost ?? 0,
      concealed: stat?.concealedSamples ?? null,
      samples: stat?.totalSamplesReceived ?? null,
      db,
      lastPacketAt,
      packetClock: timestamp ? 'rtc' : 'sample',
      delivering: this.delivering,
    });
    if (this.history.length > 600) this.history.shift();
  }
  close() {
    this.consumer.close();
    this.source.disconnect();
    this.gain.disconnect();
    this.analyser.disconnect();
    this.element.pause();
    this.element.srcObject = null;
  }
}

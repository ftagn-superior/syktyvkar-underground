import type { types as rtc } from 'mediasoup-client';
import { voiceGain, type Vec3 } from '@su/contracts';
import type { GameAudio } from '../audio/game-audio';

function elementMode() {
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  try {
    return !ios && localStorage.getItem('su.voice.playback') === 'element';
  } catch {
    return false;
  }
}
export class VoicePlayback {
  private sink = new Audio();
  private source?: MediaStreamAudioSourceNode;
  private gain?: GainNode;
  private analyser?: AnalyserNode;
  private samples = new Float32Array(1024);
  private distance?: number;
  private target = -1;
  private previousPackets = 0;
  private observedPacketAt = 0;
  delivering = false;
  constructor(
    readonly consumer: rtc.Consumer,
    readonly speaker: string,
    private audio: GameAudio,
    debug: boolean,
  ) {
    const stream = new MediaStream([consumer.track]);
    this.sink.muted = !elementMode();
    this.sink.volume = this.sink.muted ? 1 : 0;
    this.sink.srcObject = stream;
    if (this.sink.muted) {
      const ctx = audio.voiceContext;
      if (!ctx) throw Error('Audio context unavailable');
      this.source = ctx.createMediaStreamSource(stream);
      this.gain = ctx.createGain();
      this.gain.gain.value = 0;
      this.source.connect(this.gain).connect(ctx.destination);
      if (debug) {
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = this.samples.length;
        this.gain.connect(this.analyser);
      }
    }
    void this.sink.play().catch(() => {});
  }
  position(a: Vec3 | undefined, b: Vec3 | undefined) {
    this.distance = a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : undefined;
    const gain =
      this.distance === undefined ? 0 : voiceGain(this.distance) * this.audio.voiceVolume;
    if (gain === this.target) return;
    this.target = gain;
    if (this.gain) this.gain.gain.setTargetAtTime(gain, this.gain.context.currentTime, 0.05);
    else this.sink.volume = gain;
  }
  async stats() {
    const report = await this.consumer.getStats();
    let packets = 0,
      lost = 0,
      jitter = 0,
      lastPacketAt = 0;
    for (const s of report.values())
      if (s.type === 'inbound-rtp') {
        packets = s.packetsReceived;
        lost = s.packetsLost;
        jitter = s.jitter;
        if (s.lastPacketReceivedTimestamp)
          lastPacketAt =
            s.lastPacketReceivedTimestamp > 1e12
              ? s.lastPacketReceivedTimestamp
              : performance.timeOrigin + s.lastPacketReceivedTimestamp;
      }
    if (packets > this.previousPackets) this.observedPacketAt = Date.now();
    this.previousPackets = packets;
    lastPacketAt ||= this.observedPacketAt;
    let db: number | null = null;
    if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.samples);
      let energy = 0;
      for (const sample of this.samples) energy += sample * sample;
      db = 10 * Math.log10(Math.max(1e-16, energy / this.samples.length));
    }
    return {
      consumerId: this.consumer.id,
      speaker: this.speaker,
      packets,
      lost,
      jitterMs: jitter * 1000,
      lastPacketAt,
      db,
      distance: this.distance,
      gain: this.target,
      delivering: this.delivering,
    };
  }
  close() {
    this.consumer.close();
    this.source?.disconnect();
    this.gain?.disconnect();
    this.analyser?.disconnect();
    this.sink.pause();
    this.sink.srcObject = null;
  }
}

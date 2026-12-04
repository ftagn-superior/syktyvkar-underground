import type { types as rtc } from 'mediasoup-client';
import { voiceGain, type Vec3 } from '@su/contracts';
import type { GameAudio } from '../audio/game-audio';
import { validPosition } from '../audio/policy';
import { VoiceGraph } from './voice-graph';
import type { VoiceListenerFrame } from './voice-spatial';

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
  private graph?: VoiceGraph;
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
      this.graph = new VoiceGraph(ctx, () => audio.voiceSpatialOutput(), debug);
      this.source.connect(this.graph.input);
    }
    void this.sink.play().catch(() => {});
  }
  position(a: Vec3 | undefined, b: Vec3 | undefined, frame: VoiceListenerFrame | undefined) {
    this.distance =
      validPosition(a) && validPosition(b)
        ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
        : undefined;
    const gain =
      this.distance === undefined ? 0 : voiceGain(this.distance) * this.audio.voiceVolume;
    if (this.graph)
      this.graph.update(
        frame,
        this.distance === undefined ? undefined : b,
        this.delivering ? gain : 0,
      );
    else if (gain !== this.target) this.sink.volume = gain;
    this.target = gain;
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
    return {
      consumerId: this.consumer.id,
      speaker: this.speaker,
      packets,
      lost,
      jitterMs: jitter * 1000,
      lastPacketAt,
      db: null,
      leftDb: null,
      rightDb: null,
      leftHz: null,
      rightHz: null,
      ...this.graph?.meters?.read(),
      mode: this.graph?.mode ?? ('element' as const),
      azimuthDeg: this.graph?.direction?.azimuthDeg,
      horizontalDistance: this.graph?.direction?.horizontalDistance,
      pannerActive: this.graph?.pannerActive ?? false,
      distance: this.distance,
      gain: this.target,
      delivering: this.delivering,
    };
  }
  close() {
    this.consumer.close();
    this.source?.disconnect();
    this.graph?.close();
    this.sink.pause();
    this.sink.srcObject = null;
  }
}

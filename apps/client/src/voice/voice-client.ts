import type { Device, types as rtc } from 'mediasoup-client';
import type {
  VoiceAccess,
  VoiceAnswers,
  VoiceEvent,
  VoiceMessage,
  VoiceRequest,
  VoiceRequests,
} from '@su/contracts';
import type { GameAudio } from '../audio/game-audio';
import { VoicePlayback } from './voice-playback';

type TrackSample = Awaited<ReturnType<VoicePlayback['stats']>> & {
  rttMs: number | null;
  candidate: string | null;
};

let sequence = 0;
export class VoiceClient {
  private device?: Device;
  private ice: RTCIceServer[] = [];
  private recv?: rtc.Transport;
  private send?: rtc.Transport;
  private publisher?: rtc.Producer;
  private track?: MediaStreamTrack;
  private preparation?: Promise<void>;
  private initializing?: Promise<void>;
  private sampling?: { result: Promise<TrackSample[]>; stop(): void };
  private captureEpoch = 0;
  private publicationEpoch = 0;
  private closed = false;
  private warned = false;
  private allowed = false;
  private consumers = new Set<string>();
  readonly playback = new Map<string, VoicePlayback>();
  ready = false;
  readonly joinedAt = Date.now();
  private pending = new Map<number, (value: VoiceMessage | Error) => void>();
  constructor(
    private signal: (message: VoiceRequest) => void,
    private audio: GameAudio,
    private access: (value: VoiceAccess) => void,
    private notice: (text: string) => void,
    private debug: boolean,
    private captureEnded: () => void,
  ) {}
  rpc<K extends keyof VoiceRequests>(type: K, data: VoiceRequests[K]): Promise<VoiceAnswers[K]> {
    if (this.closed) return Promise.reject(Error('WORLD_NOT_READY'));
    const reqId = ++sequence;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        fail(Error('VOICE_TIMEOUT'));
      }, 8000);
      this.pending.set(reqId, (value) => {
        clearTimeout(timer);
        if (value instanceof Error) fail(value);
        else if (value.type === 'error') fail(Error(value.code));
        else ok(value as unknown as VoiceAnswers[K]);
      });
      this.signal({ type, ...data, reqId } as VoiceRequest);
    });
  }
  receive(message: VoiceMessage) {
    if (this.closed) return;
    if ('reqId' in message) {
      this.pending.get(message.reqId)?.(message);
      this.pending.delete(message.reqId);
      return;
    }
    if (message.type === 'voiceState') {
      this.permissions(message);
      if (!message.available) this.close();
    } else if (message.type === 'consumerState') {
      const playback = this.playback.get(message.consumerId);
      if (playback) playback.delivering = message.delivering;
    } else if (message.type === 'consumerClosed') {
      this.consumers.delete(message.consumerId);
      this.playback.get(message.consumerId)?.close();
      this.playback.delete(message.consumerId);
    } else
      void this.consume(message).catch(() => {
        if (!this.closed && this.consumers.has(message.consumerId))
          this.notice('Не удалось подключить голос игрока');
      });
  }
  start() {
    return (this.initializing ??= this.join());
  }
  private async join() {
    const welcome = await this.rpc('voiceJoin', {});
    if (this.closed) return;
    this.permissions(welcome);
    if (!welcome.available) return;
    const { Device } = await import('mediasoup-client');
    if (this.closed) return;
    this.device = new Device();
    await this.device.load({
      routerRtpCapabilities: welcome.routerRtpCapabilities as rtc.RtpCapabilities,
    });
    this.ice = welcome.iceServers;
    this.recv = await this.transport('recv');
    this.ready = true;
  }
  private permissions(value: VoiceAccess) {
    this.allowed = value.available && value.canPublish;
    if (!this.allowed) {
      this.publicationEpoch++;
      this.publisher?.close();
      this.publisher = undefined;
      this.release();
    }
    this.access(value);
  }
  private async transport(direction: 'recv' | 'send') {
    const device = this.device!;
    const answer = await this.rpc(
      'createTransport',
      direction === 'recv'
        ? { direction, rtpCapabilities: device.recvRtpCapabilities }
        : { direction },
    );
    if (this.closed) throw Error('WORLD_NOT_READY');
    const options = { ...answer, iceServers: this.ice } as rtc.TransportOptions;
    const t =
      direction === 'recv'
        ? device.createRecvTransport(options)
        : device.createSendTransport(options);
    t.on(
      'connect',
      ({ dtlsParameters }, ok, fail) =>
        void this.rpc('connectTransport', { transportId: t.id, dtlsParameters }).then(
          () => ok(),
          fail,
        ),
    );
    if (direction === 'send')
      t.on(
        'produce',
        ({ rtpParameters }, ok, fail) =>
          void this.rpc('produce', { transportId: t.id, kind: 'audio', rtpParameters }).then(
            (r) => ok({ id: r.producerId }),
            fail,
          ),
      );
    let timer: ReturnType<typeof setTimeout>;
    let restarting = false;
    const restart = async () => {
      if (t.closed || restarting) return;
      restarting = true;
      try {
        const { iceParameters } = await this.rpc('restartIce', { transportId: t.id });
        if (!t.closed) await t.restartIce({ iceParameters: iceParameters as rtc.IceParameters });
      } catch {
        if (!t.closed) this.notice('Не удалось восстановить голосовое соединение');
      } finally {
        restarting = false;
      }
    };
    t.on('connectionstatechange', (state) => {
      clearTimeout(timer);
      if (state === 'failed') void restart();
      if (state === 'disconnected') timer = setTimeout(restart, 2000);
    });
    t.observer.on('close', () => clearTimeout(timer));
    return t;
  }
  private async consume(m: Extract<VoiceEvent, { type: 'consumerNew' }>) {
    if (this.consumers.has(m.consumerId)) return;
    this.consumers.add(m.consumerId);
    if (!this.recv) await this.initializing;
    if (!this.recv || this.closed || !this.consumers.has(m.consumerId)) return;
    const c = await this.recv.consume({
      id: m.consumerId,
      producerId: m.producerId,
      kind: 'audio',
      rtpParameters: m.rtpParameters as rtc.RtpParameters,
    });
    if (this.closed || !this.consumers.has(c.id)) {
      c.close();
      return;
    }
    try {
      this.playback.set(c.id, new VoicePlayback(c, m.speakerEntityId, this.audio, this.debug));
    } catch (error) {
      c.close();
      throw error;
    }
    await this.rpc('consumerReady', { consumerId: c.id });
  }
  prepare() {
    if (!this.allowed || this.closed) return Promise.reject(Error('WORLD_NOT_READY'));
    if (this.preparation) return this.preparation;
    this.preparation = this.prepareMic().finally(() => {
      this.preparation = undefined;
    });
    return this.preparation;
  }
  private async prepareMic() {
    const epoch = this.captureEpoch,
      publication = this.publicationEpoch;
    if (this.track?.readyState === 'live' && this.publisher) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    const track = stream.getAudioTracks()[0];
    try {
      if (this.closed || epoch !== this.captureEpoch) throw Error('CAPTURE_CANCELLED');
      if (!this.warned && track.getSettings().echoCancellation !== true) {
        this.warned = true;
        this.notice('Ваш браузер не подавляет эхо — используйте наушники');
      }
      this.track = track;
      track.addEventListener(
        'ended',
        () => {
          if (this.track === track) this.captureEnded();
        },
        { once: true },
      );
      await this.initializing;
      if (this.closed || epoch !== this.captureEpoch) throw Error('CAPTURE_CANCELLED');
      this.send ??= await this.transport('send');
      if (this.closed || epoch !== this.captureEpoch) throw Error('CAPTURE_CANCELLED');
      if (this.publisher) await this.publisher.replaceTrack({ track });
      else {
        const p = await this.send.produce({
          track,
          stopTracks: false,
          zeroRtpOnPause: true,
          codecOptions: { opusDtx: true, opusFec: true, opusStereo: false },
        });
        p.pause();
        if (this.closed || publication !== this.publicationEpoch) {
          p.close();
          throw Error('CAPTURE_CANCELLED');
        }
        this.publisher = p;
      }
      if (epoch !== this.captureEpoch) throw Error('CAPTURE_CANCELLED');
    } catch (error) {
      track.stop();
      if (this.track === track) this.track = undefined;
      throw error;
    }
  }
  async talk(on: boolean) {
    const p = this.publisher;
    if (!p) {
      if (on) throw Error('NO_PRODUCER');
      return;
    }
    if (on) p.resume();
    else p.pause();
    try {
      await this.rpc('talking', { on });
    } catch (error) {
      if (on && !p.closed) p.pause();
      throw error;
    }
  }
  release() {
    this.captureEpoch++;
    this.track?.stop();
    this.track = undefined;
    this.publisher?.pause();
  }
  private async readTracks(): Promise<TrackSample[]> {
    const report = await this.recv?.getStats().catch(() => undefined);
    let rttMs: number | null = null,
      candidate: string | null = null;
    for (const s of report?.values() ?? [])
      if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') {
        rttMs = s.currentRoundTripTime == null ? null : s.currentRoundTripTime * 1000;
        const local = report!.get(s.localCandidateId);
        candidate = [local?.candidateType, local?.protocol].filter(Boolean).join('/');
      }
    const samples = await Promise.all(
      [...this.playback.values()].map(async (r) => {
        try {
          return { ...(await r.stats()), rttMs, candidate };
        } catch (error) {
          if (!r.consumer.closed) throw error;
        }
      }),
    );
    return samples.filter((s) => s !== undefined);
  }

  private sampleTracks(): Promise<TrackSample[]> {
    if (!this.ready || this.closed) return Promise.resolve([]);
    if (this.sampling) return this.sampling.result;
    let stop!: () => void;
    // Some browsers leave getStats pending while closing an ICE transport. Share one
    // native read and release its callers as soon as the world is left.
    const result = new Promise<TrackSample[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('VOICE_STATS_TIMEOUT')), 2000);
      stop = () => {
        clearTimeout(timer);
        resolve([]);
      };
      void this.readTracks()
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(timer);
          this.sampling = undefined;
        });
    });
    this.sampling = { result, stop };
    return result;
  }

  async stats() {
    const tracks = await this.sampleTracks();
    return {
      joinedAt: this.joinedAt,
      ready: this.ready,
      send: !!this.send,
      on: !!this.publisher && !this.publisher.paused,
      tracks,
    };
  }
  close() {
    this.closed = true;
    this.ready = false;
    this.sampling?.stop();
    this.sampling = undefined;
    this.consumers.clear();
    this.release();
    for (const done of this.pending.values()) done(Error('WORLD_NOT_READY'));
    this.pending.clear();
    for (const r of this.playback.values()) r.close();
    this.playback.clear();
    this.publisher?.close();
    this.send?.close();
    this.recv?.close();
    this.publisher = undefined;
    this.send = undefined;
    this.recv = undefined;
    this.allowed = false;
  }
}

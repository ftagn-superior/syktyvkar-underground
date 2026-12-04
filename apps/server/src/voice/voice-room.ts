import type { types as rtc } from 'mediasoup';
import {
  nextDelivery,
  type Vec3,
  type VoiceAccess,
  type VoiceAnswer,
  type VoiceEvent,
  type VoiceRequest,
} from '@su/contracts';
import type { MediaPort } from './media.js';

interface WorldPort {
  player(id: string): (Vec3 & { entityId: string }) | undefined;
  visible(listener: string, speakerEntityId: string): boolean;
  access(id: string): VoiceAccess;
  send(id: string, event: VoiceEvent): void;
  active(id: string, active: boolean): void;
}
interface Peer {
  id: string;
  entityId: string;
  transports: Partial<Record<'send' | 'recv', rtc.WebRtcTransport>>;
  caps?: rtc.RtpCapabilities;
  producer?: rtc.Producer;
  publicationEpoch: number;
  tail: Promise<unknown>;
}
interface Link {
  key: string;
  listener: Peer;
  speaker: Peer;
  producer: rtc.Producer;
  allowed: boolean;
  outsideSince: number;
  ready: boolean;
  queued: boolean;
  failed?: boolean;
  consumer?: rtc.Consumer;
}
export class VoiceRoom {
  private peers = new Map<string, Peer>();
  private links = new Map<string, Link>();
  private rate = new Map<string, number[]>();
  private switches = 0;
  private deliveringNotVisible = 0;
  constructor(
    private media: MediaPort,
    private world: WorldPort,
  ) {}

  request(id: string, message: VoiceRequest): Promise<VoiceAnswer> {
    const now = Date.now(),
      times = (this.rate.get(id) ?? []).filter((t) => now - t < 5000);
    if (times.length >= 30) return Promise.reject(Error('RATE_LIMITED'));
    times.push(now);
    this.rate.set(id, times);
    const player = this.world.player(id),
      access = this.world.access(id);
    if (!player) return Promise.reject(Error('WORLD_NOT_READY'));
    if (message.type === 'voiceJoin') {
      this.leave(id);
      if (access.available)
        this.peers.set(id, {
          id,
          entityId: player.entityId,
          transports: {},
          publicationEpoch: 0,
          tail: Promise.resolve(),
        });
      return Promise.resolve({
        type: 'voiceWelcome',
        ...access,
        routerRtpCapabilities: this.media.capabilities,
        iceServers: access.available ? this.media.iceServers(id) : [],
      });
    }
    if (message.type === 'voiceLeave') {
      this.leave(id);
      return Promise.resolve({ type: 'ok' });
    }
    if (!this.media.available) return Promise.reject(Error('VOICE_UNAVAILABLE'));
    const peer = this.peers.get(id);
    if (!peer) return Promise.reject(Error('WORLD_NOT_READY'));
    const response = peer.tail.then(() => this.handle(peer, message));
    peer.tail = response.catch(() => {});
    return response;
  }
  private check(peer: Peer, publish = false) {
    if (this.peers.get(peer.id) !== peer || !this.world.player(peer.id))
      throw Error('WORLD_NOT_READY');
    const access = this.world.access(peer.id);
    if (!access.available || (publish && !access.canPublish))
      throw Error(access.reason ?? 'VOICE_UNAVAILABLE');
  }
  private async handle(peer: Peer, m: VoiceRequest): Promise<VoiceAnswer> {
    this.check(peer);
    switch (m.type) {
      case 'createTransport': {
        if (m.direction !== 'send' && m.direction !== 'recv') throw Error('INVALID_INPUT');
        this.check(peer, m.direction === 'send');
        if (peer.transports[m.direction] || (m.direction === 'recv' && !m.rtpCapabilities))
          throw Error('INVALID_INPUT');
        const transport = await this.media.createTransport();
        try {
          this.check(peer, m.direction === 'send');
        } catch (error) {
          transport.close();
          throw error;
        }
        peer.transports[m.direction] = transport;
        if (m.direction === 'recv') peer.caps = m.rtpCapabilities as rtc.RtpCapabilities;
        return {
          type: 'transport',
          id: transport.id,
          iceParameters: transport.iceParameters,
          iceCandidates: transport.iceCandidates,
          dtlsParameters: transport.dtlsParameters,
        };
      }
      case 'connectTransport':
      case 'restartIce': {
        const transport = Object.values(peer.transports).find((t) => t.id === m.transportId);
        if (!transport) throw Error('UNKNOWN_TRANSPORT');
        if (m.type === 'restartIce')
          return { type: 'iceParameters', iceParameters: await transport.restartIce() };
        await transport.connect({ dtlsParameters: m.dtlsParameters as rtc.DtlsParameters });
        return { type: 'ok' };
      }
      case 'produce': {
        this.check(peer, true);
        const epoch = peer.publicationEpoch,
          transport = peer.transports.send;
        const params = m.rtpParameters as rtc.RtpParameters;
        if (
          m.kind !== 'audio' ||
          params?.codecs?.length !== 1 ||
          params.codecs[0]?.mimeType?.toLowerCase() !== 'audio/opus'
        )
          throw Error('INVALID_INPUT');
        if (!transport || transport.id !== m.transportId) throw Error('UNKNOWN_TRANSPORT');
        if (peer.producer) throw Error('ALREADY_PRODUCING');
        const producer = await transport.produce({
          kind: 'audio',
          rtpParameters: params,
          paused: true,
        });
        try {
          this.check(peer, true);
          if (peer.publicationEpoch !== epoch) throw Error('VOICE_MUTED');
        } catch (error) {
          producer.close();
          throw error;
        }
        peer.producer = producer;
        return { type: 'produced', producerId: producer.id };
      }
      case 'talking': {
        if (typeof m.on !== 'boolean') throw Error('INVALID_INPUT');
        this.check(peer, m.on);
        const producer = peer.producer;
        if (!producer) throw Error('NO_PRODUCER');
        if (m.on) await producer.resume();
        else await producer.pause();
        this.check(peer, m.on);
        if (peer.producer !== producer) throw Error('NO_PRODUCER');
        this.world.active(peer.id, !producer.closed && !producer.paused);
        return { type: 'ok' };
      }
      case 'consumerReady':
        for (const link of this.links.values())
          if (link.listener === peer && link.consumer?.id === m.consumerId) {
            link.ready = true;
            this.enqueue(link);
            break;
          }
        return { type: 'ok' };
      default:
        throw Error('INVALID_INPUT');
    }
  }

  /** Called after StateView membership is published. Only enqueue native operations here. */
  refresh(now = Date.now()) {
    for (const listener of this.peers.values()) {
      if (!listener.transports.recv) continue;
      const a = this.world.player(listener.id);
      for (const speaker of this.peers.values()) {
        if (speaker === listener || !speaker.producer) continue;
        const b = this.world.player(speaker.id),
          key = listener.id + '/' + speaker.id;
        let link = this.links.get(key);
        const visible = !!a && !!b && this.world.visible(listener.id, speaker.entityId);
        const allowed =
          visible &&
          nextDelivery(
            link?.allowed ?? false,
            Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z),
            visible,
          );
        if (!link) {
          if (!allowed) continue;
          link = {
            key,
            listener,
            speaker,
            producer: speaker.producer,
            allowed,
            ready: false,
            queued: false,
            outsideSince: 0,
          };
          this.links.set(key, link);
          this.enqueue(link);
        } else if (link.allowed !== allowed) {
          link.allowed = allowed;
          link.outsideSince = allowed ? 0 : now;
          this.enqueue(link);
        } else if (!allowed && now - link.outsideSince >= 30_000) {
          this.links.delete(key);
          const stale = link;
          queueMicrotask(() => this.closeConsumer(stale));
        } else if (!visible && this.delivering(link)) this.deliveringNotVisible++;
      }
    }
  }
  private allowedInView(link: Link) {
    // Membership can change between the patch decision and a native SFU response.
    if (link.allowed && !this.world.visible(link.listener.id, link.speaker.entityId)) {
      link.allowed = false;
      link.outsideSince = Date.now();
    }
    return link.allowed;
  }
  private delivering(link: Link) {
    const c = link.consumer;
    return !!c && !c.closed && !c.paused && !c.producerPaused;
  }
  private state(link: Link) {
    this.world.send(link.listener.id, {
      type: 'consumerState',
      consumerId: link.consumer!.id,
      delivering: this.delivering(link),
    });
  }
  private enqueue(link: Link) {
    if (link.queued || link.failed) return;
    link.queued = true;
    void Promise.resolve()
      .then(async () => {
        while (this.links.get(link.key) === link) {
          const c = link.consumer;
          const allowed = this.allowedInView(link);
          if (!c) {
            if (!allowed) break;
            const consumer = await link.listener.transports.recv!.consume({
              producerId: link.producer.id,
              rtpCapabilities: link.listener.caps!,
              paused: true,
            });
            if (this.links.get(link.key) !== link || !this.allowedInView(link)) {
              consumer.close();
              break;
            }
            link.consumer = consumer;
            consumer.on('producerclose', () => this.remove(link));
            consumer.on('producerpause', () => this.state(link));
            consumer.on('producerresume', () => this.state(link));
            this.world.send(link.listener.id, {
              type: 'consumerNew',
              consumerId: consumer.id,
              producerId: link.producer.id,
              speakerEntityId: link.speaker.entityId,
              rtpParameters: consumer.rtpParameters,
            });
          } else {
            const deliver = link.ready && allowed;
            if (c.paused === !deliver) break;
            if (deliver) await c.resume();
            else await c.pause();
            if (this.links.get(link.key) !== link) break;
            this.switches++;
            if (
              this.delivering(link) &&
              !this.world.visible(link.listener.id, link.speaker.entityId)
            )
              this.deliveringNotVisible++;
            if (deliver === (this.allowedInView(link) && link.ready)) this.state(link);
          }
        }
      })
      .catch(() => {
        // Invalid capabilities or a failed transport cannot be repaired by retrying every patch.
        if (this.links.get(link.key) === link) {
          link.failed = true;
          this.closeConsumer(link);
          link.consumer = undefined;
        }
      })
      .finally(() => {
        link.queued = false;
        // A boundary or readiness change can land between the last check and this callback.
        const c = link.consumer;
        if (
          this.links.get(link.key) === link &&
          (c ? c.paused === (link.allowed && link.ready) : link.allowed)
        )
          this.enqueue(link);
      });
  }
  private closeConsumer(link: Link) {
    if (!link.consumer) return;
    link.consumer.close();
    if (this.peers.get(link.listener.id) === link.listener)
      this.world.send(link.listener.id, { type: 'consumerClosed', consumerId: link.consumer.id });
  }
  private remove(link: Link) {
    if (this.links.get(link.key) !== link) return;
    this.links.delete(link.key);
    this.closeConsumer(link);
  }
  private stopPublishing(peer: Peer) {
    peer.publicationEpoch++;
    this.world.active(peer.id, false);
    for (const link of this.links.values()) if (link.speaker === peer) this.remove(link);
    peer.producer?.close();
    peer.producer = undefined;
  }
  permissionsChanged(id: string) {
    const peer = this.peers.get(id),
      access = this.world.access(id);
    if (peer && !access.canPublish) this.stopPublishing(peer);
    this.world.send(id, { type: 'voiceState', ...access });
  }
  /** A preparation plan can originate inside the physics step. The plan immediately
   * excludes this peer from selection and authorization; native teardown runs afterwards. */
  prepareArea(id: string) {
    const peer = this.peers.get(id);
    if (peer)
      queueMicrotask(() => {
        if (this.peers.get(id) === peer) this.leave(id);
      });
  }
  leave(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    this.stopPublishing(peer);
    for (const link of this.links.values()) if (link.listener === peer) this.remove(link);
    for (const t of Object.values(peer.transports)) t.close();
  }
  forget(id: string) {
    this.leave(id);
    this.rate.delete(id);
  }
  close(unavailable = false) {
    for (const id of this.peers.keys()) {
      if (unavailable)
        this.world.send(id, {
          type: 'voiceState',
          available: false,
          canPublish: false,
          reason: 'VOICE_UNAVAILABLE',
        });
      this.leave(id);
    }
    this.rate.clear();
  }
  diagnostics() {
    const links = [...this.links.values()];
    return {
      available: this.media.available,
      participants: this.peers.size,
      producers: [...this.peers.values()].filter((p) => p.producer).length,
      consumers: links.filter((l) => l.consumer).length,
      delivering: links.filter((l) => this.delivering(l)).length,
      switches: this.switches,
      deliveringNotVisible: this.deliveringNotVisible,
    };
  }
}

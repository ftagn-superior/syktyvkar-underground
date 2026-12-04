import type { types as rtc } from 'mediasoup';
import { PATCH_RATE, type VoiceRange } from '@su/contracts';
import { Control, type Member, type Reach } from './control';
import type { Answers, Direction, Notice, Request } from './protocol';

export interface Peer extends Member {
  send(notice: Notice): void;
  transports: Partial<Record<Direction, rtc.WebRtcTransport>>;
  caps?: rtc.RtpCapabilities;
  producer?: rtc.Producer;
  publicationEpoch: number;
}
interface Link {
  listener: Peer;
  speaker: Peer;
  producer: rtc.Producer;
  consumer?: rtc.Consumer;
  ready: boolean;
  busy: boolean;
  inactiveSince?: number;
  changedAt: number;
  changedTick: number;
}

/** All media is created paused. Only reconcile() decides which receiver gets RTP. */
export class SpikeRoom {
  readonly peers = new Map<string, Peer>();
  readonly control: Control;
  private readonly links = new Map<string, Link>();
  private timer: NodeJS.Timeout;
  switches = 0;
  deliveringNotVisible = 0;
  maxMessageBytes = 0;

  constructor(
    readonly worker: rtc.Worker,
    readonly router: rtc.Router,
    readonly rtcServer: rtc.WebRtcServer,
    range: VoiceRange,
  ) {
    this.control = new Control(this.peers, range);
    this.timer = setInterval(() => this.tick(), 1000 / PATCH_RATE);
  }
  private broadcast(event: Notice) {
    for (const peer of this.peers.values()) peer.send(event);
  }
  private tick() {
    const media = [...this.peers.values()].filter((p) => p.role !== 'control');
    this.control.refresh(media);
    if (!media.length) return;
    this.broadcast({
      type: 'positions',
      tick: this.control.tick,
      peers: media.map((p) => ({ peerId: p.id, ...this.control.position(p.name) })),
    });
    for (const listener of media) {
      if (!listener.transports.recv || !listener.caps) continue;
      for (const speaker of media) {
        if (listener === speaker || !speaker.producer) continue;
        const key = listener.id + '/' + speaker.id;
        let link = this.links.get(key);
        if (!link) {
          if (!this.control.reach(listener.id, speaker.id)?.allowed) continue;
          link = {
            listener,
            speaker,
            producer: speaker.producer,
            ready: false,
            busy: false,
            changedAt: 0,
            changedTick: 0,
          };
          this.links.set(key, link);
        }
        this.reconcile(key, link);
      }
    }
  }
  private permitted(link: Link) {
    return this.control.reach(link.listener.id, link.speaker.id)?.allowed === true;
  }
  private notifyState(link: Link, c: rtc.Consumer) {
    link.listener.send({
      type: 'consumerState',
      consumerId: c.id,
      delivering: !c.closed && !c.paused && !c.producerPaused,
    });
  }
  private reconcile(key: string, link: Link) {
    if (link.busy) return;
    const allowed = this.permitted(link),
      now = Date.now();
    if (allowed) link.inactiveSince = undefined;
    else if (now - (link.inactiveSince ??= now) > 30_000) return this.removeLink(key, link);
    const consumer = link.consumer;
    if (consumer && (!link.ready || consumer.paused === !allowed)) {
      if (
        !consumer.paused &&
        !consumer.producerPaused &&
        !this.control.reach(link.listener.id, link.speaker.id)?.visible
      )
        this.deliveringNotVisible++;
      return;
    }
    link.busy = true;
    const update = async () => {
      if (!consumer) {
        const c = await link.listener.transports.recv!.consume({
          producerId: link.producer.id,
          rtpCapabilities: link.listener.caps!,
          paused: true,
        });
        if (this.links.get(key) !== link) {
          c.close();
          return;
        }
        link.consumer = c;
        c.on('producerclose', () => this.removeLink(key, link));
        c.on('producerpause', () => this.notifyState(link, c));
        c.on('producerresume', () => this.notifyState(link, c));
        link.listener.send({
          type: 'consumerNew',
          consumerId: c.id,
          producerId: link.producer.id,
          speakerPeerId: link.speaker.id,
          rtpParameters: c.rtpParameters,
        });
      } else {
        if (allowed) await consumer.resume();
        else await consumer.pause();
        if (this.links.get(key) !== link) return;
        link.changedAt = Date.now();
        link.changedTick = this.control.tick;
        this.switches++;
        if (!consumer.paused && !this.control.reach(link.listener.id, link.speaker.id)?.visible)
          this.deliveringNotVisible++;
        this.notifyState(link, consumer);
      }
    };
    void update().then(
      () => {
        link.busy = false;
        if (this.links.get(key) === link && link.ready) this.reconcile(key, link);
      },
      (err) => {
        if (this.links.get(key) === link) {
          console.error('Consumer update failed:', err.message);
          this.removeLink(key, link);
        }
      },
    );
  }
  private removeLink(key: string, link: Link) {
    if (this.links.get(key) !== link) return;
    this.links.delete(key);
    if (link.consumer) {
      link.consumer.close();
      link.listener.send({ type: 'consumerClosed', consumerId: link.consumer.id });
    }
  }
  private closeProducer(peer: Peer) {
    peer.publicationEpoch++;
    for (const [key, link] of this.links) if (link.speaker === peer) this.removeLink(key, link);
    peer.producer?.close();
    peer.producer = undefined;
    peer.send({ type: 'producerClosed' });
    this.broadcast({ type: 'talking', peerId: peer.id, on: false });
  }
  mute(id: string, on: boolean) {
    const peer = this.peers.get(id);
    if (!peer || peer.role !== 'speaker') throw Error('UNKNOWN_SPEAKER');
    if (on) {
      this.control.muted.add(peer.name);
      this.closeProducer(peer);
    } else this.control.muted.delete(peer.name);
  }
  drop(peer: Peer) {
    this.peers.delete(peer.id);
    this.closeProducer(peer);
    for (const [key, link] of this.links) if (link.listener === peer) this.removeLink(key, link);
    for (const t of Object.values(peer.transports)) t.close();
    this.control.drop(peer.id);
  }
  async request(
    peer: Peer,
    m: Exclude<Request, { type: 'hello' }>,
  ): Promise<Answers[keyof Answers]> {
    if (!this.peers.has(peer.id) || peer.role === 'control') throw Error('NO_MEDIA_SESSION');
    switch (m.type) {
      case 'createTransport': {
        if (
          !['send', 'recv'].includes(m.direction) ||
          (m.direction === 'send' && peer.role !== 'speaker') ||
          peer.transports[m.direction] ||
          (m.direction === 'recv' && !m.rtpCapabilities)
        )
          throw Error('INVALID_TRANSPORT');
        const t = await this.router.createWebRtcTransport({
          webRtcServer: this.rtcServer,
          enableUdp: true,
          enableTcp: true,
          preferUdp: true,
        });
        if (!this.peers.has(peer.id)) {
          t.close();
          throw Error('SESSION_CLOSED');
        }
        peer.transports[m.direction] = t;
        if (m.direction === 'recv') peer.caps = m.rtpCapabilities;
        return {
          type: 'transport',
          id: t.id,
          dtlsParameters: t.dtlsParameters,
          iceCandidates: t.iceCandidates,
          iceParameters: t.iceParameters,
        };
      }
      case 'connectTransport':
      case 'restartIce': {
        const t = Object.values(peer.transports).find((t) => t.id === m.transportId);
        if (!t) throw Error('UNKNOWN_TRANSPORT');
        if (m.type === 'restartIce')
          return { type: 'iceParameters', iceParameters: await t.restartIce() };
        await t.connect({ dtlsParameters: m.dtlsParameters });
        return { type: 'ok' };
      }
      case 'produce': {
        if (peer.role !== 'speaker' || this.control.muted.has(peer.name)) throw Error('MUTED');
        if (m.kind !== 'audio') throw Error('BAD_KIND');
        if (peer.producer) throw Error('ALREADY_PRODUCING');
        const t = peer.transports.send;
        if (!t || t.id !== m.transportId) throw Error('UNKNOWN_TRANSPORT');
        const epoch = peer.publicationEpoch;
        const p = await t.produce({ kind: 'audio', rtpParameters: m.rtpParameters, paused: true });
        if (peer.publicationEpoch !== epoch || !this.peers.has(peer.id)) {
          p.close();
          throw Error('MUTED');
        }
        peer.producer = p;
        return { type: 'produced', producerId: p.id };
      }
      case 'talking': {
        if (this.control.muted.has(peer.name)) throw Error('MUTED');
        const p = peer.producer;
        if (!p || typeof m.on !== 'boolean') throw Error('NO_PRODUCER');
        if (m.on) await p.resume();
        else await p.pause();
        if (peer.producer !== p) throw Error('NO_PRODUCER');
        this.broadcast({ type: 'talking', peerId: peer.id, on: m.on });
        return { type: 'ok' };
      }
      case 'consumerReady': {
        const entry = [...this.links].find(
          ([, l]) => l.listener === peer && l.consumer?.id === m.consumerId,
        );
        if (entry) {
          entry[1].ready = true;
          this.reconcile(...entry);
        }
        return { type: 'ok' };
      }
      default:
        throw Error('UNKNOWN_REQUEST');
    }
  }
  private async pairStats(listener: string, speaker: string, reach: Reach) {
    const link = this.links.get(listener + '/' + speaker),
      c = link?.consumer;
    // Capture policy and the worker's acknowledged state together. Reading RTP counters yields to the next tick.
    const snapshot = {
      listener,
      speaker,
      ...reach,
      consumerId: c?.id,
      paused: c?.paused,
      producerPaused: c?.producerPaused,
      delivering: !!c && !c.closed && !c.paused && !c.producerPaused,
      changedAt: link?.changedAt,
      changedTick: link?.changedTick,
    };
    const stats =
      c && !c.closed
        ? await c.getStats().catch((error) => {
            if (!c.closed) throw error;
            return [];
          })
        : [];
    const sent = stats.find((s) => s.type === 'outbound-rtp');
    return { ...snapshot, packets: sent?.packetCount ?? 0, bytes: sent?.byteCount ?? 0 };
  }
  async state() {
    const tick = this.control.tick;
    const peers = [...this.peers.values()].map(({ id, name, role, producer }) => ({
      id,
      name,
      role,
      producerId: producer?.id,
    }));
    const stats = [];
    for (const listener of this.peers.keys())
      for (const speaker of this.peers.keys()) {
        const reach = this.control.reach(listener, speaker);
        if (reach) stats.push(this.pairStats(listener, speaker, reach));
      }
    const pairs = await Promise.all(stats);
    const bytes = await Promise.all(
      [...this.peers.values()].flatMap((peer) =>
        Object.values(peer.transports).map(
          async (t) => (await t.getStats().catch(() => []))[0]?.bytesSent ?? 0,
        ),
      ),
    );
    return {
      at: Date.now(),
      bytesSent: bytes.reduce((a, b) => a + b, 0),
      tick,
      peers,
      pairs,
      worker: await this.worker.getResourceUsage(),
      switches: this.switches,
      deliveringNotVisible: this.deliveringNotVisible,
      maxMessageBytes: this.maxMessageBytes,
    };
  }
  close() {
    clearInterval(this.timer);
    this.control.stopScenario();
    for (const p of this.peers.values()) this.drop(p);
    this.worker.close();
  }
}
export type RoomState = Awaited<ReturnType<SpikeRoom['state']>>;

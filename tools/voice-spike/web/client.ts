import { Device, type types as rtc } from 'mediasoup-client';
import type { VoiceRange } from '@su/contracts';
import { SPIKE_RANGE } from '../src/range';
import type { Answers, Direction, Notice, Position, Requests, Role } from '../src/protocol';
import { Receiver } from './receiver';

const form = document.querySelector<HTMLFormElement>('#join')!;
const control = document.querySelector<HTMLElement>('#control')!;
const talkButton = document.querySelector<HTMLButtonElement>('#talk')!;
const status = document.querySelector<HTMLElement>('#status')!;
const token = sessionStorage.getItem('voiceToken') ?? '';
const params = new URLSearchParams(location.search);
for (const key of ['role', 'source', 'name']) {
  const field = form.elements.namedItem(key) as HTMLInputElement;
  field.value = params.get(key) ?? sessionStorage.getItem('voice-' + key) ?? field.value;
}
if (!token) {
  // A fresh tab may inherit the site cookie but has not entered its own key.
  const url = new URL(location.href);
  url.searchParams.set('login', '1');
  location.replace(url);
}
function info(message: string) {
  status.textContent = message;
}
class Session {
  id = '';
  ready = false;
  error = '';
  on = false;
  range: VoiceRange = SPIKE_RANGE;
  readonly receivers = new Map<string, Receiver>();
  readonly ended: string[] = [];
  readonly talkers = new Set<string>();
  network = { candidate: '', localType: '', rttMs: null as number | null };
  private positions = new Map<string, Position>();
  private readonly pendingConsumers = new Set<string>();
  private readonly pending = new Map<
    number,
    { ok: (data: never) => void; fail: (e: Error) => void }
  >();
  private seq = 0;
  private readonly ws = new WebSocket(new URL('./ws', location.href.replace(/^http/, 'ws')));
  private readonly device = new Device();
  private ice: RTCIceServer[] = [];
  private transports: Partial<Record<Direction, rtc.Transport>> = {};
  private publisher?: rtc.Producer;
  private tone?: OscillatorNode;
  private pubEpoch = 0;
  private sampling = false;
  private timer?: number;
  private disposed = false;
  constructor(
    readonly name: string,
    readonly role: Role,
    readonly source: string,
    private ctx: AudioContext,
  ) {}
  rpc<K extends keyof Requests>(type: K, data: Requests[K]): Promise<Answers[K]> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(Error('WS_CLOSED'));
    const reqId = ++this.seq;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        fail(Error('WS_TIMEOUT ' + type));
      }, 10_000);
      this.pending.set(reqId, {
        ok: (value) => {
          clearTimeout(timer);
          ok(value);
        },
        fail: (error) => {
          clearTimeout(timer);
          fail(error);
        },
      });
      this.ws.send(JSON.stringify({ type, reqId, ...data }));
    });
  }
  async start() {
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.reqId !== undefined) {
        const call = this.pending.get(m.reqId);
        this.pending.delete(m.reqId);
        if (m.type === 'error') call?.fail(Error(m.code));
        else call?.ok(m as never);
      } else
        void this.notice(m).catch((e) => {
          if (!this.disposed) info((this.error = e.message));
        });
    };
    this.ws.onclose = () => {
      this.dispose();
      if (session === this && !leaving) {
        info('Соединение прервано. Восстанавливаем…');
        setTimeout(() => {
          if (session === this) void join(true);
        }, 500);
      }
    };
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok();
      this.ws.onerror = () => fail(Error('WS_ERROR'));
    });
    const welcome = await this.rpc('hello', { token, name: this.name, role: this.role });
    this.id = welcome.peerId;
    this.range = welcome.range;
    this.ice = welcome.iceServers;
    if (this.role === 'control') {
      control.hidden = false;
      document.querySelector('#ticket')!.textContent = welcome.participantToken!;
    } else {
      await this.device.load({ routerRtpCapabilities: welcome.routerRtpCapabilities });
      await this.transport('recv');
      if (this.role === 'speaker') {
        await this.transport('send');
        try {
          await this.publish();
        } catch (e) {
          this.error = (e as Error).message;
        }
      }
      this.timer = window.setInterval(
        () =>
          void this.sample().catch((e) => {
            if (!this.disposed) info((this.error = e.message));
          }),
        100,
      );
    }
    this.ready = true;
    talkButton.hidden = this.role !== 'speaker';
    info(this.error || 'Подключено');
    form.hidden = true;
  }
  private async transport(direction: Direction) {
    const options = await this.rpc('createTransport', {
      direction,
      rtpCapabilities: direction === 'recv' ? this.device.recvRtpCapabilities : undefined,
    });
    const t =
      direction === 'recv'
        ? this.device.createRecvTransport({ ...options, iceServers: this.ice })
        : this.device.createSendTransport({ ...options, iceServers: this.ice });
    this.transports[direction] = t;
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
    let timer: number | undefined;
    const restart = async () => {
      if (t.closed) return;
      try {
        await this.restartIce(direction);
      } catch (e) {
        if (!t.closed) info((this.error = (e as Error).message));
      }
    };
    t.on('connectionstatechange', (state) => {
      clearTimeout(timer);
      if (state === 'disconnected') timer = window.setTimeout(restart, 2000);
      if (state === 'failed') void restart();
    });
    t.observer.on('close', () => clearTimeout(timer));
  }
  async restartIce(direction: Direction) {
    const t = this.transports[direction];
    if (!t || t.closed) throw Error('NO_TRANSPORT');
    await t.restartIce({
      iceParameters: (await this.rpc('restartIce', { transportId: t.id })).iceParameters,
    });
  }
  private async publish() {
    const epoch = this.pubEpoch;
    let track: MediaStreamTrack;
    if (this.source === 'tone') {
      const dest = this.ctx.createMediaStreamDestination();
      dest.channelCount = 1;
      const gain = this.ctx.createGain();
      gain.gain.value = 10 ** (-12 / 20);
      this.tone = this.ctx.createOscillator();
      this.tone.frequency.value = 440;
      this.tone.connect(gain).connect(dest);
      this.tone.start();
      track = dest.stream.getAudioTracks()[0];
    } else track = (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0];
    try {
      if (this.disposed || epoch !== this.pubEpoch) throw Error('PUBLICATION_CLOSED');
      const p = await this.transports.send!.produce({
        track,
        zeroRtpOnPause: true,
        codecOptions: { opusDtx: true, opusFec: true, opusStereo: false },
      });
      if (this.disposed || epoch !== this.pubEpoch) {
        p.close();
        throw Error('PUBLICATION_CLOSED');
      }
      p.pause();
      this.publisher = p;
    } catch (e) {
      track.stop();
      this.stopTone();
      throw e;
    }
  }
  private stopTone() {
    this.tone?.stop();
    this.tone?.disconnect();
    this.tone = undefined;
  }
  async talk(on: boolean) {
    try {
      await this.ctx.resume();
      if (!this.publisher) await this.publish();
      if (!on) this.publisher!.pause();
      await this.rpc('talking', { on });
      if (on) this.publisher!.resume();
      this.error = '';
      this.setTalking(on);
    } catch (e) {
      this.error = (e as Error).message;
      info(this.error);
      throw e;
    }
  }
  private setTalking(on: boolean) {
    this.on = on;
    talkButton.setAttribute('aria-pressed', String(on));
  }
  private async notice(m: Notice) {
    switch (m.type) {
      case 'positions':
        this.positions = new Map(m.peers.map((p) => [p.peerId, p]));
        for (const r of this.receivers.values())
          r.position(this.positions.get(this.id), this.positions.get(r.speaker), this.range);
        return;
      case 'talking':
        if (m.on) this.talkers.add(m.peerId);
        else this.talkers.delete(m.peerId);
        return;
      case 'producerClosed':
        this.pubEpoch++;
        this.publisher?.close();
        this.publisher = undefined;
        this.stopTone();
        this.setTalking(false);
        return;
      case 'consumerNew': {
        this.pendingConsumers.add(m.consumerId);
        const c = await this.transports.recv!.consume({
          id: m.consumerId,
          producerId: m.producerId,
          kind: 'audio',
          rtpParameters: m.rtpParameters,
        });
        if (!this.pendingConsumers.delete(c.id) || this.disposed) {
          c.close();
          return;
        }
        const r = new Receiver(c, m.speakerPeerId, this.ctx);
        this.receivers.set(c.id, r);
        r.position(this.positions.get(this.id), this.positions.get(r.speaker), this.range);
        await this.rpc('consumerReady', { consumerId: c.id });
        return;
      }
      case 'consumerState': {
        const r = this.receivers.get(m.consumerId);
        if (r) r.delivering = m.delivering;
        return;
      }
      case 'consumerClosed':
        this.pendingConsumers.delete(m.consumerId);
        this.receivers.get(m.consumerId)?.close();
        this.receivers.delete(m.consumerId);
        this.ended.push(m.consumerId);
        return;
    }
  }
  private async sample() {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const t = this.receivers.size ? this.transports.recv : this.transports.send;
      if (!t) return;
      const stats = await t.getStats(),
        inbound = new Map<number, RTCInboundRtpStreamStats>();
      stats.forEach((s) => {
        if (s.type === 'inbound-rtp') inbound.set(s.ssrc, s);
        if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') {
          const local = stats.get(s.localCandidateId),
            remote = stats.get(s.remoteCandidateId);
          this.network = {
            localType: local?.candidateType ?? '',
            candidate:
              local?.candidateType === 'relay'
                ? 'relay/' + (local.relayProtocol ?? local.protocol)
                : [remote?.candidateType, remote?.protocol ?? local?.protocol].join('/'),
            rttMs: s.currentRoundTripTime == null ? null : s.currentRoundTripTime * 1000,
          };
        }
      });
      const now = Date.now();
      for (const r of this.receivers.values())
        r.sample(inbound.get(r.consumer.rtpParameters.encodings![0].ssrc!), now);
      if (Math.floor(now / 100) % 5 === 0)
        document.querySelector('#stats')!.textContent = JSON.stringify(
          { network: this.network, talking: [...this.talkers], tracks: this.tracks() },
          null,
          2,
        );
    } finally {
      this.sampling = false;
    }
  }
  tracks() {
    return [...this.receivers.values()].map((r) => ({
      id: r.consumer.id,
      speaker: r.speaker,
      sample: r.history.at(-1),
    }));
  }
  history() {
    return [...this.receivers.values()].map((r) => ({ speaker: r.speaker, samples: r.history }));
  }
  async receivedPackets() {
    const report = await this.transports.recv!.getStats();
    let packets = 0;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp') packets += s.packetsReceived;
    });
    return packets;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    clearInterval(this.timer);
    for (const call of this.pending.values()) call.fail(Error('WS_CLOSED'));
    this.pending.clear();
    for (const r of this.receivers.values()) r.close();
    this.receivers.clear();
    this.pendingConsumers.clear();
    for (const t of Object.values(this.transports)) t.close();
    this.stopTone();
    this.setTalking(false);
    this.ws.close();
  }
}
let session: Session | undefined,
  leaving = false;
let audio: AudioContext | undefined;
async function join(reconnecting = false) {
  const data = new FormData(form);
  const name = String(data.get('name')),
    role = String(data.get('role')) as Role,
    source = String(data.get('source'));
  for (const [k, v] of Object.entries({ name, role, source }))
    sessionStorage.setItem('voice-' + k, v);
  audio ??= new AudioContext();
  void audio.resume(); // Initiate during the user's click. A rejoin may still require a gesture for playback.
  const next = new Session(name, role, source, audio);
  session = next;
  window.__voice = next;
  try {
    await next.start();
    sessionStorage.setItem('voiceJoined', '1');
  } catch (e) {
    if (session === next) {
      session = undefined;
      next.dispose();
      info((e as Error).message);
      form.hidden = false;
      if (reconnecting && /WS_|NAME_IN_USE/.test((e as Error).message)) {
        setTimeout(() => {
          if (!session && !leaving) void join(true);
        }, 1000);
      }
    }
  }
}
form.onsubmit = (e) => {
  e.preventDefault();
  void join();
};
talkButton.onclick = async () => {
  if (!session) return;
  talkButton.disabled = true;
  try {
    await session.talk(!session.on);
  } catch {
    /* Status displays the rejection. */
  } finally {
    talkButton.disabled = false;
  }
};
document.querySelector<HTMLButtonElement>('#scenario')!.onclick = async () => {
  const r = await fetch('./control/scenario', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'distance' }),
  });
  info(r.ok ? 'Сценарий запущен' : (await r.json()).error);
};
window.addEventListener('pagehide', () => {
  leaving = true;
  session?.dispose();
});
window.addEventListener('pointerdown', () => void audio?.resume());
if (token && sessionStorage.getItem('voiceJoined')) void join();
declare global {
  interface Window {
    __voice: Session;
  }
}

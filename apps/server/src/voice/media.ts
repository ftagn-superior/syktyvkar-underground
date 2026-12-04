import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { types as rtc } from 'mediasoup';
import type { VoiceConfig } from './config.js';

export interface MediaPort {
  readonly available: boolean;
  readonly capabilities?: rtc.RtpCapabilities;
  createTransport(): Promise<rtc.WebRtcTransport>;
  iceServers(sessionId: string): RTCIceServer[];
}
export class VoiceMedia implements MediaPort {
  private worker?: rtc.Worker;
  private router?: rtc.Router;
  private server?: rtc.WebRtcServer;
  onUnavailable?: () => void;
  constructor(readonly config: VoiceConfig) {}
  get available() {
    return !!this.router && !this.router.closed && !!this.server && !this.server.closed;
  }
  get capabilities() {
    const caps = this.router?.rtpCapabilities;
    return (
      caps && {
        ...caps,
        headerExtensions: caps.headerExtensions?.filter((h) => h.kind === 'audio'),
      }
    );
  }
  get workerPid() {
    return this.worker?.pid;
  }
  async resourceUsage() {
    return this.available
      ? await this.worker?.getResourceUsage().catch(() => undefined)
      : undefined;
  }
  async start() {
    if (!this.config.enabled) return;
    try {
      // The bundled entry is under dist/server. Resolve the native package from its workspace owner.
      const { createWorker } = createRequire(resolve('apps/server/package.json'))(
        'mediasoup',
      ) as typeof import('mediasoup');
      const worker = (this.worker = await createWorker({ logLevel: 'warn' }));
      worker.on('died', (error) => {
        console.error('Voice worker died', error);
        this.close();
        this.onUnavailable?.();
      });
      this.router = await worker.createRouter({
        mediaCodecs: [
          {
            kind: 'audio',
            mimeType: 'audio/opus',
            clockRate: 48000,
            channels: 2,
            parameters: { useinbandfec: 1, usedtx: 1 },
          },
        ],
      });
      const { ip, port, announcedAddress } = this.config;
      this.server = await worker.createWebRtcServer({
        listenInfos: [
          { protocol: 'udp', ip, port, announcedAddress },
          { protocol: 'tcp', ip, port, announcedAddress },
        ],
      });
      console.info(`Voice ready: udp/tcp ${port}, announced ${announcedAddress ?? ip}`);
    } catch (error) {
      this.close();
      console.error('Voice unavailable; game remains online', error);
    }
  }
  async createTransport() {
    if (!this.available) throw Error('VOICE_UNAVAILABLE');
    return this.router!.createWebRtcTransport({
      webRtcServer: this.server!,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
    });
  }
  iceServers(id: string) {
    const { turnUrls, turnSecret } = this.config;
    if (!turnSecret) return [];
    const username = Math.floor(Date.now() / 1000 + 3600) + ':' + id;
    return [
      {
        urls: turnUrls,
        username,
        credential: createHmac('sha1', turnSecret).update(username).digest('base64'),
      },
    ];
  }
  close() {
    this.worker?.close();
    this.worker = undefined;
    this.router = undefined;
    this.server = undefined;
  }
}

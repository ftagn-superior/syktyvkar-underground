import type { types as rtc } from 'mediasoup';
import type { Vec3, VoiceRange } from '@su/contracts';

export const SIGNAL_LIMIT = 4096;
export type Role = 'speaker' | 'listener' | 'control';
export type Direction = 'send' | 'recv';
export type Position = Vec3 & { peerId: string };
export type Move = Vec3 & ({ peerId: string } | { role: Role });
export interface Requests {
  hello: { token: string; name: string; role: Role };
  createTransport: { direction: Direction; rtpCapabilities?: rtc.RtpCapabilities };
  connectTransport: { transportId: string; dtlsParameters: rtc.DtlsParameters };
  produce: { transportId: string; kind: 'audio'; rtpParameters: rtc.RtpParameters };
  talking: { on: boolean };
  consumerReady: { consumerId: string };
  restartIce: { transportId: string };
}
export type Request = {
  [K in keyof Requests]: { type: K; reqId: number } & Requests[K];
}[keyof Requests];
export interface Answers {
  hello: {
    type: 'welcome';
    peerId: string;
    routerRtpCapabilities: rtc.RtpCapabilities;
    iceServers: RTCIceServer[];
    range: VoiceRange;
    participantToken?: string;
  };
  createTransport: {
    type: 'transport';
    id: string;
    iceParameters: rtc.IceParameters;
    iceCandidates: rtc.IceCandidate[];
    dtlsParameters: rtc.DtlsParameters;
  };
  connectTransport: { type: 'ok' };
  produce: { type: 'produced'; producerId: string };
  talking: { type: 'ok' };
  consumerReady: { type: 'ok' };
  restartIce: { type: 'iceParameters'; iceParameters: rtc.IceParameters };
}
export type Notice =
  | { type: 'positions'; tick: number; peers: Position[] }
  | {
      type: 'consumerNew';
      consumerId: string;
      producerId: string;
      speakerPeerId: string;
      rtpParameters: rtc.RtpParameters;
    }
  | { type: 'consumerState'; consumerId: string; delivering: boolean }
  | { type: 'consumerClosed'; consumerId: string }
  | { type: 'talking'; peerId: string; on: boolean }
  | { type: 'producerClosed' };

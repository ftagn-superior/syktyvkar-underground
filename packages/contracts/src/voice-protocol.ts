/** On the world room's existing 'voice' channel. WebRTC descriptions are opaque here;
 * each endpoint uses its installed WebRTC library to validate and interpret them. */
export type VoiceReason =
  'AUTH_REQUIRED' | 'AUTH_EXPIRED' | 'VOICE_MUTED' | 'WORLD_NOT_READY' | 'VOICE_UNAVAILABLE';
export interface VoiceAccess {
  available: boolean;
  canPublish: boolean;
  reason?: VoiceReason;
}
export interface VoiceRequests {
  voiceJoin: {};
  voiceLeave: {};
  createTransport: { direction: 'send' | 'recv'; rtpCapabilities?: unknown };
  connectTransport: { transportId: string; dtlsParameters: unknown };
  restartIce: { transportId: string };
  produce: { transportId: string; kind: 'audio'; rtpParameters: unknown };
  talking: { on: boolean };
  consumerReady: { consumerId: string };
}
export type VoiceRequest = {
  [K in keyof VoiceRequests]: { type: K; reqId: number } & VoiceRequests[K];
}[keyof VoiceRequests];
export interface VoiceAnswers {
  voiceJoin: VoiceAccess & {
    type: 'voiceWelcome';
    routerRtpCapabilities?: unknown;
    iceServers: RTCIceServer[];
  };
  voiceLeave: { type: 'ok' };
  createTransport: {
    type: 'transport';
    id: string;
    iceParameters: unknown;
    iceCandidates: unknown;
    dtlsParameters: unknown;
  };
  connectTransport: { type: 'ok' };
  restartIce: { type: 'iceParameters'; iceParameters: unknown };
  produce: { type: 'produced'; producerId: string };
  talking: { type: 'ok' };
  consumerReady: { type: 'ok' };
}
export type VoiceAnswer = VoiceAnswers[keyof VoiceAnswers];
export type VoiceEvent =
  | ({ type: 'voiceState' } & VoiceAccess)
  | {
      type: 'consumerNew';
      consumerId: string;
      producerId: string;
      speakerEntityId: string;
      rtpParameters: unknown;
    }
  | { type: 'consumerState'; consumerId: string; delivering: boolean }
  | { type: 'consumerClosed'; consumerId: string };
export type VoiceMessage =
  VoiceEvent | ((VoiceAnswer | { type: 'error'; code: string }) & { reqId: number });

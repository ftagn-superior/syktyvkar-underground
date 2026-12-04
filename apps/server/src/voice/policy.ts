import type { VoiceReason } from '@su/contracts';
import type { PlayerSession } from '../room/session.js';

export function publishDenial(
  session: PlayerSession | undefined,
  inWorld: boolean,
  revoked: boolean,
  now = Date.now(),
): VoiceReason | undefined {
  if (!session?.connected || session.plan || !inWorld) return 'WORLD_NOT_READY';
  if (!session.auth) return 'AUTH_REQUIRED';
  if (revoked || session.auth.expiresAt <= now) return 'AUTH_EXPIRED';
  if (session.auth.voiceMuted) return 'VOICE_MUTED';
}

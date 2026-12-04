import { isIP } from 'node:net';

export function readVoiceConfig(env: NodeJS.ProcessEnv = process.env) {
  const enabled = env.SU_VOICE_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw Error('SU_VOICE_ENABLED must be true or false');
  const ip = env.VOICE_RTC_LISTEN_IP ?? '127.0.0.1';
  const port = Number(env.VOICE_RTC_PORT ?? 40000);
  const announcedAddress = env.VOICE_ANNOUNCED_ADDRESS || undefined;
  if (!isIP(ip)) throw Error('VOICE_RTC_LISTEN_IP must be an IP address');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid VOICE_RTC_PORT');
  if (['0.0.0.0', '::'].includes(ip) && !announcedAddress)
    throw Error('Wildcard voice bind requires VOICE_ANNOUNCED_ADDRESS');
  if (announcedAddress && (!isIP(announcedAddress) || ['0.0.0.0', '::'].includes(announcedAddress)))
    throw Error('VOICE_ANNOUNCED_ADDRESS must be a concrete IP address');
  const turnUrls =
    env.TURN_URLS?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  const turnSecret = env.TURN_SECRET || undefined;
  if (!!turnUrls.length !== !!turnSecret || turnUrls.some((s) => !/^turns?:\S+$/.test(s)))
    throw Error('Configure TURN_URLS and TURN_SECRET together with valid TURN URLs');
  return { enabled: enabled === 'true', ip, port, announcedAddress, turnUrls, turnSecret };
}
export type VoiceConfig = ReturnType<typeof readVoiceConfig>;

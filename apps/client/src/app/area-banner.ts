import type { WaitReason } from '../diagnostics/session-history';
import type { ConnectionState } from '../network/session';

type AreaBannerInput = {
  state: ConnectionState;
  waitReason?: WaitReason;
  waitMs: number;
  problem?: string;
  reloadRequired: boolean;
  graphicsLost: boolean;
  continuationHint?: string;
};

export type AreaBanner = {
  kind: 'loading' | 'layout' | 'network' | 'error' | 'preparing';
  text: string;
  retry?: string;
};

export function areaBanner({
  state,
  waitReason,
  waitMs,
  problem,
  reloadRequired,
  graphicsLost,
  continuationHint,
}: AreaBannerInput): AreaBanner | undefined {
  if (graphicsLost) return;
  if (problem) {
    return reloadRequired
      ? {
          kind: 'error',
          text: 'Ресурсы мира изменились. Обновите страницу.',
          retry: 'Обновить страницу',
        }
      : {
          kind: 'error',
          text: 'Не удалось загрузить окружение. Повторите попытку.',
          retry: 'Повторить загрузку',
        };
  }
  if (state === 'preparing') {
    return {
      kind: 'preparing',
      text: continuationHint
        ? `Загружаем окружение… После подготовки: ${continuationHint}`
        : 'Загружаем окружение…',
    };
  }
  if (state === 'reconnecting') return;
  if (waitReason === 'layout' && waitMs >= 400)
    return { kind: 'layout', text: 'Обновляем окружение…' };
  if ((waitReason === 'streaming' || waitReason === 'area-plan') && waitMs >= 400)
    return { kind: 'loading', text: 'Загружаем окружение…' };
  if ((waitReason === 'network' || waitReason === 'player') && waitMs >= 1000)
    return { kind: 'network', text: 'Восстанавливаем связь…' };
}

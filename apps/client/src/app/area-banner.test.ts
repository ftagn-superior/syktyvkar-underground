import { describe, expect, it } from 'vitest';
import { areaBanner } from './area-banner';

const waiting = {
  state: 'waiting',
  waitMs: 0,
  reloadRequired: false,
  graphicsLost: false,
} as const;

describe('areaBanner', () => {
  it('hides during graphics loss even when a plan and a problem are present', () => {
    expect(
      areaBanner({ ...waiting, state: 'preparing', problem: 'error', graphicsLost: true }),
    ).toBeUndefined();
  });

  it('shows retry or reload immediately and gives the problem priority over preparation', () => {
    const preparing = { ...waiting, state: 'preparing', problem: 'resource failed' } as const;
    expect(areaBanner(preparing)).toEqual({
      kind: 'error',
      text: 'Не удалось загрузить окружение. Повторите попытку.',
      retry: 'Повторить загрузку',
    });
    expect(areaBanner({ ...preparing, reloadRequired: true })).toEqual({
      kind: 'error',
      text: 'Ресурсы мира изменились. Обновите страницу.',
      retry: 'Обновить страницу',
    });
  });

  it('shows preparation and the continuation hint immediately', () => {
    expect(
      areaBanner({
        ...waiting,
        state: 'preparing',
        waitReason: 'layout',
        continuationHint: 'Нажмите W.',
      }),
    ).toEqual({
      kind: 'preparing',
      text: 'Загружаем окружение… После подготовки: Нажмите W.',
    });
  });

  it.each([
    ['layout', 'layout', 'Обновляем окружение…'],
    ['area-plan', 'loading', 'Загружаем окружение…'],
    ['streaming', 'loading', 'Загружаем окружение…'],
  ] as const)('shows %s at the 400 ms threshold', (waitReason, kind, text) => {
    expect(areaBanner({ ...waiting, waitReason, waitMs: 399 })).toBeUndefined();
    expect(areaBanner({ ...waiting, waitReason, waitMs: 400 })).toEqual({ kind, text });
  });

  it.each(['network', 'player'] as const)('shows %s at the 1000 ms threshold', (waitReason) => {
    expect(areaBanner({ ...waiting, waitReason, waitMs: 999 })).toBeUndefined();
    expect(areaBanner({ ...waiting, waitReason, waitMs: 1000 })).toEqual({
      kind: 'network',
      text: 'Восстанавливаем связь…',
    });
  });

  it('hides for a missing reason or an active reconnect', () => {
    expect(areaBanner({ ...waiting, waitMs: 2000 })).toBeUndefined();
    expect(areaBanner({ ...waiting, waitMs: 2000, waitReason: 'connection' })).toBeUndefined();
    expect(
      areaBanner({ ...waiting, state: 'reconnecting', waitMs: 2000, waitReason: 'network' }),
    ).toBeUndefined();
  });
});

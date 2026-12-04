import { it, expect, vi } from 'vitest';
import { VoiceInput } from './voice-input';
const drain = () => new Promise<void>((ok) => setImmediate(ok));
function fixture() {
  const actions = {
    prepare: vi.fn(async () => {}),
    talk: vi.fn(async (_on: boolean) => {}),
    release: vi.fn(),
    notice: vi.fn(),
    changed: vi.fn(),
  };
  const input = new VoiceInput('hold', actions);
  input.setAccess({ available: true, canPublish: true });
  return { input, actions };
}
it('hold cancels a late grant on keyup or chat focus', async () => {
  for (const event of ['keyup', 'focus']) {
    const { input, actions } = fixture();
    let finish!: () => void;
    actions.prepare.mockImplementation(
      () =>
        new Promise((ok) => {
          finish = ok;
        }),
    );
    input.key(true);
    expect(input.state).toBe('requesting');
    if (event === 'keyup') input.key(false);
    else input.focusText();
    finish();
    await drain();
    expect(input.state).toBe('off');
    expect(actions.talk).not.toHaveBeenCalledWith(true);
  }
});
it('toggle survives chat and keyup, stops on blur, hidden, changing mode or revoked rights', async () => {
  const { input, actions } = fixture();
  input.setMode('toggle');
  input.key(true);
  await drain();
  input.focusText();
  input.key(false);
  expect(input.state).toBe('on');
  input.key(true);
  expect(input.state).toBe('off');
  for (const stop of [
    () => input.stop(),
    () => input.stop(true),
    () => input.setMode('toggle'),
    () => input.setAccess({ available: true, canPublish: false, reason: 'VOICE_MUTED' }),
  ]) {
    input.key(true);
    await drain();
    expect(input.state).toBe('on');
    stop();
    expect(input.state).toBe('off');
  }
  expect(actions.release).toHaveBeenCalled();
});
it('never captures for guests, never mode or an unavailable service; throttles hints', () => {
  for (const reason of ['AUTH_REQUIRED', 'VOICE_UNAVAILABLE', 'never'] as const) {
    const { input, actions } = fixture();
    if (reason === 'never') input.setMode('never');
    else input.setAccess({ available: reason === 'AUTH_REQUIRED', canPublish: false, reason });
    input.key(true);
    input.key(true);
    expect(actions.prepare).not.toHaveBeenCalled();
    expect(actions.notice).toHaveBeenCalledTimes(1);
  }
});
it('reports one denied permission per explicit attempt and allows retry', async () => {
  const { input, actions } = fixture();
  actions.prepare.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  input.key(true);
  await drain();
  expect(input.permission).toBe('denied');
  expect(actions.notice).toHaveBeenCalledTimes(1);
  input.key(true);
  await drain();
  expect(input.state).toBe('on');
});

import type { VoiceAccess } from '@su/contracts';
export type VoiceMode = 'hold' | 'toggle' | 'never';
export const voiceModes: VoiceMode[] = ['hold', 'toggle', 'never'];
export const unavailable: VoiceAccess = {
  available: false,
  canPublish: false,
  reason: 'VOICE_UNAVAILABLE',
};
const muted = 'Передача отключена администратором';
export class VoiceInput {
  state: 'off' | 'requesting' | 'on' = 'off';
  permission: 'unknown' | 'granted' | 'denied' = 'unknown';
  access: VoiceAccess = unavailable;
  private epoch = 0;
  private lastHint = -Infinity;
  constructor(
    public mode: VoiceMode,
    private actions: {
      prepare(): Promise<void>;
      talk(on: boolean): Promise<void>;
      release(): void;
      notice(message: string): void;
      changed(): void;
    },
  ) {}
  key(down: boolean) {
    if (!down) {
      if (this.mode === 'hold') this.stop();
      return;
    }
    if (!this.access.canPublish || this.mode === 'never') {
      if (Date.now() - this.lastHint >= 10_000) {
        this.lastHint = Date.now();
        this.actions.notice(
          !this.access.available
            ? 'Голосовой чат временно недоступен'
            : this.access.reason === 'VOICE_MUTED'
              ? muted
              : this.access.reason === 'AUTH_REQUIRED'
                ? 'Говорить могут только вошедшие через Telegram. Вы слышите игроков рядом'
                : this.mode === 'never'
                  ? 'Передача выключена в настройках (H)'
                  : 'Передача голоса сейчас недоступна',
        );
      }
      return;
    }
    if (this.state !== 'off') {
      if (this.mode === 'toggle') this.stop();
      return;
    }
    const epoch = ++this.epoch;
    this.state = 'requesting';
    this.actions.changed();
    void this.actions
      .prepare()
      .then(async () => {
        if (this.epoch !== epoch) return;
        this.permission = 'granted';
        await this.actions.talk(true);
        if (this.epoch === epoch) this.state = 'on';
      })
      .catch((error: Error) => {
        if (this.epoch !== epoch) return;
        this.state = 'off';
        if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
          this.permission = 'denied';
          this.actions.notice('Нет доступа к микрофону — разрешите его в настройках браузера');
        } else
          this.actions.notice('Не удалось включить микрофон. Проверьте устройство и соединение.');
      })
      .finally(() => this.actions.changed());
  }
  stop(release = false) {
    ++this.epoch;
    if (this.state !== 'off') {
      this.state = 'off';
      void this.actions.talk(false).catch(() => {});
    }
    if (release) this.actions.release();
    this.actions.changed();
  }
  focusText() {
    if (this.mode === 'hold') this.stop();
  }
  setMode(mode: VoiceMode) {
    this.mode = mode;
    this.stop(mode === 'never');
  }
  setAccess(access: VoiceAccess) {
    const restored = this.access.reason === 'VOICE_MUTED' && access.canPublish;
    this.access = {
      available: access.available,
      canPublish: access.canPublish,
      reason: access.reason,
    };
    if (!access.canPublish) this.stop(true);
    else this.actions.changed();
    if (restored) this.actions.notice('Передача голоса снова разрешена');
  }
  get status() {
    if (this.access.reason === 'VOICE_MUTED') return muted;
    if (this.state === 'on')
      return this.mode === 'toggle' ? 'Микрофон включён — C чтобы выключить' : '● Говорите (C)';
    if (this.state === 'requesting') return 'Подключение микрофона…';
    return this.permission === 'denied' && this.access.canPublish ? 'Нет доступа к микрофону' : '';
  }
}

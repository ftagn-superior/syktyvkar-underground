import type { VoiceMessage, VoiceRequest } from '@su/contracts';
import type { GameAudio } from '../audio/game-audio';
import type { DisplayEntity } from '../presentation/display-state';
import { VoiceClient } from './voice-client';
import { VoiceInput, voiceModes, unavailable, type VoiceMode } from './voice-input';

/** Lives as long as the settings UI. Each prepared world gets fresh media resources. */
export class GameVoice {
  readonly input: VoiceInput;
  private client?: VoiceClient;
  private debug = new URLSearchParams(location.search).get('voiceDebug') === '1';
  private timer?: number;
  private events = new AbortController();
  constructor(
    private audio: GameAudio,
    private notice: (text: string) => void,
  ) {
    let mode: VoiceMode = 'hold';
    try {
      const saved = localStorage.getItem('su.voice.v1') as VoiceMode;
      if (voiceModes.includes(saved)) mode = saved;
    } catch {}
    const status = document.getElementById('voice-status')!;
    this.input = new VoiceInput(mode, {
      prepare: () => this.client?.prepare() ?? Promise.reject(Error('WORLD_NOT_READY')),
      talk: (on) => this.client?.talk(on) ?? Promise.resolve(),
      release: () => this.client?.release(),
      notice,
      changed: () => {
        const text = this.input.status;
        status.hidden = !text;
        status.textContent = text;
      },
    });
    const buttons = document.querySelectorAll<HTMLButtonElement>('[data-voice-mode]');
    const render = () => {
      for (const b of buttons)
        b.setAttribute('aria-pressed', String(b.dataset.voiceMode === this.input.mode));
    };
    for (const b of buttons)
      b.addEventListener(
        'click',
        () => {
          const next = b.dataset.voiceMode as VoiceMode;
          this.input.setMode(next);
          try {
            localStorage.setItem('su.voice.v1', next);
          } catch {}
          render();
        },
        { signal: this.events.signal },
      );
    render();
    if (this.debug) {
      const panel = document.getElementById('voice-debug')!;
      this.timer = window.setInterval(async () => {
        const snapshot = await this.stats().catch(() => undefined);
        panel.hidden = !snapshot?.ready;
        panel.textContent =
          snapshot?.tracks
            .map((t) => {
              const db = t.gain > 0 ? (20 * Math.log10(t.gain)).toFixed(0) : '−∞';
              return `${t.speaker} · ${t.distance?.toFixed(0) ?? '—'} м · ${db} dB · RTT ${t.rttMs?.toFixed(0) ?? '—'} мс · jitter ${t.jitterMs.toFixed(1)} мс · потери ${t.lost}/${t.packets} · ${t.candidate ?? '—'} · ${t.mode} · ${t.azimuthDeg?.toFixed(0) ?? '—'}° · L/R ${t.leftDb?.toFixed(1) ?? '—'}/${t.rightDb?.toFixed(1) ?? '—'} dBFS`;
            })
            .join('\n') ?? '';
      }, 1000);
    }
  }
  join(signal: (request: VoiceRequest) => void) {
    this.drop();
    const client = (this.client = new VoiceClient(
      signal,
      this.audio,
      (value) => this.input.setAccess(value),
      this.notice,
      this.debug,
      () => this.input.stop(true),
    ));
    void client.start().catch(() => {
      if (this.client === client) this.leave();
    });
  }
  receive(message: VoiceMessage) {
    this.client?.receive(message);
  }
  leave() {
    void this.client?.rpc('voiceLeave', {}).catch(() => {});
    this.drop();
  }
  drop() {
    this.client?.close();
    this.client = undefined;
    this.input.setAccess(unavailable);
  }
  update(entities: DisplayEntity[]) {
    if (!this.client?.playback.size) return;
    const frame = this.audio.settings.spatialVoice ? this.audio.voiceSpatial() : undefined;
    for (const r of this.client.playback.values())
      r.position(
        this.audio.voiceListener,
        entities.find((p) => p.entityId === r.speaker)?.position,
        frame,
      );
  }
  async stats() {
    const data = await this.client?.stats();
    return {
      state: this.input.state,
      mode: this.input.mode,
      access: this.input.access,
      ready: false,
      tracks: [],
      ...data,
    };
  }
  dispose() {
    clearInterval(this.timer);
    this.events.abort();
    this.drop();
  }
}

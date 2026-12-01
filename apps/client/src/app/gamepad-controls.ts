import { NEUTRAL_INPUT } from '@su/contracts';
import { GamepadInput, type GamepadButtons } from '../input/gamepad';
import { isTextInput } from '../input/keyboard';
import type { GameInputMode, InputMode } from '../input/mode';
import type { GameSession } from '../network/session';
import { gamepadCameraDelta } from '../rendering/camera-controller';
import { GamepadNavigation } from '../ui/gamepad-navigation';
import type { HelpMenu } from '../ui/help';
import type { ElementLookup } from './dom';

interface GamepadControlsHost {
  element: ElementLookup;
  inputMode: GameInputMode;
  help: HelpMenu;
  session: GameSession;
  pageActive(): boolean;
  graphicsLost(): boolean;
  rotateCamera(angle: number): void;
  playerReady(): boolean;
  resetGameInput(): void;
  showNotice(message: string): void;
}

/** Routes the selected controller to gameplay or the current panel, including resume after interruption. */
export function createGamepadControls({
  element,
  inputMode,
  help,
  session,
  pageActive,
  graphicsLost,
  rotateCamera,
  playerReady,
  resetGameInput,
  showNotice,
}: GamepadControlsHost) {
  const welcome = element('welcome');
  const graphicsReload = element('graphics-reload');
  const gamepadNavigation = new GamepadNavigation();
  let gamepadContext = '';
  let gamepadResumeRequired = false;
  let gamepadHasWalked = false;
  let previousGamepadBase = false;
  const gamepadStatus = document.createElement('p');
  gamepadStatus.id = 'gamepad-status';
  gamepadStatus.className = 'gamepad-status ui-panel';
  gamepadStatus.setAttribute('role', 'status');
  gamepadStatus.hidden = true;
  element('hud-top').append(gamepadStatus);
  function canGamepadWalk(): boolean {
    return (
      inputMode.value === 'gamepad' &&
      playerReady() &&
      gamepad.ready &&
      !gamepadResumeRequired &&
      !help.isOpen &&
      !session.criticalAreaProblem &&
      !isTextInput(document.activeElement)
    );
  }
  function interruptGamepad(confirm: boolean): void {
    if (inputMode.value !== 'gamepad') return;
    if (confirm && gamepadHasWalked) gamepadResumeRequired = true;
    resetGameInput();
  }
  function syncGamepadReadiness(): void {
    if (inputMode.value !== 'gamepad') return;
    const ready = playerReady();
    if (previousGamepadBase && !ready) interruptGamepad(true);
    previousGamepadBase = ready;
    if (canGamepadWalk()) gamepadHasWalked = true;
  }
  function gamepadBlockReason(): string {
    const state = gamepad.snapshot();
    if (!state.apiAvailable) return 'Gamepad API недоступен. Используйте управление браузером.';
    if (state.issue === 'api-error')
      return 'Браузер запретил доступ к геймпаду. Проверьте Game Controls.';
    if (state.issue === 'unsupported') return 'Нужен геймпад со стандартной раскладкой Xbox.';
    if (state.issue === 'invalid-data')
      return 'Геймпад передаёт некорректные данные. Подключите его заново.';
    if (state.activeIndex === null) return 'Геймпад отключён. Нажмите A, чтобы выбрать контроллер.';
    if (!pageActive()) return 'Вернитесь в игру, чтобы продолжить.';
    if (graphicsLost()) return 'Графика недоступна. A — перезагрузить страницу.';
    if (help.isOpen) return '';
    if (session.criticalAreaProblem)
      return 'Не удалось загрузить окружение. A — повторить · Y — меню.';
    if ((session.room || gamepadContext === 'waiting') && !playerReady())
      return 'Ожидаем готовности мира. Y — меню.';
    if (!state.ready) return 'Отпустите стики и кнопки.';
    if (gamepadResumeRequired) return 'Нажмите A, чтобы продолжить. Y — меню.';
    return '';
  }
  function syncGamepadContext(): boolean {
    const lobbyStatus = element('gamepad-lobby-status');
    if (inputMode.value !== 'gamepad') {
      gamepadStatus.hidden = true;
      const state = gamepad.snapshot();
      const message = state.supportedCount
        ? 'Нажмите A, чтобы включить управление с геймпада.'
        : state.issue === 'unsupported'
          ? 'Нужен геймпад со стандартной раскладкой Xbox.'
          : state.issue === 'api-error' || state.issue === 'unavailable'
            ? 'Gamepad API недоступен. Проверьте Game Controls или используйте управление браузером.'
            : '';
      if (lobbyStatus.textContent !== message) lobbyStatus.textContent = message;
      return false;
    }
    syncGamepadReadiness();
    if (graphicsLost() && help.isOpen) help.close(false);
    help.syncGamepad({ resumeEnabled: playerReady() });
    const context = graphicsLost()
      ? 'graphics'
      : help.isOpen
        ? help.gamepadContext
        : session.criticalAreaProblem && session.room
          ? 'area-error'
          : !welcome.hidden
            ? 'lobby'
            : playerReady()
              ? 'walk'
              : 'waiting';
    const changed = gamepadContext !== context;
    gamepadContext = context;
    if (changed) resetGameInput();
    if (context === 'graphics')
      gamepadNavigation.setContext(context, [{ id: 'graphics-reload', element: graphicsReload }]);
    else if (context === 'menu' || context === 'confirm-exit')
      gamepadNavigation.setContext(context, help.gamepadItems(), help.gamepadPreferredId);
    else if (context === 'area-error') {
      element('area-status').hidden = false;
      element('area-retry').hidden = false;
      gamepadNavigation.setContext(context, [{ id: 'area-retry', element: element('area-retry') }]);
    } else if (context === 'lobby') {
      const ids = ['join', 'preview-prev', 'preview-next', 'audio-lobby-toggle', 'account-retry'];
      gamepadNavigation.setContext(
        context,
        ids.filter((id) => !element(id).hidden).map((id) => ({ id, element: element(id) })),
      );
    } else gamepadNavigation.clear();
    const reason = gamepadBlockReason();
    const message = reason || '↑↓ Выбрать · A Подтвердить';
    if (lobbyStatus.textContent !== message) lobbyStatus.textContent = message;
    if (gamepadStatus.textContent !== reason) gamepadStatus.textContent = reason;
    gamepadStatus.hidden = !welcome.hidden || !reason;
    return changed;
  }
  function pollGamepad(buttons: GamepadButtons): void {
    if (
      syncGamepadContext() ||
      inputMode.value !== 'gamepad' ||
      !pageActive() ||
      isTextInput(document.activeElement) ||
      !gamepad.ready
    )
      return;
    if (buttons.y && !!session.room && !graphicsLost() && gamepadContext !== 'confirm-exit') {
      if (help.isOpen) help.handleGamepadBack('y');
      else help.open(true);
    } else if (buttons.b && help.isOpen) help.handleGamepadBack('b');
    else if (gamepadContext === 'walk' || gamepadContext === 'waiting') {
      if (buttons.a && gamepadResumeRequired && playerReady()) {
        gamepadResumeRequired = false;
        resetGameInput();
      } else return;
    } else {
      const action = buttons.a
        ? 'a'
        : buttons.up
          ? 'up'
          : buttons.down
            ? 'down'
            : buttons.left
              ? 'left'
              : buttons.right
                ? 'right'
                : undefined;
      if (!action) return;
      gamepadNavigation.handle(action);
    }
    syncGamepadContext();
  }
  const gamepad = new GamepadInput({
    canSelect: () => pageActive() && !isTextInput(document.activeElement),
    onSelected: () => {
      clearWalkHistory();
      inputMode.select('gamepad');
      resetGameInput();
    },
    onDisconnected: () => {
      interruptGamepad(false);
      gamepadResumeRequired = false;
      if (inputMode.value === 'gamepad')
        showNotice('Геймпад отключён. Нажмите A для повторного выбора.');
    },
    onInterrupted: (reason) => interruptGamepad(reason !== 'resize'),
    onPoll: pollGamepad,
  });
  gamepad.start();

  function clearWalkHistory(): void {
    gamepadHasWalked = false;
    gamepadResumeRequired = false;
  }

  return {
    read: (angle: number) => (canGamepadWalk() ? gamepad.read(angle) : { ...NEUTRAL_INPUT }),
    updateCamera(delta: number): void {
      syncGamepadReadiness();
      if (canGamepadWalk()) rotateCamera(gamepadCameraDelta(gamepad.cameraX, delta));
    },
    syncReadiness: syncGamepadReadiness,
    interrupt: interruptGamepad,
    reset: () => gamepad.reset(),
    clearWalkHistory,
    resume(): void {
      if (playerReady()) gamepadResumeRequired = false;
    },
    changeMode(mode: InputMode): void {
      gamepadNavigation.clear();
      gamepadContext = '';
      gamepadResumeRequired = false;
      previousGamepadBase = false;
      if (mode !== 'gamepad') gamepad.release();
    },
    diagnostics: () => ({
      gamepad: gamepad.snapshot(),
      gamepadContext,
      gamepadFocus: gamepadNavigation.selectedId,
      gamepadBlocked: inputMode.value === 'gamepad' ? gamepadBlockReason() : '',
      gamepadResumeRequired,
      gamepadAvailable: canGamepadWalk(),
    }),
    dispose(): void {
      gamepad.dispose();
      gamepadNavigation.clear();
      gamepadStatus.remove();
    },
  };
}

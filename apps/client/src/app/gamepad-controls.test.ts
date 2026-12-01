import { NEUTRAL_INPUT } from '@su/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import type { GamepadButtons, GamepadInputOptions } from '../input/gamepad';
import type { GameInputMode } from '../input/mode';
import type { GameSession } from '../network/session';
import type { HelpMenu } from '../ui/help';
import type { ElementLookup } from './dom';
import { createGamepadControls } from './gamepad-controls';

const adapter = vi.hoisted(() => ({ options: undefined as GamepadInputOptions | undefined }));
vi.mock('../input/gamepad', () => ({
  GamepadInput: class {
    constructor(options: GamepadInputOptions) {
      adapter.options = options;
    }
    ready = true;
    cameraX = 0.6;
    snapshot = () => ({ apiAvailable: true, activeIndex: 0, ready: true });
    read = () => ({ moveX: 0.6, moveZ: 0, sprint: false });
    start() {}
    dispose() {}
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('routes buttons to the menu and restores movement only when the game can accept it', () => {
  const doc = { activeElement: null as unknown, createElement: () => new ElementFixture() };
  class ElementFixture {
    hidden = false;
    classList = { add: vi.fn(), remove: vi.fn() };
    click = vi.fn();
    append = vi.fn();
    remove = vi.fn();
    getAttribute = () => null;
    matches = () => false;
    setAttribute = vi.fn();
    focus = () => {
      doc.activeElement = this;
    };
    scrollIntoView = vi.fn();
  }
  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLElement', ElementFixture);
  const elements = new Map<string, ElementFixture>();
  const node = (id: string) => {
    if (!elements.has(id)) elements.set(id, new ElementFixture());
    return elements.get(id)!;
  };
  node('welcome').hidden = true;
  let open = false,
    ready = true;
  const help = {
    get isOpen() {
      return open;
    },
    gamepadContext: 'menu',
    syncGamepad() {},
    open: () => {
      open = true;
    },
    handleGamepadBack: () => {
      open = false;
    },
    gamepadItems: () => ['resume', 'settings'].map((id) => ({ id, element: node(id) })),
  } as unknown as HelpMenu;
  const rotateCamera = vi.fn();
  const controls = createGamepadControls({
    element: node as unknown as ElementLookup,
    inputMode: { value: 'gamepad' } as GameInputMode,
    help,
    session: { room: {} } as GameSession,
    pageActive: () => true,
    graphicsLost: () => false,
    rotateCamera,
    playerReady: () => ready,
    resetGameInput: vi.fn(),
    showNotice: vi.fn(),
  });
  const poll = (button?: keyof GamepadButtons) =>
    adapter.options!.onPoll({
      a: false,
      b: false,
      y: false,
      up: false,
      down: false,
      left: false,
      right: false,
      ...(button ? { [button]: true } : {}),
    });
  try {
    poll();
    expect(controls.read(0).moveX).toBeGreaterThan(0);
    poll('y');
    expect(open).toBe(true);
    expect(controls.read(0)).toEqual(NEUTRAL_INPUT);
    controls.updateCamera(1 / 60);
    expect(rotateCamera).not.toHaveBeenCalled();
    poll('down');
    poll('a');
    expect(node('settings').click).toHaveBeenCalledOnce();
    poll('b');
    expect(controls.read(0).moveX).toBeGreaterThan(0);
    ready = false;
    poll();
    ready = true;
    poll();
    expect(controls.read(0)).toEqual(NEUTRAL_INPUT);
    poll('a');
    expect(controls.read(0).moveX).toBeGreaterThan(0);
  } finally {
    controls.dispose();
  }
});

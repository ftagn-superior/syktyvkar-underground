import { busPlatformNear, type BusNetwork, type BusPlatform, type Vec3 } from '@su/contracts';
import { INTERACTION_KINDS, type Interactable } from './interactable';

/** Keep a stable prompt for the selected platform and its direction of travel. */
export class BusStopSource {
  private current?: { platform: BusPlatform; anchor: Vec3; target: Interactable };

  constructor(
    private readonly networkFor: () => BusNetwork | undefined,
    private readonly open: (platformId: string) => void,
  ) {}

  nearest(player: Vec3): Interactable | undefined {
    const network = this.networkFor();
    const near = network && busPlatformNear(network, player, INTERACTION_KINDS.bus.range);
    if (!near) return;
    const { stop, platform } = near;
    if (this.current?.platform !== platform) {
      const [x, z] = platform.position;
      const anchor = { x, y: 0, z };
      const hint = platform.sideHint ? ` (${platform.sideHint})` : '';
      const target: Interactable = {
        id: `bus-stop:${platform.id}`,
        kind: 'bus',
        ...INTERACTION_KINDS.bus,
        objectName: `Остановка «${stop.name}»${hint}`,
        getAnchor: () => anchor,
        getDistance: (position) => Math.hypot(x - position.x, z - position.z),
        onActivate: () => this.open(platform.id),
        setHighlighted: () => {},
      };
      this.current = { platform, anchor, target };
    }
    this.current.anchor.y = player.y + 1.4;
    return this.current.target;
  }
}

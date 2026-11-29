import { busStopNear, type BusNetwork, type BusStop, type Vec3 } from '@su/contracts';
import { INTERACTION_KINDS, type Interactable } from './interactable';

/** Keep the prompt for a stop stable while the nearest platform changes. */
export class BusStopSource {
  private current?: { stop: BusStop; anchor: Vec3; target: Interactable };

  constructor(
    private readonly networkFor: () => BusNetwork | undefined,
    private readonly open: (stopId: string) => void,
  ) {}

  nearest(player: Vec3): Interactable | undefined {
    const network = this.networkFor();
    const near = network && busStopNear(network, player, INTERACTION_KINDS.bus.range);
    if (!near) return;
    const { stop, platform } = near;
    if (this.current?.stop !== stop) {
      const anchor = { x: 0, y: 0, z: 0 };
      const target: Interactable = {
        id: `bus-stop:${stop.id}`,
        kind: 'bus',
        ...INTERACTION_KINDS.bus,
        objectName: `Остановка «${stop.name}»`,
        getAnchor: () => anchor,
        getDistance: (position) => Math.hypot(anchor.x - position.x, anchor.z - position.z),
        onActivate: () => this.open(stop.id),
        setHighlighted: () => {},
      };
      this.current = { stop, anchor, target };
    }
    const { anchor, target } = this.current;
    anchor.x = platform[0];
    anchor.y = player.y + 1.4;
    anchor.z = platform[1];
    return target;
  }
}

import type { Vec3 } from '@su/contracts';
import type { EntitySchema } from '@su/protocol';
import type { WorldView } from '../rendering/world-view';
import { INTERACTION_KINDS, type Interactable } from './interactable';

type LiveItem = Pick<EntitySchema, 'entityId' | 'typeId' | 'x' | 'y' | 'z'>;

/** Turns replicated items into pickup interactables, reusing one object per item. */
export class PickupSource {
  // Replication can replace an item with a new instance bearing the same ID after reconnect.
  private readonly cache = new WeakMap<LiveItem, Interactable>();
  constructor(
    private readonly itemName: (typeId: string) => string,
    private readonly view: () => WorldView | undefined,
    private readonly accent: () => string,
    private readonly pickup: (itemId: string, name: string, typeId: string) => void,
  ) {}

  *candidates(items: Iterable<LiveItem>): Iterable<Interactable> {
    for (const item of items) {
      let target = this.cache.get(item);
      if (!target) {
        target = this.create(item);
        this.cache.set(item, target);
      }
      yield target;
    }
  }

  private create(item: LiveItem): Interactable {
    const defaults = INTERACTION_KINDS.pickup;
    const name = () => this.itemName(item.typeId);
    return {
      id: item.entityId,
      kind: 'pickup',
      ...defaults,
      get objectName() {
        return name();
      },
      getAnchor: (): Vec3 => {
        const bounds = this.view()?.itemBounds(item.entityId);
        return { x: item.x, y: (bounds?.top ?? item.y + 0.5) + 0.3, z: item.z };
      },
      getDistance: (player: Vec3) =>
        Math.hypot(item.x - player.x, item.y - player.y, item.z - player.z),
      onActivate: () => this.pickup(item.entityId, name(), item.typeId),
      setHighlighted: (on: boolean) =>
        this.view()?.setItemRing(on ? item.entityId : undefined, this.accent()),
    };
  }
}

import { validateBusNetwork, type BusNetwork } from '@su/contracts';
import { BusStopSource } from '../interaction/bus-stops';
import { PickupSource } from '../interaction/pickups';
import { InteractionSystem } from '../interaction/prompt';
import type { GameSession } from '../network/session';
import type { WorldView } from '../rendering/world-view';
import { BusMapPanel, type BusMapBackground } from '../ui/bus-map';
import type { InventoryPanel } from '../ui/inventory';

interface WorldInteractionHost {
  session: GameSession;
  inventory: InventoryPanel;
  view(): WorldView | undefined;
  accent(): string;
  enabled(): boolean;
  keys(): boolean;
  onMapOpen(): void;
  onMapClose(): void;
}

/** Binds replicated objects and the current world's transit network to the contextual prompt. */
export function createWorldInteractions(host: WorldInteractionHost) {
  const { session, inventory } = host;
  let cached: { worldId: string; network?: BusNetwork } | undefined;
  function network(): BusNetwork | undefined {
    const worldId = session.definition?.worldId;
    if (!worldId) return;
    if (cached?.worldId !== worldId) {
      const entry: { worldId: string; network?: BusNetwork } = { worldId };
      cached = entry;
      void fetch('/api/bus-network')
        .then((response) => (response.ok ? response.json() : undefined))
        .then((value) => {
          if (value !== undefined) entry.network = validateBusNetwork(value);
        })
        .catch(() => undefined);
    }
    return cached.network;
  }
  const map = new BusMapPanel({
    network,
    bounds: () => {
      const { min, max } = session.definition.bounds;
      return { minX: min.x, maxX: max.x, minZ: min.z, maxZ: max.z };
    },
    loadBackground: async () => {
      const response = await fetch('/api/bus-map');
      if (!response.ok) throw new Error(`Bus map: HTTP ${response.status}`);
      return (await response.json()) as BusMapBackground;
    },
    travel: (fromPlatformId, toPlatformId, routeId, directionIndex) =>
      session.busTravel(fromPlatformId, toPlatformId, routeId, directionIndex),
    travelStatus: () => session.busTravelStatus(),
    opened: host.onMapOpen,
    closed: host.onMapClose,
  });
  session.onBusTravelResult = (result) => map.travelResult(result.ok);
  const busStops = new BusStopSource(network, (platformId) => map.open(platformId));
  const pickups = new PickupSource(
    (typeId) => session.definition.itemCatalog.types[typeId]?.name ?? 'Предмет',
    host.view,
    host.accent,
    (id, name, type) => inventory.pickup(id, name, type),
  );
  const prompts = new InteractionSystem({
    player: () => {
      const room = session.room;
      return room?.state.players.get(room.sessionId);
    },
    *candidates(player) {
      const items = session.room?.state.items;
      if (items && inventory.canCollect) yield* pickups.candidates(items.values());
      const stop = busStops.nearest(player);
      if (stop) yield stop;
    },
    project: (anchor, out) => {
      const view = host.view();
      if (view) view.project(anchor, out);
      else out.visible = false;
    },
    enabled: () => host.enabled() && !map.visible && session.state === 'playing',
    keys: host.keys,
  });
  return {
    map,
    tick: (now: number) => prompts.tick(now),
    dispose(): void {
      session.onBusTravelResult = undefined;
      prompts.dispose();
      map.dispose();
    },
  };
}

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

const BUS_NETWORK_RETRY_MS = 5_000;

export function createBusNetworkLoader() {
  type Entry = { worldId: string; network?: BusNetwork; retryAt: number };
  let cached: Entry | undefined;
  return (worldId: string | undefined): BusNetwork | undefined => {
    if (!worldId) return;
    if (cached?.worldId !== worldId || performance.now() >= cached.retryAt) {
      const entry: Entry = { worldId, retryAt: Infinity };
      cached = entry;
      void fetch('/api/bus-network', { cache: 'no-store' })
        .then((response) => {
          if (!response.ok) throw new Error(`Bus network: HTTP ${response.status}`);
          return response.json();
        })
        .then((value) => {
          entry.network = validateBusNetwork(value);
        })
        .catch(() => {
          entry.retryAt = performance.now() + BUS_NETWORK_RETRY_MS;
        });
    }
    return cached.network;
  };
}

/** Binds replicated objects and the current world's transit network to the contextual prompt. */
export function createWorldInteractions(host: WorldInteractionHost) {
  const { session, inventory } = host;
  const loadNetwork = createBusNetworkLoader();
  const network = () => loadNetwork(session.definition?.worldId);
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

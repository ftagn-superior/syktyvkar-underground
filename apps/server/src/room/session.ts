import type {
  AreaResult,
  AvatarSkinId,
  ErrorCode,
  MoveInput,
  PrepareArea,
  Vec3,
} from '@su/contracts';
import type { AuthenticatedAccount } from '../accounts/store.js';
import type { InputCatchUp } from '../gameplay/input-catch-up.js';
import type { ActionLedger } from '../gameplay/action-ledger.js';
import type { PlayerActivities } from '../gameplay/player-activities.js';
import type { PlayerPositionSnapshot } from '../players/position-store.js';

export interface InitialSpawn {
  stage: 'loading-position' | 'saved' | 'default' | 'spawned';
  position?: Vec3;
  startedAt: number;
  deadline: number;
  executionDeadline?: number;
}

export interface PreparationPlan {
  message: PrepareArea;
  deadline: number;
  readyAt?: number;
  spawnDeadline?: number;
  /** Поездка на автобусе: занятая точка прибытия отменяет поездку, а не ведёт на старт. */
  busTravel?: boolean;
}

/** Connection state survives a transport reconnect; physics remains owned by the world. */
export interface PlayerSession {
  appliedLayoutRevision?: number;
  preparedLayout?: { revision: number; cellIds: string[] };
  plan?: PreparationPlan;
  areaResults: Map<string, AreaResult>;
  entityId: string;
  connected: boolean;
  name: string;
  color: string;
  skinId: AvatarSkinId;
  lastRespawn: number;
  lastInput: MoveInput;
  catchUp: InputCatchUp;
  actions: ActionLedger;
  activities: PlayerActivities;
  auth?: AuthenticatedAccount;
  voiceModerationRevision?: number;
  cancelReconnect?: () => void;
  initialSpawn: InitialSpawn;
  transport: object;
  connectionPeriod: number;
  disconnectSnapshot?: PlayerPositionSnapshot;
  lastCapturedPosition?: Vec3;
  /** Когда клиенту последний раз отправляли список команд для автодополнения. */
  commandCatalogSentAt?: number;
}

export interface ClientAction {
  session: PlayerSession;
  requestId: number;
  code?: ErrorCode;
}

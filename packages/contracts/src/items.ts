import type { EntityState, Quat, Vec3 } from './simulation.js';

export const ITEM_REACH = 3;
export const ITEM_SAVE_INTERVAL_MS = 1000;
export const ITEM_GIVE_COOLDOWN_MS = 2000;
export const ITEM_MODELS = ['box', 'soap', 'domino', 'watermelon', 'monument'] as const;
export interface ItemType {
  typeId: string;
  name: string;
  icon: string;
  model: (typeof ITEM_MODELS)[number];
  size: Vec3;
  mass: number;
  friction: number;
  restitution: number;
  color: string;
  maxStack: number;
}
export interface ItemCatalog {
  version: string;
  types: Record<string, ItemType>;
}
export interface ItemPose {
  position: Vec3;
  rotation: Quat;
}
export interface InitialItem extends ItemPose {
  seedId: string;
  typeId: string;
}
export interface ItemState extends EntityState {
  kind: 'item';
  typeId: string;
  placementVersion: number;
  safePose: ItemPose;
}
export interface InventoryItem {
  itemId: string;
  typeId: string;
  properties: Record<string, unknown>;
}
export interface InventorySlot {
  slotId: string;
  position: number;
  items: InventoryItem[];
}
export interface InventoryView {
  slots: InventorySlot[];
}
export type ItemAction =
  | { kind: 'pickup'; itemId: string }
  | { kind: 'place'; itemId: string; pose: ItemPose }
  | { kind: 'move'; slotId: string; targetSlotId: string }
  | { kind: 'split'; slotId: string; count: number }
  | { kind: 'merge'; slotId: string; targetSlotId: string };
export interface ItemCommand {
  operationId: string;
  worldEpoch: string;
  action: ItemAction;
}
export type ItemError =
  | 'AUTH_REQUIRED'
  | 'ADMIN_REQUIRED'
  | 'WORLD_NOT_READY'
  | 'STALE_WORLD'
  | 'INVALID_INPUT'
  | 'ITEM_UNAVAILABLE'
  | 'OUT_OF_REACH'
  | 'BLOCKED'
  | 'NO_SUPPORT'
  | 'OUT_OF_BOUNDS'
  | 'INCOMPATIBLE_STACK'
  | 'OPERATION_CONFLICT'
  | 'STORAGE_UNAVAILABLE'
  | 'RATE_LIMITED';
export interface ItemResult {
  operationId: string;
  ok: boolean;
  code?: ItemError;
}
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v);
export function validVector(v: unknown): v is Vec3 {
  return (
    !!v &&
    typeof v === 'object' &&
    ['x', 'y', 'z'].every(
      (a) =>
        typeof (v as Record<string, unknown>)[a] === 'number' &&
        Number.isFinite((v as Vec3)[a as keyof Vec3]) &&
        Math.abs((v as Vec3)[a as keyof Vec3]) <= 100_000,
    )
  );
}
export function validPose(v: unknown): v is ItemPose {
  if (!v || typeof v !== 'object') return false;
  const { position, rotation } = v as ItemPose;
  return (
    validVector(position) &&
    validVector(rotation) &&
    Number.isFinite(rotation.w) &&
    Math.abs(Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w) - 1) < 0.001
  );
}
export function parseItemCommand(v: unknown): ItemCommand | undefined {
  if (!v || typeof v !== 'object') return;
  const c = v as ItemCommand;
  if (!id(c.operationId) || !id(c.worldEpoch) || !c.action || typeof c.action !== 'object') return;
  const a = c.action;
  if (
    (a.kind === 'pickup' && id(a.itemId)) ||
    (a.kind === 'place' && id(a.itemId) && validPose(a.pose)) ||
    ((a.kind === 'move' || a.kind === 'merge') &&
      id(a.slotId) &&
      id(a.targetSlotId) &&
      a.slotId !== a.targetSlotId) ||
    (a.kind === 'split' && id(a.slotId) && Number.isSafeInteger(a.count) && a.count > 0)
  )
    return c;
}
export interface ItemCatalogIssue {
  path: string[];
  message: string;
}

export function itemCatalogIssues(value: unknown): ItemCatalogIssue[] {
  if (!value || typeof value !== 'object')
    return [{ path: [], message: 'ожидается объект каталога' }];
  const { version, types } = value as ItemCatalog;
  const issues: ItemCatalogIssue[] = [];
  if (!id(version))
    issues.push({ path: ['version'], message: 'от 1 до 64 латинских букв, цифр, знаков - и _' });
  if (!types || typeof types !== 'object' || Array.isArray(types))
    return [...issues, { path: ['types'], message: 'ожидается объект типов' }];

  for (const [key, type] of Object.entries(types)) {
    const path = ['types', key];
    const issue = (field: string, message: string) =>
      issues.push({ path: [...path, field], message });
    if (!id(key)) issues.push({ path, message: 'от 1 до 64 латинских букв, цифр, знаков - и _' });
    if (!type || typeof type !== 'object') {
      issues.push({ path, message: 'ожидается объект типа предмета' });
      continue;
    }
    if (type.typeId !== key) issue('typeId', 'должен совпадать с ключом типа');
    if (typeof type.name !== 'string' || !type.name.trim() || type.name.length > 80)
      issue('name', 'непустая строка длиной до 80 символов');
    if (typeof type.icon !== 'string' || type.icon.length > 32)
      issue('icon', 'строка длиной до 32 символов');
    if (!ITEM_MODELS.includes(type.model))
      issue('model', `допустимые модели: ${ITEM_MODELS.join(', ')}`);

    const { size, model, mass, friction, restitution, color, maxStack } = type;
    if (!size || typeof size !== 'object') {
      issue('size', 'ожидаются размеры x, y, z в метрах');
    } else {
      const axisIssues = (['x', 'y', 'z'] as const).filter(
        (axis) => !Number.isFinite(size[axis]) || size[axis] <= 0 || size[axis] > 100,
      );
      for (const axis of axisIssues)
        issues.push({ path: [...path, 'size', axis], message: 'число > 0 и ≤ 100' });
      for (const [key, value] of Object.entries(size))
        if (!['x', 'y', 'z'].includes(key) && (value <= 0 || value > 100))
          issues.push({ path: [...path, 'size', key], message: 'число > 0 и ≤ 100' });
      if (axisIssues.length === 0) {
        if (model === 'watermelon' && (size.x !== size.y || size.x !== size.z))
          issue('size', 'у арбуза x, y и z равны');
        if (model === 'monument' && (size.x < size.z || size.y < size.z))
          issue('size', 'у памятника x и y не меньше z');
      }
    }

    if (!Number.isFinite(mass) || mass <= 0 || mass > 10_000) issue('mass', 'число > 0 и ≤ 10000');
    if (!Number.isFinite(friction) || friction < 0 || friction > 10)
      issue('friction', 'число от 0 до 10');
    if (!Number.isFinite(restitution) || restitution < 0 || restitution > 1)
      issue('restitution', 'число от 0 до 1');
    if (typeof color !== 'string' || !/^#[a-f\d]{6}$/i.test(color))
      issue('color', 'цвет в формате #RRGGBB');
    if (!Number.isSafeInteger(maxStack) || maxStack < 1)
      issue('maxStack', 'положительное безопасное целое число');
  }
  return issues;
}

export function validateItemCatalog(value: ItemCatalog): void {
  const [issue] = itemCatalogIssues(value);
  if (issue) {
    const key = issue.path[1];
    throw new Error(key === undefined ? 'Invalid item catalog' : `Invalid item type ${key}`);
  }
}
export function initialItemState(seed: InitialItem, itemId = seed.seedId): ItemState {
  return {
    entityId: itemId,
    kind: 'item',
    typeId: seed.typeId,
    revision: 0,
    placementVersion: 1,
    position: { ...seed.position },
    rotation: { ...seed.rotation },
    velocity: { x: 0, y: 0, z: 0 },
    angularVelocity: { x: 0, y: 0, z: 0 },
    safePose: { position: { ...seed.position }, rotation: { ...seed.rotation } },
  };
}

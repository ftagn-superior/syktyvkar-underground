import { describe, expect, it } from 'vitest';
import type { InventoryView } from '@su/contracts';
import { focusTargetGroup, groupInventory, inventoryTotal, scrollDeltaToReveal } from './inventory';

const item = (itemId: string, typeId: string, properties: Record<string, unknown> = {}) =>
  ({ itemId, typeId, properties }) as InventoryView['slots'][number]['items'][number];

describe('backpack grouping', () => {
  it('shows one tile per type across stacks', () => {
    const inventory = {
      slots: [
        { slotId: 's1', items: [item('a', 'crate'), item('b', 'crate')] },
        { slotId: 's2', items: [item('c', 'soap')] },
        { slotId: 's3', items: [item('d', 'crate')] },
      ],
    } as InventoryView;
    const groups = groupInventory(inventory);
    expect(groups.map((group) => [group.typeId, group.count])).toEqual([
      ['crate', 3],
      ['soap', 1],
    ]);
    expect(groups[0].item.itemId).toBe('a');
    expect(inventoryTotal(inventory)).toBe(4);
  });
  it('keeps items with different properties apart', () => {
    const inventory = {
      slots: [
        { slotId: 's1', items: [item('a', 'crate', { paint: 'red' })] },
        { slotId: 's2', items: [item('b', 'crate', { paint: 'blue' }), item('c', 'crate')] },
      ],
    } as InventoryView;
    expect(groupInventory(inventory)).toHaveLength(3);
  });
});

describe('backpack focus', () => {
  it('prefers the last choice while it exists and falls back to the first enabled tile', () => {
    expect(focusTargetGroup(['first', 'last'], 'last')).toBe('last');
    expect(focusTargetGroup(['first'], 'last')).toBe('first');
    expect(focusTargetGroup(['first'])).toBe('first');
    expect(focusTargetGroup([], 'last')).toBeUndefined();
  });

  it.each([
    [{ top: 20, bottom: 60 }, 0],
    [{ top: -15, bottom: 20 }, -15],
    [{ top: 75, bottom: 114 }, 14],
    [{ top: 15, bottom: 116 }, 15],
  ])('scrolls only as far as needed to reveal the selected tile (%#)', (tile, delta) => {
    expect(scrollDeltaToReveal({ top: 0, bottom: 100 }, tile)).toBe(delta);
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { figure, look, wardrobe, paletteWidth } from './figure';
import { columns } from './motion';

for (const far of [false, true]) {
  const { positions, indices, colors } = figure(far);
  test((far ? 'far' : 'near') + ' mesh: ' + indices.length / 3 + ' triangles', () => {
    assert.ok(indices.length / 3 <= (far ? 150 : 900));
    assert.equal(colors.length / 4, positions.length / 3);
    assert.ok(indices.every((i) => i >= 0 && i < positions.length / 3));
    for (let i = 0; i < colors.length; i += 4) {
      assert.ok(colors[i] >= 0 && colors[i] < columns / 3);
      assert.ok(colors[i + 1] >= 0 && colors[i + 1] < paletteWidth);
    }
  });
}
for (const winter of [false, true]) {
  test((winter ? 'winter' : 'summer') + ' looks differ even without height', () => {
    const outfits = new Set<string>();
    const widths = new Set<boolean>();
    const data = wardrobe(1000, winter);
    assert.ok(data.every(Number.isFinite));
    for (let i = 0; i < 40; i++) {
      const { height, broad, coat, head, trousers, backpack } = look(i, winter);
      assert.ok(height >= 0.92 && height <= 1.08);
      widths.add(broad);
      outfits.add([coat, head, trousers, backpack, broad].join());
    }
    assert.equal(outfits.size, 40);
    assert.equal(widths.size, 2);
  });
}

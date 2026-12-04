import { expect, it } from 'vitest';
import { checkModelImports } from './helpers/static-layout-imports.js';

it('counts distinct missing owner/support models per client and rejects an extra import', () => {
  expect(checkModelImports(['owner'], ['owner', 'ramp', 'ramp'], 1)).toBe(1);
  expect(checkModelImports([], ['owner', 'ramp'], 2)).toBe(2);
  expect(() => checkModelImports(['owner'], ['owner', 'ramp'], 2)).toThrow();
  expect(() => checkModelImports([], [], 1)).toThrow();
});

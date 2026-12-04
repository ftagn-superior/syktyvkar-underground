import assert from 'node:assert/strict';

export function checkModelImports(
  held: readonly string[],
  required: readonly string[],
  actual: number,
) {
  const missing = new Set(required);
  for (const version of held) missing.delete(version);
  assert.equal(actual, missing.size, 'Only newly required GLB versions are imported');
  return missing.size;
}

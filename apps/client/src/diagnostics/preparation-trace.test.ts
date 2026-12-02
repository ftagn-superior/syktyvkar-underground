import { expect, it } from 'vitest';
import { PreparationTrace } from './preparation-trace';

it('attributes a bounded wall-time breakdown while workers and phases overlap', () => {
  let now = 0;
  const trace = new PreparationTrace(() => now);
  const first = trace.begin('httpMs')!;
  now = 4;
  const second = trace.begin('httpMs')!;
  const decode = trace.begin('decodeMs')!;
  now = 8;
  first();
  now = 12;
  second();
  now = 15;
  decode();
  const warm = trace.begin('warmMs')!;
  now = 20;
  const counts = trace.finish(now);
  expect(counts).toMatchObject({ httpMs: 8, decodeMs: 7, warmMs: 5 });
  expect(Object.values(counts).reduce((a, b) => a + b)).toBeLessThanOrEqual(now);
  now = 30;
  warm();
  expect(counts.warmMs).toBe(5);
  expect(trace.begin('compileMs')).toBeUndefined();
});

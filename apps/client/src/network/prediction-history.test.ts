import { expect, it } from 'vitest';
import { PredictionHistory } from './prediction-history';

it('retains the cells swept by commands after the latest acknowledged tick', () => {
  const history = new PredictionHistory();
  history.record(5, ['left', 'shared'], false, 10);
  history.record(6, ['shared'], false, 20);
  history.record(7, ['old-path'], false, 30);
  history.record(7, ['new-path'], true, 50);
  history.acknowledge(6);
  history.acknowledge(5);
  expect(history.cells()).toEqual(new Set(['new-path']));
  expect(history.maxAgeMs(60)).toBe(30);
  history.acknowledge(7);
  expect(history.cells().size).toBe(0);
  expect(history.maxAgeMs(60)).toBe(0);
});

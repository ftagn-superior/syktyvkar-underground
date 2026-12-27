import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { vehicles } from './vehicles.mjs';
import { unpack } from './glb.mjs';

test('single-model command, custom budgets and preserved previous output after a bad input', (t) => {
  const output = join(import.meta.dirname, 'output');
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, 'cli-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const cli = join(import.meta.dirname, 'cli.mjs');
  const input = join(dir, 'car.glb');
  const { bytes, keep } = vehicles()[0];
  writeFileSync(input, bytes);
  const run = (...options) =>
    spawnSync(process.execPath, [cli, input, ...options], { cwd: dir, encoding: 'utf8' });
  const result = run('--keep', keep.join(','), '--medium', '1350', '--far', '285');
  assert.equal(result.status, 0, result.stderr);
  const path = join(dir, 'car.lod.glb'),
    before = readFileSync(path);
  assert.equal(unpack(before).doc.scenes.length, 3);
  const {
    models: [row],
  } = JSON.parse(readFileSync(join(dir, 'car.lod.json')));
  assert.ok(row.triangles[1] <= 1350 && row.triangles[2] <= 285);
  assert.deepEqual(row.keep, keep);
  assert.equal(row.rows.length, 9);
  assert.match(readFileSync(join(dir, 'car.lod.svg'), 'utf8'), /^<svg/);
  assert.match(run('--far', '-1').stderr, /пределы|ambiguous/);
  assert.match(run('--out', input).stderr, /отдельный/);
  writeFileSync(input, 'broken header');
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /GLB 2.0/);
  assert.deepEqual(readFileSync(path), before);
});

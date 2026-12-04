import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import {
  hash,
  writeStagedPublication,
  writeWorldPublication,
  type WorldPublication,
} from './index.js';

function fixture(): WorldPublication {
  const payloads = new Map(
    Array.from(
      { length: 32 },
      (_, index) => [`assets/${index}/content.bin`, new Uint8Array(4096).fill(index)] as const,
    ),
  );
  return {
    payloads,
    manifest: {
      formatVersion: 6,
      worldId: 'writer-test',
      mapVersion: 'a'.repeat(64),
      simulationConfigHash: 'b'.repeat(64),
      worldFile: 'assets/0/content.bin',
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
      grid: { origin: { x: 0, z: 0 }, cellSize: 1, columns: 1, rows: 1 },
      cells: [],
      assets: {},
      files: Object.fromEntries([...payloads].map(([path, bytes]) => [path, hash(bytes)])),
    },
  };
}
it('writes identical complete publication bytes with serial and bounded concurrent writers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'su-writer-'));
  try {
    const publication = fixture();
    const serial = join(directory, 'serial'),
      concurrent = join(directory, 'concurrent');
    await writeWorldPublication(publication, serial);
    await writeWorldPublication(publication, concurrent, 8);
    for (const [path, expected] of publication.payloads) {
      expect(await readFile(join(serial, path))).toEqual(Buffer.from(expected));
      expect(await readFile(join(concurrent, path))).toEqual(Buffer.from(expected));
    }
    expect(await readFile(join(concurrent, 'manifest.json'), 'utf8')).toBe(
      await readFile(join(serial, 'manifest.json'), 'utf8'),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
it('drains every outstanding writer before reporting failure and never exposes a partial manifest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'su-writer-failed-'));
  try {
    await mkdir(join(directory, 'assets'), { recursive: true });
    await writeFile(join(directory, 'assets', '0'), 'a file blocks the first asset directory');
    await expect(writeWorldPublication(fixture(), directory, 8)).rejects.toThrow();
    await expect(access(join(directory, 'manifest.json'))).rejects.toThrow();
    // Failed staging can be removed immediately; no background writer can recreate it.
    await rm(directory, { recursive: true, force: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(access(directory)).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['EXDEV', 'EPERM'])(
  'copies a verified resource when hard links fail with %s',
  async (code) => {
    const temp = await mkdtemp(join(tmpdir(), 'su-copy-'));
    try {
      const pub = fixture(),
        base = join(temp, 'base'),
        staged = join(temp, 'staged');
      await writeWorldPublication(pub, base);
      const stats = await writeStagedPublication(
        pub,
        staged,
        8,
        { directory: base, files: pub.manifest.files },
        true,
        async () => {
          throw Object.assign(new Error('injected'), { code });
        },
      );
      expect(stats.linkedFiles).toBe(0);
      expect(stats.writtenFiles).toBe(pub.payloads.size + 1);
      expect((await stat(join(base, pub.manifest.worldFile))).ino).not.toBe(
        (await stat(join(staged, pub.manifest.worldFile))).ino,
      );
      await rm(base, { recursive: true });
      for (const [path, bytes] of pub.payloads)
        expect(await readFile(join(staged, path))).toEqual(Buffer.from(bytes));
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

it('links only equal hashes, writes changed bytes into a fresh inode and keeps them after old names disappear', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'su-link-'));
  try {
    const pub = fixture(),
      next = fixture(),
      base = join(temp, 'base'),
      staged = join(temp, 'staged');
    await writeWorldPublication(pub, base);
    const [changed, same] = [...next.payloads.keys()];
    next.payloads.set(changed, Buffer.from('new'));
    next.manifest.files[changed] = hash('new');
    const stats = await writeStagedPublication(
      next,
      staged,
      4,
      { directory: base, files: pub.manifest.files },
      true,
    );
    expect(stats.linkedFiles).toBe(pub.payloads.size - 1);
    expect(stats.writtenFiles).toBe(2);
    expect((await stat(join(base, same))).ino).toBe((await stat(join(staged, same))).ino);
    expect((await stat(join(base, changed))).ino).not.toBe((await stat(join(staged, changed))).ino);
    await rm(base, { recursive: true });
    for (const [path, bytes] of next.payloads)
      expect(await readFile(join(staged, path))).toEqual(Buffer.from(bytes));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

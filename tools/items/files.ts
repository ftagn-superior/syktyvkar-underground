import { randomUUID } from 'node:crypto';
import { chmod, lstat, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ItemAuthoringError } from './json.js';

export interface ItemFileSnapshot {
  file: string;
  original: Buffer;
}

export interface ItemFileReplacement extends ItemFileSnapshot {
  updated: Buffer;
  verify?: (written: Buffer) => void;
}

export async function withItemsLock<T>(root: string, exitCode: number, run: () => Promise<T>) {
  const file = resolve(root, '.items.lock');
  let lock;
  try {
    lock = await open(file, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new ItemAuthoringError(
        exitCode,
        'ITEM_LOCKED .items.lock: дождитесь завершения другой команды items',
      );
    throw error;
  }
  try {
    await lock.writeFile(String(process.pid) + '\n');
    return await run();
  } finally {
    try {
      await lock.close();
    } finally {
      await unlink(file);
    }
  }
}

export async function assertItemFileUnchanged(
  { file, original }: ItemFileSnapshot,
  exitCode: number,
) {
  const current = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!current?.equals(original))
    throw new ItemAuthoringError(
      exitCode,
      `ITEM_CONCURRENT_CHANGE ${file}: файл изменился во время работы`,
    );
}

/** Stage the entire batch before the first rename. Roll back earlier renames on failure. */
export async function replaceItemFiles(
  replacements: ItemFileReplacement[],
  guarded: ItemFileSnapshot[],
  exitCode: number,
) {
  const staged: Array<
    ItemFileReplacement & { pending: string; backup: string; replaced: boolean }
  > = [];
  let completed = false;
  try {
    for (const change of replacements) {
      const { file, original, updated } = change;
      const info = await lstat(file);
      const mode = info.mode & 0o777;
      if (!info.isFile() || (mode & 0o222) === 0)
        throw new Error(`${file}: нужен обычный файл с разрешением на запись`);
      const temporary = `${file}.${randomUUID()}`;
      const pending = temporary + '.tmp';
      const backup = temporary + '.bak';
      staged.push({ ...change, pending, backup, replaced: false });
      await writeFile(pending, updated, { flag: 'wx', mode });
      await chmod(pending, mode);
      await writeFile(backup, original, { flag: 'wx', mode });
      await chmod(backup, mode);
    }
    for (const snapshot of [...guarded, ...staged])
      await assertItemFileUnchanged(snapshot, exitCode);
    for (const entry of staged) {
      const { file, pending, updated, verify } = entry;
      await assertItemFileUnchanged(entry, exitCode);
      await rename(pending, file);
      entry.replaced = true;
      const written = await readFile(file);
      if (!written.equals(updated)) throw new Error(`${file}: записанные байты не совпали`);
      verify?.(written);
    }
    for (const snapshot of guarded) await assertItemFileUnchanged(snapshot, exitCode);
    completed = true;
  } catch (error) {
    const recovery: string[] = [];
    for (const entry of [...staged].reverse()) {
      if (!entry.replaced) continue;
      try {
        // A concurrent edit after a rename belongs to the editor. Keep the backup for recovery.
        await assertItemFileUnchanged({ file: entry.file, original: entry.updated }, exitCode);
        await rename(entry.backup, entry.file);
        entry.replaced = false;
      } catch {
        recovery.push(entry.backup);
      }
    }
    if (recovery.length)
      throw new Error(
        `${(error as Error).message}\nРезервные копии для восстановления: ${recovery.join(', ')}`,
      );
    throw error;
  } finally {
    for (const entry of staged) {
      await rm(entry.pending, { force: true });
      // On success the staged original is redundant. Failed rollbacks retain their backup.
      if (completed || !entry.replaced) await rm(entry.backup, { force: true });
    }
  }
}

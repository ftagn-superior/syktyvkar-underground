import { randomUUID, webcrypto } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants, gzip, gunzip } from 'node:zlib';
import type { WorldManifest } from '@su/contracts';

const compressBrotli = promisify(brotliCompress);
const codecs = {
  br: {
    extension: 'br',
    encode: (bytes: Buffer) =>
      compressBrotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
    decode: promisify(brotliDecompress),
  },
  gzip: {
    extension: 'gz',
    encode: promisify(gzip),
    decode: promisify(gunzip),
  },
};
export type WorldEncoding = keyof typeof codecs;
export const worldEncodings: readonly WorldEncoding[] = ['br', 'gzip'];
const minBytes = 1024;
const maxEncodedRatio = 0.9;
const variantName = /^([a-f0-9]{64})\.(?:br|gz)$/;
const stagingName = /^\.[a-f0-9]{64}\.(?:br|gz)\.[a-f0-9-]{36}\.tmp$/;
type State = 'ready' | 'skipped';
type Source = { directory: string; file: string };

export interface EncodedPublication {
  directory: string;
  manifest: Pick<WorldManifest, 'files'>;
}

function name(sha: string, encoding: WorldEncoding) {
  return `${sha}.${codecs[encoding].extension}`;
}

async function sha256(bytes: Buffer) {
  return Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
}

/** One background writer and collector for the release owned by this server. */
export class WorldEncodings {
  private readonly states = new Map<string, State>();
  private readonly counts = { ready: 0, skipped: 0 };
  private readonly manifestShas = new WeakMap<EncodedPublication, string>();
  private publications: readonly EncodedPublication[] = [];
  private total = 0;
  private dirty = false;
  private closed = false;
  private work?: Promise<void>;

  constructor(private readonly directory: string) {}

  update(current: EncodedPublication, previous?: EncodedPublication) {
    this.publications = previous ? [current, previous] : [current];
    this.schedule();
  }

  sha(publication: EncodedPublication, file: string) {
    return file === 'manifest.json'
      ? this.manifestShas.get(publication)
      : publication.manifest.files[file];
  }

  state(sha: string | undefined, encoding: WorldEncoding) {
    return sha ? this.states.get(name(sha, encoding)) : undefined;
  }

  path(sha: string, encoding: WorldEncoding) {
    return resolve(this.directory, name(sha, encoding));
  }

  missing(sha: string, encoding: WorldEncoding) {
    const file = name(sha, encoding);
    if (!this.states.has(file)) return;
    this.setState(file);
    this.schedule();
  }

  diagnostics() {
    return { working: !!this.work, ...this.counts, total: this.total };
  }

  idle() {
    return this.work;
  }

  async close() {
    this.closed = true;
    await this.work;
  }

  private setState(file: string, state?: State) {
    const previous = this.states.get(file);
    if (previous === state) return;
    if (previous) this.counts[previous]--;
    if (state) {
      this.counts[state]++;
      this.states.set(file, state);
    } else {
      this.states.delete(file);
    }
  }

  private schedule() {
    if (this.closed) return;
    this.dirty = true;
    this.work ??= this.run();
  }

  private async run() {
    // Let startup or activation finish before beginning any work.
    await setImmediate();
    while (this.dirty && !this.closed) {
      this.dirty = false;
      try {
        await this.refresh();
      } catch (error) {
        console.warn('World encoding cache refresh failed', error);
      }
    }
    this.work = undefined;
  }

  private async refresh() {
    const sources = new Map<string, Source>();
    for (const publication of this.publications) {
      const manifest = resolve(publication.directory, 'manifest.json');
      let sha = this.manifestShas.get(publication);
      if (!sha) {
        sha = await sha256(await readFile(manifest));
        this.manifestShas.set(publication, sha);
      }
      if (this.dirty || this.closed) return;
      if (!sources.has(sha))
        sources.set(sha, { directory: publication.directory, file: 'manifest.json' });
      for (const [file, hash] of Object.entries(publication.manifest.files))
        if (!sources.has(hash)) sources.set(hash, { directory: publication.directory, file });
    }
    for (const file of this.states.keys()) {
      if (!sources.has(file.slice(0, 64))) this.setState(file);
    }
    this.total = sources.size * worldEncodings.length;
    await mkdir(this.directory, { recursive: true });

    // Refresh from disk before any compression so persisted variants are immediately
    // available. Deletions and writes are serialized, including across layout changes.
    const files = await readdir(this.directory, { withFileTypes: true });
    const retained = new Set<string>();
    for (const file of files) {
      if (this.dirty || this.closed) return;
      if (!file.isFile()) continue;
      const match = variantName.exec(file.name);
      if (match && sources.has(match[1])) {
        retained.add(file.name);
        this.setState(file.name, 'ready');
      } else if (match || stagingName.test(file.name)) {
        await rm(resolve(this.directory, file.name), { force: true });
      }
    }
    for (const [file, state] of this.states) {
      if (state === 'ready' && !retained.has(file)) this.setState(file);
    }
    for (const [sha, source] of sources) {
      if (this.dirty || this.closed) return;
      try {
        await this.ensure(sha, source);
      } catch (error) {
        if (!this.dirty && !this.closed) console.warn('World resource encoding failed', error);
      }
    }
  }

  private async ensure(sha: string, { directory, file }: Source) {
    const missing = worldEncodings.filter((encoding) => !this.state(sha, encoding));
    if (!missing.length) return;
    const source = resolve(directory, file);
    const bytes = await readFile(source);
    for (const encoding of missing) {
      if (this.dirty || this.closed) return;
      const variant = name(sha, encoding);
      const { encode, decode } = codecs[encoding];
      const compressed = bytes.length >= minBytes ? await encode(bytes) : undefined;
      if (!compressed || compressed.length > bytes.length * maxEncodedRatio) {
        this.setState(variant, 'skipped');
        continue;
      }
      const destination = this.path(sha, encoding);
      const temporary = resolve(this.directory, `.${variant}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, compressed, { flag: 'wx' });
        if ((await sha256(await decode(await readFile(temporary)))) !== sha)
          throw new Error(`Encoded bytes disagree with the SHA-256 of ${source}`);
        if (this.closed) return;
        await rename(temporary, destination);
        this.setState(variant, 'ready');
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }
}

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
  private readonly manifestShas = new WeakMap<EncodedPublication, string>();
  private publications: readonly EncodedPublication[] = [];
  private sources = new Map<string, string>();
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
    if (this.states.delete(name(sha, encoding))) this.schedule();
  }

  diagnostics() {
    let ready = 0;
    let skipped = 0;
    for (const sha of this.sources.keys()) {
      for (const encoding of worldEncodings) {
        const state = this.state(sha, encoding);
        if (state === 'ready') ready++;
        if (state === 'skipped') skipped++;
      }
    }
    return {
      working: !!this.work,
      ready,
      skipped,
      total: this.sources.size * worldEncodings.length,
    };
  }

  idle() {
    return this.work;
  }

  async close() {
    this.closed = true;
    await this.work;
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
    const sources = new Map<string, string>();
    for (const publication of this.publications) {
      const manifest = resolve(publication.directory, 'manifest.json');
      let sha = this.manifestShas.get(publication);
      if (!sha) {
        sha = await sha256(await readFile(manifest));
        this.manifestShas.set(publication, sha);
      }
      if (this.dirty || this.closed) return;
      if (!sources.has(sha)) sources.set(sha, manifest);
      for (const [file, hash] of Object.entries(publication.manifest.files))
        if (!sources.has(hash)) sources.set(hash, resolve(publication.directory, file));
    }
    this.sources = sources;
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
        this.states.set(file.name, 'ready');
      } else if (match || stagingName.test(file.name)) {
        this.states.delete(file.name);
        await rm(resolve(this.directory, file.name), { force: true });
      }
    }
    for (const [file, state] of this.states) {
      if (!sources.has(file.slice(0, 64)) || (state === 'ready' && !retained.has(file)))
        this.states.delete(file);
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

  private async ensure(sha: string, source: string) {
    const missing = worldEncodings.filter((encoding) => !this.state(sha, encoding));
    if (!missing.length) return;
    const bytes = await readFile(source);
    for (const encoding of missing) {
      if (this.dirty || this.closed) return;
      const variant = name(sha, encoding);
      const { encode, decode } = codecs[encoding];
      const compressed = bytes.length >= minBytes ? await encode(bytes) : undefined;
      if (!compressed || compressed.length > bytes.length * maxEncodedRatio) {
        this.states.set(variant, 'skipped');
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
        this.states.set(variant, 'ready');
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }
}

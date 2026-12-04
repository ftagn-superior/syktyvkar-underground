import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { ContentStore, worldEncodings, type Variant, type WorldEncoding } from '@su/world-release';
export { worldEncodings };
type State = 'ready' | 'skipped';

/** Foreground writes register before COMMIT. This queue owns only deferred compression. */
export class WorldEncodings {
  private states = new Map<string, State>();
  private queue = new Set<string>();
  private sources = new Set<string>();
  private ready = 0;
  private work?: Promise<void>;
  private active?: { sha: string; done: Promise<void> };
  private closed = false;
  constructor(readonly store: ContentStore) {}
  private setState(key: string, state?: State) {
    if (this.states.get(key) === 'ready') this.ready--;
    if (state) this.states.set(key, state);
    else this.states.delete(key);
    if (state === 'ready') this.ready++;
  }
  state(sha: string, encoding: WorldEncoding) {
    return this.states.get(sha + encoding);
  }
  path(sha: string, encoding: WorldEncoding) {
    return this.store.objectPath(sha, encoding);
  }
  register(variants: Variant[], completed: Iterable<string> = []) {
    for (const sha of completed) {
      this.sources.add(sha);
      for (const e of worldEncodings) this.setState(sha + e, 'skipped');
    }
    for (const v of variants) {
      this.sources.add(v.sha);
      this.setState(v.sha + v.encoding, 'ready');
    }
  }
  enqueue(shas: Iterable<string>) {
    for (const sha of shas) {
      this.sources.add(sha);
      if (worldEncodings.some((e) => !this.state(sha, e))) this.queue.add(sha);
    }
    if (!this.closed && this.queue.size) this.work ??= this.run();
  }
  missing(sha: string, encoding: WorldEncoding) {
    this.setState(sha + encoding);
    this.enqueue([sha]);
  }
  async forget(shas: readonly string[]) {
    for (const sha of shas) this.queue.delete(sha);
    if (this.active && shas.includes(this.active.sha)) await this.active.done;
    for (const sha of shas) {
      this.sources.delete(sha);
      for (const e of worldEncodings) this.setState(sha + e);
    }
  }
  diagnostics() {
    return {
      working: !!this.work,
      ready: this.ready,
      skipped: this.states.size - this.ready,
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
  private async run() {
    await setImmediate();
    for (const sha of this.queue) {
      if (this.closed) break;
      this.queue.delete(sha);
      const done = this.ensure(sha).catch((e) => console.warn('World encoding failed', sha, e));
      this.active = { sha, done };
      await done;
      this.active = undefined;
    }
    this.work = undefined;
  }
  private async ensure(sha: string) {
    const raw = await readFile(this.store.objectPath(sha));
    for (const encoding of worldEncodings) {
      if (this.state(sha, encoding)) continue;
      const v = await this.store.putVariant(sha, encoding, raw, false, true);
      this.setState(sha + encoding, v ? 'ready' : 'skipped');
    }
  }
}

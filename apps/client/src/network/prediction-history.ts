/** Cells swept by commands that may still be replayed against authoritative physics. */
export class PredictionHistory {
  private readonly inputs = new Map<number, { at: number; cells: string[] }>();
  peak = 0;
  replaySteps = 0;

  get size(): number {
    return this.inputs.size;
  }

  record(tick: number, cells: string[], replay: boolean, now = performance.now()): void {
    this.inputs.set(tick, { at: this.inputs.get(tick)?.at ?? now, cells });
    this.peak = Math.max(this.peak, this.size);
    if (replay) this.replaySteps++;
  }

  acknowledge(processed: number): void {
    for (const tick of this.inputs.keys()) if (tick <= processed) this.inputs.delete(tick);
  }

  cells(): Set<string> {
    const cells = new Set<string>();
    for (const input of this.inputs.values()) for (const id of input.cells) cells.add(id);
    return cells;
  }

  maxAgeMs(now: number): number {
    let age = 0;
    for (const input of this.inputs.values()) age = Math.max(age, now - input.at);
    return age;
  }

  clear(): void {
    this.inputs.clear();
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameBudget } from './frame-budget';

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const later = () => false;

function fixture(limit = 4) {
  let now = 0;
  const budget = new FrameBudget(limit, () => now);
  const done: string[] = [];
  /** A piece that takes this many milliseconds of the main thread. */
  const piece = (name: string, ms: number, urgent = later) =>
    budget.run(urgent, () => {
      now += ms;
      done.push(name);
    });
  return { budget, done, piece };
}

describe('frame budget', () => {
  afterEach(() => vi.useRealTimers());

  it('starts pieces while the frame has time and leaves the rest to the next frames', async () => {
    vi.useFakeTimers();
    const f = fixture();
    for (const name of ['a', 'b', 'c']) void f.piece(name, 2.5);
    void f.piece('heavy', 30);
    void f.piece('last', 1);
    await settle();
    expect(f.done).toEqual(['a', 'b']);
    f.budget.nextFrame();
    await settle();
    // A heavy piece overruns the share, but takes nothing else along with it.
    expect(f.done).toEqual(['a', 'b', 'c', 'heavy']);
    f.budget.nextFrame();
    await settle();
    expect(f.done).toEqual(['a', 'b', 'c', 'heavy', 'last']);
  });

  it('never holds urgent work, and lets go of work that has become urgent', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let needed = false;
    void f.piece('heavy', 30);
    void f.piece('ahead', 30);
    void f.piece('soon', 30, () => needed);
    await settle();
    expect(f.done).toEqual(['heavy']);
    await f.piece('urgent', 30, () => true);
    expect(f.done).toEqual(['heavy', 'urgent']);
    needed = true;
    f.budget.nextFrame();
    await settle();
    expect(f.done).toContain('soon');
  });

  it('goes on by a timer when frames stop, and frees everyone when closed', async () => {
    vi.useFakeTimers();
    const f = fixture();
    for (const name of ['a', 'b', 'c', 'd']) void f.piece(name, 5);
    await settle();
    expect(f.done).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.done).toEqual(['a', 'b']);
    f.budget.close();
    await settle();
    expect(f.done).toEqual(['a', 'b', 'c', 'd']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never starts cancelled work when the frame advances or the renderer is disposed', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.piece('heavy', 30);
    const owner = new AbortController();
    const work = vi.fn();
    const cancelled = f.budget.step(later, owner.signal)(work);
    const closed = f.budget.step(later, new AbortController().signal)(work);
    owner.abort();
    f.budget.close();
    for (const result of [cancelled, closed])
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(work).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes a failure to its owner and carries on', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const failed = f.budget.run(later, () => {
      throw new Error('broken model');
    });
    void f.piece('next', 1);
    await expect(failed).rejects.toThrow('broken model');
    await settle();
    expect(f.done).toEqual(['next']);
  });
});

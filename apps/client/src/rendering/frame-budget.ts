/** Общая доля кадра для фоновой подготовки моделей, в миллисекундах. */
export const PREPARATION_FRAME_MS = 4;
/** Кадров нет, когда вкладка скрыта; тогда ждущую работу двигает таймер. */
const FRAME_TIMEOUT_MS = 100;

/** Кусок подготовки модели: может начаться не сразу, а в одном из следующих кадров. */
export type Step = <T>(work: () => T | Promise<T>) => Promise<T>;
export const immediate: Step = async (work) => work();
type Waiting = { urgent: () => boolean; start: (counted: boolean) => void };

/**
 * Фоновые операции идут по одной до исчерпания бюджета. Последняя может выйти за его пределы.
 * Срочность проверяется каждый кадр. Модель ставшей обязательной ячейки проходит вне очереди.
 */
export class FrameBudget {
  private readonly waiting: Waiting[] = [];
  private used = 0;
  private busy = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly limitMs: number,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  step(urgent: () => boolean, signal: AbortSignal): Step {
    const ready = () => signal.aborted || urgent();
    return (work) =>
      this.run(ready, () => {
        if (signal.aborted || this.closed)
          throw new DOMException('Preparation cancelled', 'AbortError');
        return work();
      });
  }

  async run<T>(urgent: () => boolean, work: () => T | Promise<T>): Promise<T> {
    if (this.closed || urgent()) return work();
    const counted = await new Promise<boolean>((start) => {
      this.waiting.push({ urgent, start });
      this.startWaiting();
    });
    if (!counted) return work();
    const began = this.clock();
    try {
      return await work();
    } finally {
      this.used += this.clock() - began;
      this.busy = false;
      this.startWaiting();
    }
  }

  nextFrame(): void {
    this.used = 0;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.startWaiting();
  }

  /** Отпускает всех ждущих: они сами увидят, что работа отменена. */
  close(): void {
    this.closed = true;
    this.nextFrame();
  }

  private startWaiting(): void {
    for (let i = 0; i < this.waiting.length;)
      if (this.closed || this.waiting[i].urgent()) this.waiting.splice(i, 1)[0].start(false);
      else i++;
    if (!this.busy && this.used < this.limitMs) {
      const next = this.waiting.shift();
      if (next) {
        this.busy = true;
        next.start(true);
      }
    }
    if (this.waiting.length) this.timer ??= setTimeout(() => this.nextFrame(), FRAME_TIMEOUT_MS);
  }
}

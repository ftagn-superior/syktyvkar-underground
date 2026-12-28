import { MAX_INPUT_QUEUE } from '@su/contracts';

/** A slow client sends up to five commands per frame: a queue this short is not late. */
const USUAL_QUEUE = 6;

/**
 * Lets a player make up for the steps in which their commands were late.
 *
 * A pause in the network delivers the held commands all at once. The client has already shown that
 * movement, so dropping it throws the player back by everything they ran meanwhile. Each step
 * without a command is remembered instead and pays for one extra command later. Over any stretch of
 * time a player therefore moves by no more commands than there were steps, plus one full queue.
 * Cap this reserve at MAX_INPUT_QUEUE (32 ticks, about 0.53 s at 60 Hz). The transport cannot
 * hold more commands, and a longer silence must not buy a longer burst of double movement.
 */
export class InputCatchUp {
  private missed = 0;

  reset(): void {
    this.missed = 0;
  }

  /** Called once per step; true when this step takes a second command. */
  step(waiting: number): boolean {
    if (waiting === 0) this.missed = Math.min(MAX_INPUT_QUEUE, this.missed + 1);
    if (waiting <= USUAL_QUEUE || this.missed === 0) return false;
    this.missed--;
    return true;
  }
}

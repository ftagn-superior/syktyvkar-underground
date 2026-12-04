import { INTEREST_RADII } from './session.js';

export interface VoiceRange {
  full: number;
  audible: number;
  enter: number;
  leave: number;
}

export const VOICE_RANGE: Readonly<VoiceRange> = { full: 0, audible: 450, enter: 470, leave: 500 };

export function assertVoiceRange(range = VOICE_RANGE): void {
  const { full, audible, enter, leave } = range;
  if (!(
    Number.isFinite(full) &&
    full >= 0 &&
    full < audible &&
    audible <= enter &&
    enter < leave &&
    leave <= INTEREST_RADII.enter
  )) {
    throw new Error('Voice range requires 0 ≤ full < audible ≤ enter < leave ≤ interest.enter');
  }
}

export function voiceGain(distance: number, range = VOICE_RANGE): number {
  if (!Number.isFinite(distance) || distance < 0 || distance >= range.audible) return 0;
  if (distance <= range.full) return 1;
  return ((range.audible - distance) / (range.audible - range.full)) ** 2;
}

export function nextDelivery(
  previous: boolean,
  d3D: number,
  visible: boolean,
  range = VOICE_RANGE,
): boolean {
  return visible && d3D >= 0 && d3D <= (previous ? range.leave : range.enter);
}

/** Standalone simulation of DynamicInterest's XZ membership, with a fresh history on join. */
export function nextVoiceVisibility(previous: boolean, dXZ: number): boolean {
  return dXZ >= 0 && dXZ <= (previous ? INTEREST_RADII.leave : INTEREST_RADII.enter);
}

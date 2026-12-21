/** Pure editor helpers shared by the Svelte form and the unit tests. */
export const intervalUnits = [1, 60, 1440] as const;
export type IntervalUnit = typeof intervalUnits[number];

/** Drafts from older builds have no unit; anything unrecognized falls back to minutes. */
export function restoredIntervalUnit(value: unknown): IntervalUnit {
  return typeof value === 'number' && (intervalUnits as readonly number[]).includes(value) ? value as IntervalUnit : 1;
}

/**
 * Minimum for the interval input in display units. An unchanged legacy value keeps
 * its editable floor, matching the random-schedule exception.
 */
export function intervalInputFloor(minInterval: number, unit: number, unchangedLegacy: boolean): number {
  if (unchangedLegacy) return 1;
  const minimum = Number.isFinite(minInterval) && minInterval > 0 ? minInterval : 1;
  const multiplier = Number.isFinite(unit) && unit > 0 ? unit : 1;
  return Math.max(1, Math.ceil(minimum / multiplier));
}

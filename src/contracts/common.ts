/**
 * PURPOSE: Shared Zod primitives (ids, ISO timestamps, counts) reused by every SafeRange contract.
 * INPUT: none (schema definitions only).
 * OUTPUT: Zod schemas NonEmptyString, IsoDateTimeUtc, IsoDate, NonNegativeInt, FiniteNumber.
 * CALLED BY: src/contracts/*.ts.
 * CALLS: zod.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';

/** Non-empty string that is not whitespace-only. Value is kept as-is (no trimming). */
export const NonEmptyString = z.string().refine((value) => value.trim().length > 0, { message: 'must be a non-empty string' });

/** ISO-8601 UTC timestamp, e.g. 2025-01-01T06:00:00Z (offsets other than Z are rejected). */
export const IsoDateTimeUtc = z.iso.datetime();

/** Calendar date YYYY-MM-DD. */
export const IsoDate = z.iso.date();

export const NonNegativeInt = z.number().int().nonnegative();

/** Finite number (Zod 4 z.number() already rejects NaN and +/-Infinity). */
export const FiniteNumber = z.number();

/**
 * Detect repeated values in a list of ids.
 * IN: values: readonly string[].
 * OUT: true when any value appears more than once.
 * FAILS-WITH: never throws.
 */
export function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

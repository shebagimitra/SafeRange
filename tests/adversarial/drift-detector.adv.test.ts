// C1 Drift Detector adversarial and property-based tests (fast-check). Derived from build guide section 6 (C1)
// and .kiro/specs/drift-detector/ only. These stay permanently in tests/adversarial/.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assessDrift } from '../../src/components/drift-detector/index';
import { DriftAssessmentSchema } from '../../src/contracts/drift';
import { SafeRangeError } from '../../src/shared/errors';

const ASSET = 'FIXTURE:ASSET-ADV';
const OTHER_ASSET = 'FIXTURE:ASSET-OTHER';

interface Rec {
  dateIso: string;
  shiftId: string;
  assetId: string;
  lateMinutes: number;
  missingStepIds: string[];
  maxSensorReading: number | null;
  sensorUpperLimit: number | null;
  activeWaiverCount: number;
  auditStatus: 'OK';
}

function dateOf(day: number): string {
  return `2026-11-${String(day).padStart(2, '0')}`;
}

function rec(day: number, lateMinutes: number, extra: Partial<Rec> = {}): Rec {
  return {
    dateIso: dateOf(day),
    shiftId: `FIXTURE:SHIFT-${day}`,
    assetId: ASSET,
    lateMinutes,
    missingStepIds: [],
    maxSensorReading: null,
    sensorUpperLimit: null,
    activeWaiverCount: 0,
    auditStatus: 'OK',
    ...extra,
  };
}

function expectC1Error(run: () => unknown, code: string): void {
  expect(run).toThrow(SafeRangeError);
  expect(run).toThrow(new RegExp(`^\\[C1:validate\\] ${code}:`));
}

// ---- arbitraries -------------------------------------------------------------------------------------------------

const lateness = fc.double({ min: 0, max: 200, noNaN: true, noDefaultInfinity: true });
const wholeLateness = fc.integer({ min: 0, max: 44 });
const reading = fc.option(fc.double({ min: -50, max: 500, noNaN: true, noDefaultInfinity: true }), { nil: null });
const limit = fc.option(fc.double({ min: -50, max: 500, noNaN: true, noDefaultInfinity: true }), { nil: null });

/** Valid records for ASSET with unique (date, shift) pairs, in random order, optionally with sensor data. */
const validRecords = fc
  .uniqueArray(
    fc.record({
      day: fc.integer({ min: 1, max: 30 }),
      shift: fc.constantFrom('FIXTURE:S1', 'FIXTURE:S2', 'FIXTURE:S3'),
      asset: fc.constantFrom(ASSET, ASSET, OTHER_ASSET),
      late: lateness,
      reading,
      limit,
    }),
    { minLength: 0, maxLength: 14, selector: (entry) => `${entry.day}|${entry.shift}` },
  )
  .map((entries) =>
    entries.map((entry) =>
      rec(entry.day, entry.late, {
        shiftId: entry.shift,
        assetId: entry.asset,
        maxSensorReading: entry.reading,
        sensorUpperLimit: entry.limit,
      }),
    ),
  );

/** A chronological lateness series (no sensor data) paired with a shuffled copy of the same records. */
const seriesWithShuffle = fc
  .array(lateness, { minLength: 0, maxLength: 12 })
  .chain((values) => {
    const ordered = values.map((value, index) => rec(index + 1, value));
    return fc
      .shuffledSubarray(ordered, { minLength: ordered.length, maxLength: ordered.length })
      .map((shuffled) => ({ ordered, shuffled }));
  });

describe('C1 adversarial: empty and single-day history', () => {
  it('returns NONE with windowDays 0 and a reason for empty history', () => {
    const result = assessDrift(ASSET, []);
    expect(result.status).toBe('NONE');
    expect(result.windowDays).toBe(0);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('does not raise a false drift for any single on-time record', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), wholeLateness, (day, late) => {
        const result = assessDrift(ASSET, [rec(day, late)]);
        expect(result.status).toBe('NONE');
        expect(result.windowDays).toBe(1);
        expect(result.latenessTrendMinutes).toEqual([late]);
      }),
    );
  });

  it('never throws and always returns a schema-valid assessment for valid input', () => {
    fc.assert(
      fc.property(validRecords, (records) => {
        const result = assessDrift(ASSET, records);
        expect(() => DriftAssessmentSchema.parse(result)).not.toThrow();
        expect(result.assetId).toBe(ASSET);
      }),
    );
  });
});

describe('C1 adversarial: unsorted and mixed-asset input', () => {
  it('gives the same result for a shuffled array as for the chronological array', () => {
    fc.assert(
      fc.property(seriesWithShuffle, ({ ordered, shuffled }) => {
        expect(assessDrift(ASSET, shuffled)).toEqual(assessDrift(ASSET, ordered));
      }),
    );
  });

  it('is unchanged by records that belong to other assets', () => {
    fc.assert(
      fc.property(
        fc.array(lateness, { minLength: 0, maxLength: 8 }),
        fc.array(fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }), { minLength: 0, maxLength: 8 }),
        (own, foreign) => {
          const ownRecords = own.map((value, index) => rec(index + 1, value));
          const noise = foreign.map((value, index) =>
            rec(index + 1, value, { assetId: OTHER_ASSET, maxSensorReading: 999, sensorUpperLimit: 1 }),
          );
          expect(assessDrift(ASSET, [...noise, ...ownRecords])).toEqual(assessDrift(ASSET, ownRecords));
        },
      ),
    );
  });
});

describe('C1 adversarial: NaN, Infinity, and negative numbers are rejected', () => {
  const badLateness = fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.5, -1e9, -Number.MAX_VALUE);
  const badSensor = fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY);

  it('throws HEARTBEATS_INVALID for any invalid lateMinutes at any position', () => {
    fc.assert(
      fc.property(fc.array(wholeLateness, { minLength: 0, maxLength: 6 }), badLateness, fc.nat(6), (values, bad, position) => {
        const records = values.map((value, index) => rec(index + 1, value));
        records.splice(Math.min(position, records.length), 0, rec(20, bad, { shiftId: 'FIXTURE:BAD' }));
        expectC1Error(() => assessDrift(ASSET, records), 'HEARTBEATS_INVALID');
      }),
    );
  });

  it('throws HEARTBEATS_INVALID for NaN or Infinity sensor values', () => {
    fc.assert(
      fc.property(badSensor, fc.constantFrom('maxSensorReading', 'sensorUpperLimit'), (bad, field) => {
        expectC1Error(() => assessDrift(ASSET, [rec(1, 0, { [field]: bad })]), 'HEARTBEATS_INVALID');
      }),
    );
  });

  it('does not let an invalid record for another asset slip through', () => {
    expectC1Error(() => assessDrift(ASSET, [rec(1, 0), rec(2, -1, { assetId: OTHER_ASSET })]), 'HEARTBEATS_INVALID');
  });

  it('throws on non-array and garbage input instead of returning NONE', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(null), fc.constant(undefined), fc.integer(), fc.string(), fc.dictionary(fc.string(), fc.integer())),
        (garbage) => {
          expectC1Error(() => assessDrift(ASSET, garbage), 'HEARTBEATS_INVALID');
        },
      ),
    );
  });
});

describe('C1 adversarial: sensorUpperLimit <= 0 never divides or fabricates creep', () => {
  it('reports no creep and a reason for any non-positive limit', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e6, max: 0, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: Number.MAX_VALUE, noNaN: true, noDefaultInfinity: true }),
        (nonPositiveLimit, bigReading) => {
          const records = [
            rec(1, 0, { maxSensorReading: bigReading, sensorUpperLimit: nonPositiveLimit }),
            rec(2, 0, { maxSensorReading: bigReading, sensorUpperLimit: nonPositiveLimit }),
          ];
          const result = assessDrift(ASSET, records);
          expect(result.sensorCreepDetected).toBe(false);
          expect(result.status).toBe('NONE');
          expect(result.reasons.length).toBeGreaterThan(0);
        },
      ),
    );
  });

  it('handles a limit of exactly 0 with a reading of 0 (0/0) and Number.MAX_VALUE', () => {
    for (const value of [0, 1, Number.MAX_VALUE]) {
      const result = assessDrift(ASSET, [
        rec(1, 0, { maxSensorReading: value, sensorUpperLimit: 0 }),
        rec(2, 0, { maxSensorReading: value, sensorUpperLimit: 0 }),
      ]);
      expect(result.sensorCreepDetected).toBe(false);
      expect(() => DriftAssessmentSchema.parse(result)).not.toThrow();
    }
  });
});

describe('C1 adversarial: duplicates', () => {
  it('throws HEARTBEATS_DUPLICATE for a repeated (dateIso, shiftId) wherever it sits in the array', () => {
    fc.assert(
      fc.property(
        fc.array(wholeLateness, { minLength: 1, maxLength: 8 }),
        fc.nat(7),
        fc.nat(8),
        fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
        (values, pick, position, otherLate) => {
          const records = values.map((value, index) => rec(index + 1, value));
          const original = records[pick % records.length];
          if (original === undefined) throw new Error('test setup: no record to duplicate');
          records.splice(Math.min(position, records.length), 0, { ...original, lateMinutes: otherLate });
          expectC1Error(() => assessDrift(ASSET, records), 'HEARTBEATS_DUPLICATE');
        },
      ),
    );
  });
});

describe('C1 adversarial: determinism and invariants', () => {
  it('returns deep-equal output for repeated calls and for any input order', () => {
    fc.assert(
      fc.property(validRecords, fc.nat(), (records, seed) => {
        const rotated = records.length === 0 ? [] : [...records.slice(seed % records.length), ...records.slice(0, seed % records.length)];
        const first = assessDrift(ASSET, structuredClone(records));
        expect(assessDrift(ASSET, structuredClone(records))).toEqual(first);
        expect(assessDrift(ASSET, rotated)).toEqual(first);
        expect(assessDrift(ASSET, [...records].reverse())).toEqual(first);
      }),
    );
  });

  it('never mutates its input', () => {
    fc.assert(
      fc.property(validRecords, (records) => {
        const snapshot = structuredClone(records);
        assessDrift(ASSET, records);
        expect(records).toEqual(snapshot);
      }),
    );
  });

  it('status !== NONE always comes with at least one reason, and windowDays 0 is always NONE', () => {
    fc.assert(
      fc.property(validRecords, (records) => {
        const result = assessDrift(ASSET, records);
        if (result.status !== 'NONE') expect(result.reasons.length).toBeGreaterThan(0);
        if (result.windowDays === 0) {
          expect(result.status).toBe('NONE');
          expect(result.reasons.length).toBeGreaterThan(0);
        }
        expect(result.windowDays).toBeLessThanOrEqual(7);
        expect(result.latenessTrendMinutes.length).toBeLessThanOrEqual(7);
      }),
    );
  });
});

describe('C1 adversarial: threshold properties', () => {
  it('a latest lateness >= 45 is always DRIFT_CRITICAL', () => {
    fc.assert(
      fc.property(
        fc.array(lateness, { minLength: 0, maxLength: 8 }),
        fc.double({ min: 45, max: 10_000, noNaN: true, noDefaultInfinity: true }),
        (earlier, latest) => {
          const records = [...earlier, latest].map((value, index) => rec(index + 1, value));
          expect(assessDrift(ASSET, records).status).toBe('DRIFT_CRITICAL');
        },
      ),
    );
  });

  it('3 strictly increasing shifts ending in [15, 44] with no sensor data is always DRIFT_WARNING', () => {
    fc.assert(
      fc.property(
        fc.array(wholeLateness, { minLength: 0, maxLength: 4 }),
        fc.uniqueArray(wholeLateness, { minLength: 3, maxLength: 3 }).filter((trio) => Math.max(...trio) >= 15),
        (prefix, trio) => {
          const tail = [...trio].sort((a, b) => a - b);
          const records = [...prefix, ...tail].map((value, index) => rec(index + 1, value));
          expect(assessDrift(ASSET, records).status).toBe('DRIFT_WARNING');
        },
      ),
    );
  });

  it('2 consecutive records at >= 90% of a positive limit is always sensor creep and DRIFT_CRITICAL', () => {
    fc.assert(
      fc.property(
        fc.array(wholeLateness, { minLength: 0, maxLength: 4 }),
        fc.double({ min: 0.001, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 2, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 2, noNaN: true, noDefaultInfinity: true }),
        (prefix, positiveLimit, factorA, factorB) => {
          const records = prefix.map((value, index) => rec(index + 1, value));
          const base = records.length;
          records.push(rec(base + 1, 0, { maxSensorReading: positiveLimit * factorA, sensorUpperLimit: positiveLimit }));
          records.push(rec(base + 2, 0, { maxSensorReading: positiveLimit * factorB, sensorUpperLimit: positiveLimit }));
          const result = assessDrift(ASSET, records);
          expect(result.sensorCreepDetected).toBe(true);
          expect(result.status).toBe('DRIFT_CRITICAL');
        },
      ),
    );
  });

  it('no sensor creep and no rising lateness (all readings < 90% of limit, flat lateness) is always NONE', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 44 }),
        fc.integer({ min: 0, max: 10 }),
        fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 0.8, noNaN: true, noDefaultInfinity: true }),
        (flatLate, count, positiveLimit, ratio) => {
          const records = Array.from({ length: count }, (_unused, index) =>
            rec(index + 1, flatLate, { maxSensorReading: positiveLimit * ratio, sensorUpperLimit: positiveLimit }),
          );
          expect(assessDrift(ASSET, records).status).toBe('NONE');
        },
      ),
    );
  });
});

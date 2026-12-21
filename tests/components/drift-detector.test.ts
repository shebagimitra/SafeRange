// C1 Drift Detector unit tests. Derived from build guide section 6 (C1) and .kiro/specs/drift-detector/ only.
import { describe, expect, it } from 'vitest';
import { assessDrift } from '../../src/components/drift-detector/index';
import { DriftAssessmentSchema } from '../../src/contracts/drift';
import { SafeRangeError } from '../../src/shared/errors';
import heartbeatsFixture from '../fixtures/heartbeats.fixture.json';

const ASSET = 'FIXTURE:ASSET-RB-01';

type Overrides = Record<string, unknown>;

function record(day: number, lateMinutes: number, overrides: Overrides = {}): Record<string, unknown> {
  return {
    dateIso: `2026-11-${String(day).padStart(2, '0')}`,
    shiftId: `FIXTURE:SHIFT-${day}`,
    assetId: ASSET,
    lateMinutes,
    missingStepIds: [],
    maxSensorReading: null,
    sensorUpperLimit: null,
    activeWaiverCount: 0,
    auditStatus: 'OK',
    ...overrides,
  };
}

function series(lateness: readonly number[]): Record<string, unknown>[] {
  return lateness.map((minutes, index) => record(index + 1, minutes));
}

function sensorRecord(day: number, reading: number | null, limit: number | null): Record<string, unknown> {
  return record(day, 0, { maxSensorReading: reading, sensorUpperLimit: limit });
}

function expectC1Error(run: () => unknown, code: string): void {
  expect(run).toThrow(SafeRangeError);
  expect(run).toThrow(new RegExp(`^\\[C1:validate\\] ${code}:`));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe('C1 assessDrift: baseline', () => {
  it('returns NONE for fixture days 1-3 (flat on-time shifts)', () => {
    const result = assessDrift(ASSET, heartbeatsFixture.slice(0, 3));
    expect(result.assetId).toBe(ASSET);
    expect(result.status).toBe('NONE');
    expect(result.windowDays).toBe(3);
    expect(result.latenessTrendMinutes).toEqual([0, 0, 0]);
    expect(result.sensorCreepDetected).toBe(false);
  });

  it('returns NONE for flat lateMinutes [0, 0, 0]', () => {
    expect(assessDrift(ASSET, series([0, 0, 0])).status).toBe('NONE');
  });

  it('returns NONE with windowDays 0 and an insufficient-history reason for an empty array', () => {
    const result = assessDrift(ASSET, []);
    expect(result.status).toBe('NONE');
    expect(result.windowDays).toBe(0);
    expect(result.latenessTrendMinutes).toEqual([]);
    expect(result.sensorCreepDetected).toBe(false);
    expect(result.reasons).toHaveLength(1);
    expect(result.reasons[0]).toMatch(/insufficient history/i);
  });

  it('treats records that all belong to other assets as no history', () => {
    const result = assessDrift(ASSET, [record(1, 99, { assetId: 'FIXTURE:OTHER' })]);
    expect(result.status).toBe('NONE');
    expect(result.windowDays).toBe(0);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('returns a result that satisfies DriftAssessmentSchema', () => {
    expect(() => DriftAssessmentSchema.parse(assessDrift(ASSET, heartbeatsFixture))).not.toThrow();
  });
});

describe('C1 assessDrift: progressive lateness (warning)', () => {
  it('flags the full fixture (days 1-6, lateness 0,0,0,15,25,40) as DRIFT_WARNING', () => {
    const result = assessDrift(ASSET, heartbeatsFixture);
    expect(result.status).toBe('DRIFT_WARNING');
    expect(result.windowDays).toBe(6);
    expect(result.latenessTrendMinutes).toEqual([0, 0, 0, 15, 25, 40]);
    expect(result.sensorCreepDetected).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it.each([
    [[15, 25, 40]],
    [[0, 15, 25, 40]],
    [[0, 0, 15, 25, 40]],
    [[0, 1, 2, 15]],
  ])('flags %j as DRIFT_WARNING (3 consecutive shifts, 2 strict increases, latest >= 15)', (lateness) => {
    const result = assessDrift(ASSET, series(lateness));
    expect(result.status).toBe('DRIFT_WARNING');
    expect(result.latenessTrendMinutes).toEqual(lateness);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it.each([
    ['only 2 shifts', [15, 25]],
    ['an equal value breaks the run', [15, 15, 25]],
    ['a decrease breaks the run', [10, 30, 20]],
    ['latest below 15 minutes', [1, 5, 14]],
    ['a flat tail after a rise', [15, 25, 40, 40]],
  ])('does not warn when %s', (_label, lateness) => {
    expect(assessDrift(ASSET, series(lateness)).status).toBe('NONE');
  });
});

describe('C1 assessDrift: critical lateness', () => {
  it('flags [15, 30, 50] as DRIFT_CRITICAL', () => {
    const result = assessDrift(ASSET, series([15, 30, 50]));
    expect(result.status).toBe('DRIFT_CRITICAL');
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('flags a latest value >= 45 as critical without a rising trend', () => {
    expect(assessDrift(ASSET, series([0, 0, 45])).status).toBe('DRIFT_CRITICAL');
    expect(assessDrift(ASSET, series([60, 50, 45])).status).toBe('DRIFT_CRITICAL');
    expect(assessDrift(ASSET, series([45])).status).toBe('DRIFT_CRITICAL');
  });

  it('does not flag critical at 44 minutes with no trend', () => {
    expect(assessDrift(ASSET, series([0, 44])).status).toBe('NONE');
  });
});

describe('C1 assessDrift: sensor creep', () => {
  it('flags 2 consecutive records at >= 90% of a positive limit as DRIFT_CRITICAL', () => {
    const result = assessDrift(ASSET, [sensorRecord(1, 91, 100), sensorRecord(2, 95, 100)]);
    expect(result.sensorCreepDetected).toBe(true);
    expect(result.status).toBe('DRIFT_CRITICAL');
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('counts a reading of exactly 90% of the limit', () => {
    const result = assessDrift(ASSET, [sensorRecord(1, 90, 100), sensorRecord(2, 90, 100)]);
    expect(result.sensorCreepDetected).toBe(true);
  });

  it('does not count a reading just below 90%', () => {
    const result = assessDrift(ASSET, [sensorRecord(1, 89.9, 100), sensorRecord(2, 89.9, 100)]);
    expect(result.sensorCreepDetected).toBe(false);
    expect(result.status).toBe('NONE');
  });

  it('does not flag a single record at or above 90%', () => {
    const result = assessDrift(ASSET, [sensorRecord(1, 50, 100), sensorRecord(2, 99, 100)]);
    expect(result.sensorCreepDetected).toBe(false);
    expect(result.status).toBe('NONE');
  });

  it('does not flag non-consecutive creep records', () => {
    const result = assessDrift(ASSET, [sensorRecord(1, 95, 100), sensorRecord(2, 50, 100), sensorRecord(3, 95, 100)]);
    expect(result.sensorCreepDetected).toBe(false);
  });

  it('flags 2 consecutive creep records that are not the latest records', () => {
    const result = assessDrift(ASSET, [sensorRecord(1, 92, 100), sensorRecord(2, 93, 100), sensorRecord(3, 50, 100)]);
    expect(result.sensorCreepDetected).toBe(true);
    expect(result.status).toBe('DRIFT_CRITICAL');
  });

  it('breaks a creep run on a null reading or null limit, without emitting a reason', () => {
    const nullReading = assessDrift(ASSET, [sensorRecord(1, 95, 100), sensorRecord(2, null, 100), sensorRecord(3, 95, 100)]);
    const nullLimit = assessDrift(ASSET, [sensorRecord(1, 95, 100), sensorRecord(2, 95, null)]);
    expect(nullReading.sensorCreepDetected).toBe(false);
    expect(nullLimit.sensorCreepDetected).toBe(false);
    expect(nullReading.reasons).toEqual([]);
    expect(nullLimit.reasons).toEqual([]);
  });

  it.each([0, -1, -100])('skips the check and emits a reason when sensorUpperLimit is %d', (limit) => {
    const result = assessDrift(ASSET, [sensorRecord(1, 50, limit), sensorRecord(2, 75, limit)]);
    expect(result.sensorCreepDetected).toBe(false);
    expect(result.status).toBe('NONE');
    expect(result.reasons.length).toBeGreaterThan(0);
    for (const reason of result.reasons) expect(reason.trim()).not.toBe('');
  });
});

describe('C1 assessDrift: window and ordering', () => {
  it('sorts by dateIso then shiftId before computing the trend', () => {
    const input = [
      record(2, 40, { dateIso: '2026-11-02', shiftId: 'FIXTURE:S1' }),
      record(1, 25, { dateIso: '2026-11-01', shiftId: 'FIXTURE:S2' }),
      record(1, 15, { dateIso: '2026-11-01', shiftId: 'FIXTURE:S1' }),
    ];
    const result = assessDrift(ASSET, input);
    expect(result.latenessTrendMinutes).toEqual([15, 25, 40]);
    expect(result.status).toBe('DRIFT_WARNING');
    expect(result.windowDays).toBe(2);
  });

  it('analyses only the last 7 records and ignores older ones', () => {
    const result = assessDrift(ASSET, series([50, 50, 0, 0, 0, 0, 0, 0, 0]));
    expect(result.status).toBe('NONE');
    expect(result.windowDays).toBe(7);
    expect(result.latenessTrendMinutes).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('ignores records for other assets', () => {
    const noise = record(3, 99, { assetId: 'FIXTURE:OTHER' });
    const result = assessDrift(ASSET, [...series([0, 0]), noise]);
    expect(result.status).toBe('NONE');
    expect(result.latenessTrendMinutes).toEqual([0, 0]);
  });

  it('does not mutate the input array or its records', () => {
    const input = deepFreeze(series([40, 25, 15, 0]).reverse());
    const snapshot = structuredClone(input);
    expect(() => assessDrift(ASSET, input)).not.toThrow();
    expect(input).toEqual(snapshot);
  });

  it('returns deep-equal output for identical input', () => {
    expect(assessDrift(ASSET, heartbeatsFixture)).toEqual(assessDrift(ASSET, structuredClone(heartbeatsFixture)));
  });
});

describe('C1 assessDrift: invalid input throws SafeRangeError', () => {
  it.each(['', '   '])('rejects blank assetId %j with ASSET_ID_INVALID', (assetId) => {
    expectC1Error(() => assessDrift(assetId, []), 'ASSET_ID_INVALID');
  });

  it('rejects a non-string assetId with ASSET_ID_INVALID', () => {
    expectC1Error(() => assessDrift(42 as unknown as string, []), 'ASSET_ID_INVALID');
  });

  it.each([[null], [undefined], [{}], ['[]'], [42]])('rejects non-array heartbeats %j with HEARTBEATS_INVALID', (heartbeats) => {
    expectC1Error(() => assessDrift(ASSET, heartbeats), 'HEARTBEATS_INVALID');
  });

  it.each([
    ['negative lateMinutes', record(1, -1)],
    ['NaN lateMinutes', record(1, Number.NaN)],
    ['Infinity lateMinutes', record(1, Number.POSITIVE_INFINITY)],
    ['string lateMinutes', record(1, 5, { lateMinutes: '5' })],
    ['NaN maxSensorReading', record(1, 0, { maxSensorReading: Number.NaN })],
    ['Infinity sensorUpperLimit', record(1, 0, { sensorUpperLimit: Number.POSITIVE_INFINITY })],
    ['malformed dateIso', record(1, 0, { dateIso: '2026-13-40' })],
    ['blank shiftId', record(1, 0, { shiftId: ' ' })],
    ['blank assetId', record(1, 0, { assetId: '' })],
    ['missing lateMinutes', { ...record(1, 0), lateMinutes: undefined }],
    ['unknown extra field', record(1, 0, { surprise: true })],
    ['missingStepIds with auditStatus OK', record(1, 0, { missingStepIds: ['FIXTURE:STEP-1'], auditStatus: 'OK' })],
    ['negative activeWaiverCount', record(1, 0, { activeWaiverCount: -1 })],
    ['a null entry', null],
  ])('rejects %s with HEARTBEATS_INVALID', (_label, bad) => {
    expectC1Error(() => assessDrift(ASSET, [bad]), 'HEARTBEATS_INVALID');
  });

  it('rejects an invalid record even when it belongs to another asset', () => {
    expectC1Error(() => assessDrift(ASSET, [record(1, 0), record(2, -5, { assetId: 'FIXTURE:OTHER' })]), 'HEARTBEATS_INVALID');
  });

  it('rejects a duplicate (dateIso, shiftId) with HEARTBEATS_DUPLICATE', () => {
    const input = [record(1, 0), record(1, 20)];
    expectC1Error(() => assessDrift(ASSET, input), 'HEARTBEATS_DUPLICATE');
  });

  it('allows the same shiftId on different dates and different shiftIds on one date', () => {
    const sameShift = [record(1, 0, { shiftId: 'FIXTURE:S1' }), record(2, 0, { shiftId: 'FIXTURE:S1' })];
    const sameDate = [record(1, 0, { shiftId: 'FIXTURE:S1' }), record(1, 0, { shiftId: 'FIXTURE:S2' })];
    expect(() => assessDrift(ASSET, sameShift)).not.toThrow();
    expect(() => assessDrift(ASSET, sameDate)).not.toThrow();
  });

  it('does not treat the same (dateIso, shiftId) on another asset as a duplicate', () => {
    const input = [record(1, 0), record(1, 20, { assetId: 'FIXTURE:OTHER' })];
    expect(() => assessDrift(ASSET, input)).not.toThrow();
  });
});

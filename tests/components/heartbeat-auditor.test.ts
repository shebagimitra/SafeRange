// C6 Heartbeat Auditor unit tests. Derived from build guide section 6 (C6) and contracts 3 (shift), 4 (heartbeat), 9 (waiver) only.
//
// Rules assumed where the card is silent (the implementation must follow them):
//  - auditDateIso is a calendar date YYYY-MM-DD (the HeartbeatRecord.dateIso format).
//  - A step is "missing" when completedAtIso === null. Waivers never clear a missing step (C4/C5 own waiver logic).
//  - lateMinutes (per shift) = max over completed steps of Math.max(0, Math.floor((completedAt - scheduledAt) / 60000)).
//    Whole minutes, rounded DOWN; 0 when no step is completed or every step finished early / exactly on time.
//  - activeWaiverCount = number of waivers listed under waiversByShift[shiftId] with status 'APPROVED' and
//    expiresAtIso strictly later than `${auditDateIso}T00:00:00Z`. A shift with no key counts 0.
//  - maxSensorReading = max non-null sensorValue (null if none). sensorUpperLimit = sensorUpperLimits[assetId] ?? null.
//  - Errors: SafeRangeError('C6', 'validate', code) with codes INPUT_INVALID, AUDIT_DATE_INVALID, SHIFTS_INVALID,
//    WAIVERS_INVALID, SENSOR_LIMITS_INVALID.
import { describe, expect, it } from 'vitest';
import { runHeartbeatAudit } from '../../src/components/heartbeat-auditor/index';
import { HeartbeatRecordSchema } from '../../src/contracts/heartbeat';
import { SafeRangeError } from '../../src/shared/errors';
import shiftFixture from '../fixtures/shift.fixture.json';
import waiverFixture from '../fixtures/waiver.fixture.json';

const ASSET = 'FIXTURE:ASSET-RB-01';
const DATE = '2026-12-20';

type Obj = Record<string, unknown>;

interface Input {
  shifts: unknown;
  waiversByShift: unknown;
  sensorUpperLimits: Record<string, number | null>;
  auditDateIso: string;
}

function step(order: number, overrides: Obj = {}): Obj {
  return {
    stepId: `step-${order}`,
    order,
    completedAtIso: `2026-12-20T0${order}:00:00Z`,
    operatorId: 'FIXTURE:op-1',
    sensorValue: null,
    scheduledAtIso: `2026-12-20T0${order}:00:00Z`,
    ...overrides,
  };
}

function missingStep(order: number, overrides: Obj = {}): Obj {
  return step(order, { completedAtIso: null, operatorId: null, sensorValue: null, ...overrides });
}

function shift(shiftId: string, steps: Obj[], overrides: Obj = {}): Obj {
  return {
    shiftId,
    batchName: 'FIXTURE:Batch',
    assetId: ASSET,
    sopId: 'FIXTURE:SOP-403',
    sopVersionUsed: '2.1',
    stage: 'ACTIVE',
    steps,
    ...overrides,
  };
}

function waiver(shiftId: string, overrides: Obj = {}): Obj {
  return { ...waiverFixture, shiftId, ...overrides };
}

function input(overrides: Partial<Input> = {}): Input {
  return { shifts: [], waiversByShift: {}, sensorUpperLimits: {}, auditDateIso: DATE, ...overrides };
}

function run(overrides: Partial<Input> = {}): ReturnType<typeof runHeartbeatAudit> {
  return runHeartbeatAudit(input(overrides));
}

function firstHeartbeat(overrides: Partial<Input>): ReturnType<typeof runHeartbeatAudit>['heartbeats'][number] {
  const heartbeat = run(overrides).heartbeats[0];
  if (heartbeat === undefined) throw new Error('expected at least one heartbeat');
  return heartbeat;
}

function expectC6Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C6:${step}\\] ${code}:`));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function firstLine(markdown: string): string {
  return markdown.split('\n').find((line) => line.trim().length > 0) ?? '';
}

describe('C6 runHeartbeatAudit: all steps complete on time', () => {
  const s = shift('FIXTURE:SHIFT-OK', [step(1), step(2)]);

  it('returns auditStatus OK, an empty carryover list, and no banner', () => {
    const result = run({ shifts: [s] });
    expect(result.heartbeats).toHaveLength(1);
    expect(result.heartbeats[0]?.auditStatus).toBe('OK');
    expect(result.heartbeats[0]?.missingStepIds).toEqual([]);
    expect(result.heartbeats[0]?.lateMinutes).toBe(0);
    expect(result.carryovers).toEqual([]);
    expect(result.reportMarkdown).not.toContain('AUDIT EXCEPTION');
  });

  it('stamps dateIso, shiftId and assetId on the heartbeat and produces a schema-valid record', () => {
    const heartbeat = firstHeartbeat({ shifts: [s] });
    expect(heartbeat.dateIso).toBe(DATE);
    expect(heartbeat.shiftId).toBe('FIXTURE:SHIFT-OK');
    expect(heartbeat.assetId).toBe(ASSET);
    expect(() => HeartbeatRecordSchema.parse(heartbeat)).not.toThrow();
  });

  it('mentions the shift and the audit date in the report', () => {
    const { reportMarkdown } = run({ shifts: [s] });
    expect(reportMarkdown).toContain('FIXTURE:SHIFT-OK');
    expect(reportMarkdown).toContain(DATE);
  });

  it('treats a shift with zero steps as OK with lateMinutes 0', () => {
    const heartbeat = firstHeartbeat({ shifts: [shift('FIXTURE:SHIFT-EMPTY', [])] });
    expect(heartbeat.auditStatus).toBe('OK');
    expect(heartbeat.lateMinutes).toBe(0);
    expect(heartbeat.maxSensorReading).toBeNull();
  });

  it('keeps a late-but-complete shift OK (lateness alone is not an exception)', () => {
    const late = shift('FIXTURE:SHIFT-LATE', [step(1, { scheduledAtIso: '2026-12-20T01:00:00Z', completedAtIso: '2026-12-20T03:00:00Z' })]);
    const result = run({ shifts: [late] });
    expect(result.heartbeats[0]?.auditStatus).toBe('OK');
    expect(result.heartbeats[0]?.lateMinutes).toBe(120);
    expect(result.carryovers).toEqual([]);
    expect(result.reportMarkdown).not.toContain('AUDIT EXCEPTION');
  });
});

describe('C6 runHeartbeatAudit: missing step', () => {
  it('returns EXCEPTION, a banner on the first non-empty line, and a matching carryover (shift fixture)', () => {
    const result = run({ shifts: [shiftFixture], waiversByShift: {}, sensorUpperLimits: { [ASSET]: 100 } });
    expect(result.heartbeats).toHaveLength(1);
    expect(result.heartbeats[0]).toEqual({
      dateIso: DATE,
      shiftId: 'FIXTURE:SHIFT-403',
      assetId: ASSET,
      lateMinutes: 10,
      missingStepIds: ['step-2'],
      maxSensorReading: 72.5,
      sensorUpperLimit: 100,
      activeWaiverCount: 0,
      auditStatus: 'EXCEPTION',
    });
    expect(result.carryovers).toEqual([{ shiftId: 'FIXTURE:SHIFT-403', assetId: ASSET, missingStepIds: ['step-2'] }]);
    expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
    expect(result.reportMarkdown.indexOf('AUDIT EXCEPTION')).toBeLessThan(result.reportMarkdown.indexOf('FIXTURE:SHIFT-403'));
  });

  it('lists every missing step id in order', () => {
    const s = shift('FIXTURE:SHIFT-M', [step(1), missingStep(2), step(3), missingStep(4)]);
    const result = run({ shifts: [s] });
    expect(result.heartbeats[0]?.missingStepIds).toEqual(['step-2', 'step-4']);
    expect(result.carryovers).toEqual([{ shiftId: 'FIXTURE:SHIFT-M', assetId: ASSET, missingStepIds: ['step-2', 'step-4'] }]);
  });

  it('produces a schema-valid heartbeat for an EXCEPTION shift', () => {
    const heartbeat = firstHeartbeat({ shifts: [shiftFixture] });
    expect(() => HeartbeatRecordSchema.parse(heartbeat)).not.toThrow();
  });

  it('does not let an approved waiver clear a missing step', () => {
    const result = run({ shifts: [shiftFixture], waiversByShift: { 'FIXTURE:SHIFT-403': [waiverFixture] } });
    expect(result.heartbeats[0]?.auditStatus).toBe('EXCEPTION');
    expect(result.heartbeats[0]?.missingStepIds).toEqual(['step-2']);
    expect(result.heartbeats[0]?.activeWaiverCount).toBe(1);
    expect(result.carryovers).toHaveLength(1);
  });
});

describe('C6 runHeartbeatAudit: empty shifts', () => {
  it('returns empty heartbeats, empty carryovers, and a valid no-active-shifts report', () => {
    const result = run({ shifts: [] });
    expect(result.heartbeats).toEqual([]);
    expect(result.carryovers).toEqual([]);
    expect(result.reportMarkdown.length).toBeGreaterThan(0);
    expect(result.reportMarkdown).toMatch(/no active shifts/i);
    expect(result.reportMarkdown).toContain(DATE);
    expect(result.reportMarkdown).not.toContain('AUDIT EXCEPTION');
  });
});

describe('C6 runHeartbeatAudit: lateMinutes', () => {
  function lateBy(seconds: number): number {
    const scheduled = Date.UTC(2026, 11, 20, 6, 0, 0);
    const completed = new Date(scheduled + seconds * 1000).toISOString().replace('.000Z', 'Z');
    const s = shift('FIXTURE:SHIFT-L', [step(1, { scheduledAtIso: '2026-12-20T06:00:00Z', completedAtIso: completed })]);
    return firstHeartbeat({ shifts: [s] }).lateMinutes;
  }

  it('is 0 for early completion (completedAtIso < scheduledAtIso), never negative', () => {
    expect(lateBy(-1)).toBe(0);
    expect(lateBy(-3600)).toBe(0);
    expect(lateBy(-86_400)).toBe(0);
  });

  it('is 0 for exact-time completion', () => {
    expect(lateBy(0)).toBe(0);
  });

  it('rounds DOWN to whole minutes (floor)', () => {
    expect(lateBy(59)).toBe(0);
    expect(lateBy(60)).toBe(1);
    expect(lateBy(61)).toBe(1);
    expect(lateBy(119)).toBe(1);
    expect(lateBy(120)).toBe(2);
    expect(lateBy(600)).toBe(10);
  });

  it('takes the maximum across steps after clamping each step at 0', () => {
    const s = shift('FIXTURE:SHIFT-MAX', [
      step(1, { scheduledAtIso: '2026-12-20T06:00:00Z', completedAtIso: '2026-12-20T05:00:00Z' }),
      step(2, { scheduledAtIso: '2026-12-20T07:00:00Z', completedAtIso: '2026-12-20T07:05:00Z' }),
      step(3, { scheduledAtIso: '2026-12-20T08:00:00Z', completedAtIso: '2026-12-20T08:02:00Z' }),
    ]);
    expect(firstHeartbeat({ shifts: [s] }).lateMinutes).toBe(5);
  });

  it('ignores uncompleted steps when computing lateness', () => {
    const s = shift('FIXTURE:SHIFT-MISS', [missingStep(1, { scheduledAtIso: '2020-01-01T00:00:00Z' })]);
    expect(firstHeartbeat({ shifts: [s] }).lateMinutes).toBe(0);
  });
});

describe('C6 runHeartbeatAudit: all steps missing', () => {
  it('flags every step, carries every step over, and shows the banner', () => {
    const s = shift('FIXTURE:SHIFT-ALL', [missingStep(1), missingStep(2), missingStep(3)]);
    const result = run({ shifts: [s] });
    expect(result.heartbeats[0]?.missingStepIds).toEqual(['step-1', 'step-2', 'step-3']);
    expect(result.heartbeats[0]?.auditStatus).toBe('EXCEPTION');
    expect(result.heartbeats[0]?.lateMinutes).toBe(0);
    expect(result.carryovers).toEqual([{ shiftId: 'FIXTURE:SHIFT-ALL', assetId: ASSET, missingStepIds: ['step-1', 'step-2', 'step-3'] }]);
    expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
  });
});

describe('C6 runHeartbeatAudit: sensor readings', () => {
  it('handles all-null sensor readings: maxSensorReading is null', () => {
    const s = shift('FIXTURE:SHIFT-S', [step(1, { sensorValue: null }), step(2, { sensorValue: null })]);
    const heartbeat = firstHeartbeat({ shifts: [s], sensorUpperLimits: { [ASSET]: 100 } });
    expect(heartbeat.maxSensorReading).toBeNull();
    expect(heartbeat.sensorUpperLimit).toBe(100);
    expect(heartbeat.auditStatus).toBe('OK');
  });

  it('takes the maximum of non-null readings, including 0 and negatives', () => {
    const mixed = shift('FIXTURE:SHIFT-S1', [step(1, { sensorValue: 12 }), step(2, { sensorValue: null }), step(3, { sensorValue: 80.5 })]);
    expect(firstHeartbeat({ shifts: [mixed] }).maxSensorReading).toBe(80.5);
    const zero = shift('FIXTURE:SHIFT-S2', [step(1, { sensorValue: 0 }), step(2, { sensorValue: null })]);
    expect(firstHeartbeat({ shifts: [zero] }).maxSensorReading).toBe(0);
    const negative = shift('FIXTURE:SHIFT-S3', [step(1, { sensorValue: -5 }), step(2, { sensorValue: -3 })]);
    expect(firstHeartbeat({ shifts: [negative] }).maxSensorReading).toBe(-3);
  });

  it('uses null for sensorUpperLimit when the asset has no entry or a null entry', () => {
    const s = shift('FIXTURE:SHIFT-S4', [step(1, { sensorValue: 10 })]);
    expect(firstHeartbeat({ shifts: [s], sensorUpperLimits: {} }).sensorUpperLimit).toBeNull();
    expect(firstHeartbeat({ shifts: [s], sensorUpperLimits: { [ASSET]: null } }).sensorUpperLimit).toBeNull();
    expect(firstHeartbeat({ shifts: [s], sensorUpperLimits: { 'FIXTURE:OTHER': 5 } }).sensorUpperLimit).toBeNull();
  });
});

describe('C6 runHeartbeatAudit: activeWaiverCount', () => {
  const s = shift('FIXTURE:SHIFT-403', [step(1)]);

  it('counts an APPROVED waiver that expires after the start of the audit date (waiver fixture)', () => {
    const heartbeat = firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': [waiverFixture] } });
    expect(heartbeat.activeWaiverCount).toBe(1);
  });

  it('is 0 when the shift has no entry in waiversByShift or an empty list', () => {
    expect(firstHeartbeat({ shifts: [s], waiversByShift: {} }).activeWaiverCount).toBe(0);
    expect(firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': [] } }).activeWaiverCount).toBe(0);
  });

  it('does not count waivers filed under a different shift key', () => {
    const heartbeat = firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-OTHER': [waiver('FIXTURE:SHIFT-OTHER')] } });
    expect(heartbeat.activeWaiverCount).toBe(0);
  });

  it.each(['PENDING', 'REJECTED', 'EXPIRED'])('does not count a %s waiver', (status) => {
    const w = waiver('FIXTURE:SHIFT-403', { status, approvedBy: null, expiresAtIso: null });
    expect(firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': [w] } }).activeWaiverCount).toBe(0);
  });

  it('does not count an APPROVED waiver that expired before the audit date started', () => {
    const w = waiver('FIXTURE:SHIFT-403', { createdAtIso: '2026-12-18T08:00:00Z', expiresAtIso: '2026-12-19T20:00:00Z' });
    expect(firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': [w] } }).activeWaiverCount).toBe(0);
  });

  it('boundary: expiresAtIso exactly at audit-date 00:00:00Z is not counted; one second later is', () => {
    const atStart = waiver('FIXTURE:SHIFT-403', { createdAtIso: '2026-12-19T08:00:00Z', expiresAtIso: '2026-12-20T00:00:00Z' });
    const afterStart = waiver('FIXTURE:SHIFT-403', { createdAtIso: '2026-12-19T08:00:00Z', expiresAtIso: '2026-12-20T00:00:01Z' });
    expect(firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': [atStart] } }).activeWaiverCount).toBe(0);
    expect(firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': [afterStart] } }).activeWaiverCount).toBe(1);
  });

  it('sums multiple qualifying waivers and skips the non-qualifying ones in the same list', () => {
    const list = [
      waiver('FIXTURE:SHIFT-403', { waiverId: 'FIXTURE:WVR-A' }),
      waiver('FIXTURE:SHIFT-403', { waiverId: 'FIXTURE:WVR-B', stepId: 'step-1' }),
      waiver('FIXTURE:SHIFT-403', { waiverId: 'FIXTURE:WVR-C', status: 'PENDING', approvedBy: null, expiresAtIso: null }),
      waiver('FIXTURE:SHIFT-403', { waiverId: 'FIXTURE:WVR-D', createdAtIso: '2026-12-10T08:00:00Z', expiresAtIso: '2026-12-11T08:00:00Z' }),
    ];
    expect(firstHeartbeat({ shifts: [s], waiversByShift: { 'FIXTURE:SHIFT-403': list } }).activeWaiverCount).toBe(2);
  });
});

describe('C6 runHeartbeatAudit: multiple shifts, mixed statuses', () => {
  const ok = shift('FIXTURE:SHIFT-A', [step(1), step(2)]);
  const bad = shift('FIXTURE:SHIFT-B', [step(1), missingStep(2)], { assetId: 'FIXTURE:ASSET-B' });
  const worse = shift('FIXTURE:SHIFT-C', [missingStep(1), missingStep(2)]);

  it('keeps one heartbeat per shift in input order and carries over only the failing shifts', () => {
    const result = run({ shifts: [ok, bad, worse] });
    expect(result.heartbeats.map((h) => [h.shiftId, h.auditStatus])).toEqual([
      ['FIXTURE:SHIFT-A', 'OK'],
      ['FIXTURE:SHIFT-B', 'EXCEPTION'],
      ['FIXTURE:SHIFT-C', 'EXCEPTION'],
    ]);
    expect(result.carryovers).toEqual([
      { shiftId: 'FIXTURE:SHIFT-B', assetId: 'FIXTURE:ASSET-B', missingStepIds: ['step-2'] },
      { shiftId: 'FIXTURE:SHIFT-C', assetId: ASSET, missingStepIds: ['step-1', 'step-2'] },
    ]);
    expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
  });

  it('shows the banner when only the last shift is an exception, and mentions every shift', () => {
    const result = run({ shifts: [ok, ok2(), bad] });
    expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
    for (const id of ['FIXTURE:SHIFT-A', 'FIXTURE:SHIFT-A2', 'FIXTURE:SHIFT-B']) expect(result.reportMarkdown).toContain(id);
  });

  it('shows no banner when every shift is OK', () => {
    expect(run({ shifts: [ok, ok2()] }).reportMarkdown).not.toContain('AUDIT EXCEPTION');
  });

  function ok2(): Obj {
    return shift('FIXTURE:SHIFT-A2', [step(1)]);
  }
});

describe('C6 runHeartbeatAudit: report wording', () => {
  const scenarios: Record<string, Partial<Input>> = {
    empty: { shifts: [] },
    ok: { shifts: [shift('FIXTURE:SHIFT-OK', [step(1)])] },
    exception: { shifts: [shiftFixture], waiversByShift: { 'FIXTURE:SHIFT-403': [waiverFixture] } },
    allMissing: { shifts: [shift('FIXTURE:SHIFT-ALL', [missingStep(1)])] },
  };

  it.each(Object.keys(scenarios))('never contains "immutable" and says "versioned and auditable" (%s)', (name) => {
    const { reportMarkdown } = run(scenarios[name]);
    expect(reportMarkdown).not.toMatch(/immutable/i);
    expect(reportMarkdown).toContain('versioned and auditable');
  });
});

describe('C6 runHeartbeatAudit: input safety', () => {
  it('does not mutate frozen inputs and is deterministic', () => {
    const shifts = deepFreeze([structuredClone(shiftFixture), shift('FIXTURE:SHIFT-OK', [step(1)])]);
    const waiversByShift = deepFreeze({ 'FIXTURE:SHIFT-403': [structuredClone(waiverFixture)] });
    const sensorUpperLimits = deepFreeze({ [ASSET]: 100 });
    const args = { shifts, waiversByShift, sensorUpperLimits, auditDateIso: DATE };
    const first = runHeartbeatAudit(args);
    const second = runHeartbeatAudit(args);
    expect(second).toEqual(first);
  });

  it('returns carryover arrays that do not alias the heartbeat missingStepIds arrays', () => {
    const result = run({ shifts: [shiftFixture] });
    expect(result.carryovers[0]?.missingStepIds).not.toBe(result.heartbeats[0]?.missingStepIds);
  });
});

describe('C6 runHeartbeatAudit: invalid input', () => {
  it.each(['', 'yesterday', '2026-13-01', '2026-02-30', '2026/12/20', '2026-12-20T00:00:00Z', ' 2026-12-20'])(
    'throws [C6:validate] AUDIT_DATE_INVALID for auditDateIso %j',
    (auditDateIso) => {
      expectC6Error(() => run({ auditDateIso }), 'validate', 'AUDIT_DATE_INVALID');
    },
  );

  it.each([null, undefined, 20261220, {}, []])('throws AUDIT_DATE_INVALID for non-string auditDateIso %j', (auditDateIso) => {
    expectC6Error(() => run({ auditDateIso: auditDateIso as unknown as string }), 'validate', 'AUDIT_DATE_INVALID');
  });

  it.each([null, undefined, 'x', 1, {}])('throws [C6:validate] SHIFTS_INVALID when shifts is %j (not an array)', (shifts) => {
    expectC6Error(() => run({ shifts }), 'validate', 'SHIFTS_INVALID');
  });

  it('throws SHIFTS_INVALID for a malformed shift record', () => {
    expectC6Error(() => run({ shifts: [{ shiftId: 'FIXTURE:X' }] }), 'validate', 'SHIFTS_INVALID');
    expectC6Error(() => run({ shifts: [shift('FIXTURE:X', [step(1, { completedAtIso: 'not-a-date' })])] }), 'validate', 'SHIFTS_INVALID');
    expectC6Error(() => run({ shifts: [shift('FIXTURE:X', [step(1), step(1)])] }), 'validate', 'SHIFTS_INVALID');
  });

  it.each([null, undefined, 'x', 1, []])('throws [C6:validate] WAIVERS_INVALID when waiversByShift is %j', (waiversByShift) => {
    expectC6Error(() => run({ waiversByShift }), 'validate', 'WAIVERS_INVALID');
  });

  it('throws WAIVERS_INVALID for a non-array entry or a malformed waiver record', () => {
    expectC6Error(() => run({ waiversByShift: { 'FIXTURE:SHIFT-403': 'nope' } }), 'validate', 'WAIVERS_INVALID');
    expectC6Error(() => run({ waiversByShift: { 'FIXTURE:SHIFT-403': [{ waiverId: 'FIXTURE:W' }] } }), 'validate', 'WAIVERS_INVALID');
    expectC6Error(
      () => run({ waiversByShift: { 'FIXTURE:SHIFT-403': [waiver('FIXTURE:SHIFT-403', { approvedBy: 'FIXTURE:op-1' })] } }),
      'validate',
      'WAIVERS_INVALID',
    );
  });

  it('throws SENSOR_LIMITS_INVALID when sensorUpperLimits is not a record of number | null', () => {
    for (const bad of [null, undefined, [], 'x', { [ASSET]: '100' }, { [ASSET]: undefined }]) {
      expectC6Error(() => run({ sensorUpperLimits: bad as unknown as Record<string, number | null> }), 'validate', 'SENSOR_LIMITS_INVALID');
    }
  });

  it('throws INPUT_INVALID when the whole input is not an object', () => {
    for (const bad of [null, undefined, 'x', 1, []]) {
      expectC6Error(() => runHeartbeatAudit(bad as unknown as Input), 'validate', 'INPUT_INVALID');
    }
  });
});

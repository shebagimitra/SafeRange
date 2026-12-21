// C6 Heartbeat Auditor adversarial and property-based tests (fast-check). Derived from build guide section 6 (C6)
// and contracts 3 (shift), 4 (heartbeat), 9 (waiver) only. These stay permanently in tests/adversarial/.
//
// Rules assumed (same as tests/components/heartbeat-auditor.test.ts):
//  - lateMinutes = max over completed steps of Math.max(0, Math.floor((completedAt - scheduledAt) / 60000)).
//  - activeWaiverCount = APPROVED waivers under waiversByShift[shiftId] with expiresAtIso > `${auditDateIso}T00:00:00Z`.
//  - missing step = completedAtIso === null. auditDateIso is YYYY-MM-DD.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { runHeartbeatAudit } from '../../src/components/heartbeat-auditor/index';
import { HeartbeatRecordSchema } from '../../src/contracts/heartbeat';
import { SafeRangeError } from '../../src/shared/errors';

const ASSET = 'FIXTURE:ASSET-ADV';
const DATE = '2026-12-20';
const BASE_MS = Date.UTC(2026, 11, 20, 6, 0, 0);

type Obj = Record<string, unknown>;

interface Input {
  shifts: unknown;
  waiversByShift: unknown;
  sensorUpperLimits: Record<string, number | null>;
  auditDateIso: string;
}

function iso(offsetSeconds: number): string {
  return new Date(BASE_MS + offsetSeconds * 1000).toISOString().replace('.000Z', 'Z');
}

interface StepSpec {
  scheduledOffset: number;
  /** null = missing; otherwise completion offset relative to the scheduled time, in seconds. */
  completedDelta: number | null;
  sensorValue: number | null;
}

function buildStep(spec: StepSpec, index: number): Obj {
  const delta = spec.completedDelta;
  const completed = delta !== null;
  return {
    stepId: `step-${index + 1}`,
    order: index + 1,
    completedAtIso: delta !== null ? iso(spec.scheduledOffset + delta) : null,
    operatorId: completed ? 'FIXTURE:op-adv' : null,
    sensorValue: spec.sensorValue,
    scheduledAtIso: iso(spec.scheduledOffset),
  };
}

function buildShift(shiftId: string, specs: readonly StepSpec[], assetId: string = ASSET): Obj {
  return {
    shiftId,
    batchName: 'FIXTURE:Adversarial batch',
    assetId,
    sopId: 'FIXTURE:SOP-ADV',
    sopVersionUsed: '1.0',
    stage: 'ACTIVE',
    steps: specs.map(buildStep),
  };
}

function waiver(shiftId: string, waiverId: string, overrides: Obj = {}): Obj {
  return {
    waiverId,
    shiftId,
    stepId: 'step-1',
    requestedBy: 'FIXTURE:op-adv',
    approvedBy: 'FIXTURE:safety-adv',
    reason: 'FIXTURE:Adversarial waiver reason text',
    createdAtIso: '2026-12-19T08:00:00Z',
    expiresAtIso: '2026-12-20T14:00:00Z',
    status: 'APPROVED',
    ...overrides,
  };
}

function input(overrides: Partial<Input> = {}): Input {
  return { shifts: [], waiversByShift: {}, sensorUpperLimits: {}, auditDateIso: DATE, ...overrides };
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

// ---- arbitraries -------------------------------------------------------------------------------------------------
const stepSpecArb = fc.record({
  scheduledOffset: fc.integer({ min: 0, max: 20_000 }),
  completedDelta: fc.option(fc.integer({ min: -86_400, max: 86_400 }), { nil: null }),
  sensorValue: fc.option(fc.integer({ min: -500, max: 500 }), { nil: null }),
});
// Each shift gets a unique id so heartbeats can be matched positionally and by id.
const shiftSpecsArb = fc.array(fc.array(stepSpecArb, { minLength: 0, maxLength: 6 }), { minLength: 0, maxLength: 5 });
const garbageArb = fc.oneof(fc.constant(null), fc.constant(undefined), fc.integer(), fc.string(), fc.boolean(), fc.constant({ error: 'upstream timeout' }));

function shiftsFrom(specs: readonly (readonly StepSpec[])[]): Obj[] {
  return specs.map((steps, index) => buildShift(`FIXTURE:SHIFT-${index}`, steps));
}

/** Independent oracle for the card's per-shift rules. */
function oracle(steps: readonly StepSpec[]): { late: number; missing: string[]; maxSensor: number | null } {
  let late = 0;
  const missing: string[] = [];
  let maxSensor: number | null = null;
  steps.forEach((spec, index) => {
    if (spec.completedDelta === null) missing.push(`step-${index + 1}`);
    else late = Math.max(late, Math.max(0, Math.floor(spec.completedDelta / 60)));
    if (spec.sensorValue !== null) maxSensor = maxSensor === null ? spec.sensorValue : Math.max(maxSensor, spec.sensorValue);
  });
  return { late, missing, maxSensor };
}

describe('C6 adversarial: the five card scenarios', () => {
  it('(1) early completion yields lateMinutes 0, never negative', () => {
    const early = buildShift('FIXTURE:SHIFT-EARLY', [
      { scheduledOffset: 3600, completedDelta: -1, sensorValue: null },
      { scheduledOffset: 7200, completedDelta: -7200, sensorValue: null },
    ]);
    const result = runHeartbeatAudit(input({ shifts: [early] }));
    expect(result.heartbeats[0]?.lateMinutes).toBe(0);
    expect(Object.is(result.heartbeats[0]?.lateMinutes, -0)).toBe(false);
    expect(result.heartbeats[0]?.auditStatus).toBe('OK');
  });

  it('(2) all steps missing: every step is listed, EXCEPTION, banner first, one carryover', () => {
    const specs: StepSpec[] = [0, 1, 2, 3, 4].map((n) => ({ scheduledOffset: n * 600, completedDelta: null, sensorValue: null }));
    const result = runHeartbeatAudit(input({ shifts: [buildShift('FIXTURE:SHIFT-NONE', specs)] }));
    expect(result.heartbeats[0]?.missingStepIds).toEqual(['step-1', 'step-2', 'step-3', 'step-4', 'step-5']);
    expect(result.heartbeats[0]?.auditStatus).toBe('EXCEPTION');
    expect(result.heartbeats[0]?.lateMinutes).toBe(0);
    expect(result.heartbeats[0]?.maxSensorReading).toBeNull();
    expect(result.carryovers).toEqual([
      { shiftId: 'FIXTURE:SHIFT-NONE', assetId: ASSET, missingStepIds: ['step-1', 'step-2', 'step-3', 'step-4', 'step-5'] },
    ]);
    expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
  });

  it('(3) report text never contains "immutable" in any case and uses "versioned and auditable"', () => {
    fc.assert(
      fc.property(shiftSpecsArb, (specs) => {
        const { reportMarkdown } = runHeartbeatAudit(input({ shifts: shiftsFrom(specs) }));
        expect(reportMarkdown).not.toMatch(/immutable/i);
        expect(reportMarkdown).toContain('versioned and auditable');
      }),
    );
  });

  it('(4) null sensor readings and null/missing limits are handled cleanly', () => {
    const s = buildShift('FIXTURE:SHIFT-NULLS', [
      { scheduledOffset: 0, completedDelta: 0, sensorValue: null },
      { scheduledOffset: 600, completedDelta: 0, sensorValue: null },
    ]);
    const nullLimit = runHeartbeatAudit(input({ shifts: [s], sensorUpperLimits: { [ASSET]: null } }));
    expect(nullLimit.heartbeats[0]?.maxSensorReading).toBeNull();
    expect(nullLimit.heartbeats[0]?.sensorUpperLimit).toBeNull();
    expect(nullLimit.heartbeats[0]?.auditStatus).toBe('OK');
    const noLimit = runHeartbeatAudit(input({ shifts: [s], sensorUpperLimits: {} }));
    expect(noLimit.heartbeats[0]?.sensorUpperLimit).toBeNull();
    expect(() => HeartbeatRecordSchema.parse(noLimit.heartbeats[0])).not.toThrow();
  });

  it('(5) mixed OK/EXCEPTION shifts keep their own status, order, and carryovers', () => {
    const okSpec: StepSpec[] = [{ scheduledOffset: 0, completedDelta: 0, sensorValue: 10 }];
    const badSpec: StepSpec[] = [
      { scheduledOffset: 0, completedDelta: 0, sensorValue: 10 },
      { scheduledOffset: 600, completedDelta: null, sensorValue: null },
    ];
    const shifts = [
      buildShift('FIXTURE:SHIFT-1', okSpec),
      buildShift('FIXTURE:SHIFT-2', badSpec),
      buildShift('FIXTURE:SHIFT-3', okSpec),
      buildShift('FIXTURE:SHIFT-4', badSpec),
      buildShift('FIXTURE:SHIFT-5', okSpec),
    ];
    const result = runHeartbeatAudit(input({ shifts }));
    expect(result.heartbeats.map((h) => h.auditStatus)).toEqual(['OK', 'EXCEPTION', 'OK', 'EXCEPTION', 'OK']);
    expect(result.carryovers.map((c) => c.shiftId)).toEqual(['FIXTURE:SHIFT-2', 'FIXTURE:SHIFT-4']);
    expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
  });
});

describe('C6 adversarial: boundaries', () => {
  function lateFor(deltaSeconds: number): number {
    const s = buildShift('FIXTURE:SHIFT-B', [{ scheduledOffset: 0, completedDelta: deltaSeconds, sensorValue: null }]);
    return runHeartbeatAudit(input({ shifts: [s] })).heartbeats[0]?.lateMinutes ?? Number.NaN;
  }

  it('floors seconds to whole minutes at every minute boundary', () => {
    expect(lateFor(59)).toBe(0);
    expect(lateFor(60)).toBe(1);
    expect(lateFor(119)).toBe(1);
    expect(lateFor(3599)).toBe(59);
    expect(lateFor(3600)).toBe(60);
    expect(lateFor(86_400)).toBe(1440);
  });

  it('handles a leap-day audit date and a year-end audit date', () => {
    for (const auditDateIso of ['2028-02-29', '2026-12-31', '2026-01-01']) {
      const result = runHeartbeatAudit(input({ auditDateIso }));
      expect(result.reportMarkdown).toContain(auditDateIso);
    }
  });

  it('counts waivers independently per shift', () => {
    const specs: StepSpec[] = [{ scheduledOffset: 0, completedDelta: 0, sensorValue: null }];
    const shifts = [buildShift('FIXTURE:SHIFT-W1', specs), buildShift('FIXTURE:SHIFT-W2', specs), buildShift('FIXTURE:SHIFT-W3', specs)];
    const waiversByShift = {
      'FIXTURE:SHIFT-W1': [waiver('FIXTURE:SHIFT-W1', 'FIXTURE:W-1'), waiver('FIXTURE:SHIFT-W1', 'FIXTURE:W-2')],
      'FIXTURE:SHIFT-W2': [waiver('FIXTURE:SHIFT-W2', 'FIXTURE:W-3', { status: 'REJECTED', approvedBy: null, expiresAtIso: null })],
    };
    const counts = runHeartbeatAudit(input({ shifts, waiversByShift })).heartbeats.map((h) => h.activeWaiverCount);
    expect(counts).toEqual([2, 0, 0]);
  });
});

describe('C6 adversarial: properties', () => {
  it('lateMinutes is a non-negative integer for any completion times, and matches the floor oracle', () => {
    fc.assert(
      fc.property(shiftSpecsArb, (specs) => {
        const result = runHeartbeatAudit(input({ shifts: shiftsFrom(specs) }));
        expect(result.heartbeats).toHaveLength(specs.length);
        result.heartbeats.forEach((heartbeat, index) => {
          expect(heartbeat.lateMinutes).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(heartbeat.lateMinutes)).toBe(true);
          expect(heartbeat.lateMinutes).toBe(oracle(specs[index] ?? []).late);
        });
      }),
    );
  });

  it('missingStepIds.length > 0 implies auditStatus EXCEPTION (and OK otherwise), with a matching carryover and banner', () => {
    fc.assert(
      fc.property(shiftSpecsArb, (specs) => {
        const result = runHeartbeatAudit(input({ shifts: shiftsFrom(specs) }));
        result.heartbeats.forEach((heartbeat, index) => {
          const expectedMissing = oracle(specs[index] ?? []).missing;
          expect(heartbeat.missingStepIds).toEqual(expectedMissing);
          if (heartbeat.missingStepIds.length > 0) expect(heartbeat.auditStatus).toBe('EXCEPTION');
          else expect(heartbeat.auditStatus).toBe('OK');
          expect(() => HeartbeatRecordSchema.parse(heartbeat)).not.toThrow();
        });
        const failing = result.heartbeats.filter((h) => h.missingStepIds.length > 0);
        expect(result.carryovers.map((c) => c.shiftId)).toEqual(failing.map((h) => h.shiftId));
        expect(result.carryovers.map((c) => c.missingStepIds)).toEqual(failing.map((h) => h.missingStepIds));
        expect(result.reportMarkdown.includes('AUDIT EXCEPTION')).toBe(failing.length > 0);
        if (failing.length > 0) expect(firstLine(result.reportMarkdown)).toContain('AUDIT EXCEPTION');
      }),
    );
  });

  it('maxSensorReading equals the maximum non-null reading, or null when there is none', () => {
    fc.assert(
      fc.property(shiftSpecsArb, (specs) => {
        const result = runHeartbeatAudit(input({ shifts: shiftsFrom(specs) }));
        result.heartbeats.forEach((heartbeat, index) => {
          expect(heartbeat.maxSensorReading).toBe(oracle(specs[index] ?? []).maxSensor);
        });
      }),
    );
  });

  it('never mutates its inputs (deep-frozen inputs and a deep-equal snapshot)', () => {
    fc.assert(
      fc.property(shiftSpecsArb, fc.integer({ min: 0, max: 3 }), (specs, waiverCount) => {
        const shifts = shiftsFrom(specs);
        const waiversByShift: Record<string, unknown[]> = {};
        for (const s of shifts) {
          const id = s['shiftId'] as string;
          waiversByShift[id] = Array.from({ length: waiverCount }, (_unused, n) => waiver(id, `FIXTURE:W-${id}-${n}`));
        }
        const sensorUpperLimits = { [ASSET]: 100 };
        const snapshot = structuredClone({ shifts, waiversByShift, sensorUpperLimits });
        const frozen = deepFreeze({ shifts, waiversByShift, sensorUpperLimits });
        const first = runHeartbeatAudit({ ...frozen, auditDateIso: DATE });
        const second = runHeartbeatAudit({ ...frozen, auditDateIso: DATE });
        expect({ shifts, waiversByShift, sensorUpperLimits }).toEqual(snapshot);
        expect(second).toEqual(first);
        expect(first.heartbeats.every((h) => h.activeWaiverCount === waiverCount)).toBe(true);
      }),
    );
  });
});

describe('C6 adversarial: malformed input', () => {
  const validDate = fc.constantFrom('2026-12-20', '2026-01-01');

  it('throws [C6:validate] AUDIT_DATE_INVALID for arbitrary non-date strings', () => {
    fc.assert(
      fc.property(
        fc.string().filter((value) => !/^\d{4}-\d{2}-\d{2}$/.test(value)),
        (auditDateIso) => {
          expectC6Error(() => runHeartbeatAudit(input({ auditDateIso })), 'validate', 'AUDIT_DATE_INVALID');
        },
      ),
    );
  });

  it('throws AUDIT_DATE_INVALID for impossible calendar dates', () => {
    for (const auditDateIso of ['2026-00-10', '2026-13-10', '2026-02-29', '2026-04-31', '2026-12-32', '0000-00-00']) {
      expectC6Error(() => runHeartbeatAudit(input({ auditDateIso })), 'validate', 'AUDIT_DATE_INVALID');
    }
  });

  it('throws SHIFTS_INVALID for any non-array shifts value, even with a valid date', () => {
    fc.assert(
      fc.property(garbageArb, validDate, (shifts, auditDateIso) => {
        expectC6Error(() => runHeartbeatAudit(input({ shifts, auditDateIso })), 'validate', 'SHIFTS_INVALID');
      }),
    );
  });

  it('throws WAIVERS_INVALID for any non-record waiversByShift value', () => {
    fc.assert(
      fc.property(fc.oneof(garbageArb.filter((v) => typeof v !== 'object' || v === null), fc.array(fc.integer())), (waiversByShift) => {
        expectC6Error(() => runHeartbeatAudit(input({ waiversByShift })), 'validate', 'WAIVERS_INVALID');
      }),
    );
  });

  it('throws WAIVERS_INVALID when one waiver in the map is malformed, wherever it sits', () => {
    const good = waiver('FIXTURE:SHIFT-0', 'FIXTURE:W-GOOD');
    const bads: unknown[] = [null, 'x', 7, {}, { ...good, status: 'MAYBE' }, { ...good, extra: true }, { ...good, approvedBy: good['requestedBy'] }];
    for (const bad of bads) {
      for (const list of [[bad], [good, bad], [bad, good]]) {
        expectC6Error(() => runHeartbeatAudit(input({ waiversByShift: { 'FIXTURE:SHIFT-0': list } })), 'validate', 'WAIVERS_INVALID');
      }
    }
  });

  it('throws SHIFTS_INVALID when one shift in the list is malformed, wherever it sits', () => {
    const good = buildShift('FIXTURE:SHIFT-G', [{ scheduledOffset: 0, completedDelta: 0, sensorValue: null }]);
    const bads: unknown[] = [
      null,
      'x',
      {},
      { ...good, stage: 'DONE' },
      { ...good, extra: true },
      { ...good, steps: 'none' },
      { ...good, steps: [{ ...(good['steps'] as Obj[])[0], completedAtIso: '2026-12-20 06:00' }] },
      { ...good, steps: [{ ...(good['steps'] as Obj[])[0], operatorId: null }] },
    ];
    for (const bad of bads) {
      for (const list of [[bad], [good, bad], [bad, good]]) {
        expectC6Error(() => runHeartbeatAudit(input({ shifts: list })), 'validate', 'SHIFTS_INVALID');
      }
    }
  });

  it('throws SENSOR_LIMITS_INVALID for non-record or non number|null limits', () => {
    const bads: unknown[] = [null, undefined, 5, 'x', [], { [ASSET]: 'high' }, { [ASSET]: undefined }, { [ASSET]: {} }];
    for (const bad of bads) {
      expectC6Error(
        () => runHeartbeatAudit(input({ sensorUpperLimits: bad as Record<string, number | null> })),
        'validate',
        'SENSOR_LIMITS_INVALID',
      );
    }
  });

  it('throws INPUT_INVALID when the whole input is not an object', () => {
    for (const bad of [null, undefined, 'x', 1, []]) {
      expectC6Error(() => runHeartbeatAudit(bad as unknown as Input), 'validate', 'INPUT_INVALID');
    }
  });

  it('throws a SafeRangeError tagged C6 (never a bare Error or ZodError) for every invalid input', () => {
    const bad: Partial<Input>[] = [
      { auditDateIso: '' },
      { shifts: null },
      { shifts: [{}] },
      { waiversByShift: null },
      { waiversByShift: { a: [{}] } },
      { sensorUpperLimits: null as unknown as Record<string, number | null> },
    ];
    for (const overrides of bad) {
      expect(() => runHeartbeatAudit(input(overrides))).toThrow(SafeRangeError);
      expect(() => runHeartbeatAudit(input(overrides))).toThrow(/^\[C6:/);
    }
  });
});

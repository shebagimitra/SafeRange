// C4 Workflow Validator unit tests. Derived from build guide section 6 (C4) and contracts 2, 3, 9, 10 only.
// Error contract asserted here (the C4 builder must match it):
//   [C4:validate] INPUT_INVALID | SHIFT_INVALID | SOP_INVALID | WAIVERS_INVALID | NOW_ISO_INVALID
//   [C4:sop-mismatch] SOP_ID_MISMATCH
import { describe, expect, it, vi } from 'vitest';
import { validateShiftTransition } from '../../src/components/workflow-validator/index';
import { ValidationDecisionSchema } from '../../src/contracts/validation';
import { SafeRangeError } from '../../src/shared/errors';
import shiftFixture from '../fixtures/shift.fixture.json';
import sopFixture from '../fixtures/sop.fixture.json';
import validationFixture from '../fixtures/validation.fixture.json';
import waiverFixture from '../fixtures/waiver.fixture.json';
const SHIFT = 'FIXTURE:SHIFT-403';
const SOP_ID = 'FIXTURE:SOP-403';
const NOW = '2026-12-20T08:00:00Z';
type Obj = Record<string, unknown>;
function step(stepId: string, order: number, completedAtIso: string | null): Obj {
  return {
    stepId,
    order,
    completedAtIso,
    operatorId: completedAtIso === null ? null : 'FIXTURE:op-1',
    sensorValue: null,
    scheduledAtIso: '2026-12-20T05:00:00Z',
  };
}
function doneSteps(): Obj[] {
  return [step('step-1', 1, '2026-12-20T06:10:00Z'), step('step-2', 2, '2026-12-20T06:50:00Z')];
}
function shift(steps: Obj[] = doneSteps(), overrides: Obj = {}): Obj {
  return { shiftId: SHIFT, batchName: 'FIXTURE:Batch #403', assetId: 'FIXTURE:ASSET-RB-01', sopId: SOP_ID, sopVersionUsed: '2.1', stage: 'ACTIVE', steps, ...overrides };
}
function sop(overrides: Obj = {}): Obj {
  return { sopId: SOP_ID, title: 'FIXTURE:TCP Distillation SOP', latestApprovedVersion: '2.1', requiredStepIds: ['step-1', 'step-2'], changedStepIds: [], ...overrides };
}
function waiver(overrides: Obj = {}): Obj {
  return {
    waiverId: 'FIXTURE:WVR-1',
    shiftId: SHIFT,
    stepId: 'step-2',
    requestedBy: 'FIXTURE:op-1',
    approvedBy: 'FIXTURE:safety-officer-1',
    reason: 'FIXTURE:Sampling port blocked; manual sample taken',
    createdAtIso: '2026-12-20T06:30:00Z',
    expiresAtIso: '2026-12-20T14:30:00Z',
    status: 'APPROVED',
    ...overrides,
  };
}
interface Input {
  shift: unknown;
  latestSop: unknown;
  waivers: unknown;
  nowIso: string;
}
function build(overrides: Partial<Input> = {}): Input {
  return { shift: shift(), latestSop: sop(), waivers: [], nowIso: NOW, ...overrides };
}
function missingStep2(): Obj[] {
  return [step('step-1', 1, '2026-12-20T06:10:00Z'), step('step-2', 2, null)];
}
function expectC4Error(runIt: () => unknown, step_: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C4:${step_}\\] ${code}:`));
}
describe('C4 validateShiftTransition: happy paths', () => {
  it('allows a transition when all required steps are complete in order on the latest SOP', () => {
    const decision = validateShiftTransition(build());
    expect(decision.allowed).toBe(true);
    expect(decision.blockingReasons).toEqual([]);
    expect(decision.appliedWaiverIds).toEqual([]);
  });
  it('ignores incomplete steps that the SOP does not require', () => {
    const steps = [...doneSteps(), step('step-3', 3, null)];
    expect(validateShiftTransition(build({ shift: shift(steps) })).allowed).toBe(true);
  });
  it('allows an incomplete step covered by a valid APPROVED waiver and reports the waiver id', () => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2()), waivers: [waiver()] }));
    expect(decision.allowed).toBe(true);
    expect(decision.blockingReasons).toEqual([]);
    expect(decision.appliedWaiverIds).toEqual(['FIXTURE:WVR-1']);
  });
  it('allows a required step that is absent from shift.steps when a valid waiver covers it', () => {
    const decision = validateShiftTransition(build({ shift: shift([step('step-1', 1, '2026-12-20T06:10:00Z')]), waivers: [waiver()] }));
    expect(decision.allowed).toBe(true);
    expect(decision.appliedWaiverIds).toEqual(['FIXTURE:WVR-1']);
  });
  it('accepts a waiver one second before expiry', () => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2()), waivers: [waiver({ expiresAtIso: '2026-12-20T08:00:01Z' })] }));
    expect(decision.allowed).toBe(true);
  });
  it('compares SOP versions after trimming whitespace', () => {
    expect(validateShiftTransition(build({ shift: shift(doneSteps(), { sopVersionUsed: ' 2.1 ' }) })).allowed).toBe(true);
    expect(validateShiftTransition(build({ latestSop: sop({ latestApprovedVersion: '2.1 ' }) })).allowed).toBe(true);
  });
});
describe('C4 validateShiftTransition: blocking', () => {
  it('blocks on a revision gap and names both versions', () => {
    const decision = validateShiftTransition(build({ shift: shift(doneSteps(), { sopVersionUsed: '2.0' }) }));
    expect(decision.allowed).toBe(false);
    expect(decision.blockingReasons.length).toBeGreaterThan(0);
    const text = decision.blockingReasons.join(' | ');
    expect(text).toContain('2.0');
    expect(text).toContain('2.1');
  });
  it.each([['2.10'], ['v2.1'], ['2.1.0'], ['2,1']])('blocks when sopVersionUsed is "%s" and latest is "2.1" (exact string compare)', (used) => {
    expect(validateShiftTransition(build({ shift: shift(doneSteps(), { sopVersionUsed: used }) })).allowed).toBe(false);
  });
  it('does not let a waiver unlock a revision gap', () => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2(), { sopVersionUsed: '2.0' }), waivers: [waiver()] }));
    expect(decision.allowed).toBe(false);
  });
  it('blocks an incomplete required step with no waiver and names the step', () => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2()) }));
    expect(decision.allowed).toBe(false);
    expect(decision.blockingReasons.join(' | ')).toContain('step-2');
    expect(decision.appliedWaiverIds).toEqual([]);
  });
  it('blocks a required step that is absent from shift.steps', () => {
    expect(validateShiftTransition(build({ shift: shift([step('step-1', 1, '2026-12-20T06:10:00Z')]) })).allowed).toBe(false);
  });
  it('blocks when the waiver expired before nowIso', () => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2()), waivers: [waiver({ expiresAtIso: '2026-12-20T07:00:00Z' })] }));
    expect(decision.allowed).toBe(false);
    expect(decision.appliedWaiverIds).toEqual([]);
  });
  it('blocks when the waiver expires exactly at nowIso', () => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2()), waivers: [waiver({ expiresAtIso: NOW })] }));
    expect(decision.allowed).toBe(false);
    expect(decision.appliedWaiverIds).toEqual([]);
  });
  it('blocks out-of-order completion (step-2 completed before step-1) without a waiver on step-1', () => {
    const steps = [step('step-1', 1, '2026-12-20T07:00:00Z'), step('step-2', 2, '2026-12-20T06:00:00Z')];
    const decision = validateShiftTransition(build({ shift: shift(steps) }));
    expect(decision.allowed).toBe(false);
    expect(decision.blockingReasons.length).toBeGreaterThan(0);
  });
  it('allows out-of-order completion when a valid waiver covers step-1', () => {
    const steps = [step('step-1', 1, '2026-12-20T07:00:00Z'), step('step-2', 2, '2026-12-20T06:00:00Z')];
    expect(validateShiftTransition(build({ shift: shift(steps), waivers: [waiver({ stepId: 'step-1' })] })).allowed).toBe(true);
  });
  it('blocks out-of-order completion when the only waiver covers step-2', () => {
    const steps = [step('step-1', 1, '2026-12-20T07:00:00Z'), step('step-2', 2, '2026-12-20T06:00:00Z')];
    expect(validateShiftTransition(build({ shift: shift(steps), waivers: [waiver({ stepId: 'step-2' })] })).allowed).toBe(false);
  });
  it('blocks when step-2 is complete but step-1 is not and no waiver covers step-1', () => {
    const steps = [step('step-1', 1, null), step('step-2', 2, '2026-12-20T06:50:00Z')];
    expect(validateShiftTransition(build({ shift: shift(steps) })).allowed).toBe(false);
  });
});
describe('C4 validateShiftTransition: waivers that must never unlock a step', () => {
  it.each([
    ['PENDING', { status: 'PENDING', approvedBy: null, expiresAtIso: null }],
    ['REJECTED', { status: 'REJECTED' }],
    ['EXPIRED', { status: 'EXPIRED' }],
    ['wrong shiftId', { shiftId: 'FIXTURE:SHIFT-OTHER' }],
    ['wrong stepId', { stepId: 'step-1' }],
  ])('a %s waiver does not unlock step-2', (_name, overrides) => {
    const decision = validateShiftTransition(build({ shift: shift(missingStep2()), waivers: [waiver(overrides)] }));
    expect(decision.allowed).toBe(false);
    expect(decision.appliedWaiverIds).toEqual([]);
  });
});
describe('C4 validateShiftTransition: fixtures', () => {
  it('the fixture shift on the fixture SOP is blocked (revision gap 2.0 vs 2.1, step-2 incomplete)', () => {
    const decision = validateShiftTransition({ shift: shiftFixture, latestSop: sopFixture, waivers: [], nowIso: '2026-12-20T06:45:00Z' });
    expect(decision.allowed).toBe(validationFixture.allowed);
    expect(decision.blockingReasons.length).toBeGreaterThan(0);
    expect(decision.blockingReasons.join(' | ')).toContain('2.0');
    expect(() => ValidationDecisionSchema.parse(decision)).not.toThrow();
  });
  it('the fixture waiver unlocks step-2 once the shift is on the latest SOP version', () => {
    const decision = validateShiftTransition({
      shift: { ...shiftFixture, sopVersionUsed: '2.1' },
      latestSop: sopFixture,
      waivers: [waiverFixture],
      nowIso: '2026-12-20T06:45:00Z',
    });
    expect(decision.allowed).toBe(true);
    expect(decision.appliedWaiverIds).toEqual([waiverFixture.waiverId]);
  });
  it('the fixture waiver is rejected exactly at its expiry instant', () => {
    const decision = validateShiftTransition({
      shift: { ...shiftFixture, sopVersionUsed: '2.1' },
      latestSop: sopFixture,
      waivers: [waiverFixture],
      nowIso: waiverFixture.expiresAtIso,
    });
    expect(decision.allowed).toBe(false);
  });
});
describe('C4 validateShiftTransition: decision shape', () => {
  it('always returns a decision that satisfies ValidationDecisionSchema', () => {
    const inputs = [build(), build({ shift: shift(missingStep2()) }), build({ shift: shift(missingStep2()), waivers: [waiver()] })];
    for (const input of inputs) {
      expect(() => ValidationDecisionSchema.parse(validateShiftTransition(input))).not.toThrow();
    }
  });
});
describe('C4 validateShiftTransition: invalid input throws SafeRangeError', () => {
  it.each([
    ['null shift', { shift: null }, 'validate', 'SHIFT_INVALID'],
    ['string shift', { shift: 'nope' }, 'validate', 'SHIFT_INVALID'],
    ['shift with unknown key', { shift: shift(doneSteps(), { extra: 1 }) }, 'validate', 'SHIFT_INVALID'],
    ['shift with empty shiftId', { shift: shift(doneSteps(), { shiftId: ' ' }) }, 'validate', 'SHIFT_INVALID'],
    ['shift with duplicate stepIds', { shift: shift([step('step-1', 1, null), step('step-1', 2, null)]) }, 'validate', 'SHIFT_INVALID'],
    ['null latestSop', { latestSop: null }, 'validate', 'SOP_INVALID'],
    ['latestSop with empty requiredStepIds', { latestSop: sop({ requiredStepIds: [] }) }, 'validate', 'SOP_INVALID'],
    ['undefined latestSop', { latestSop: undefined }, 'validate', 'SOP_INVALID'],
    ['waivers not an array', { waivers: 'none' }, 'validate', 'WAIVERS_INVALID'],
    ['null waivers', { waivers: null }, 'validate', 'WAIVERS_INVALID'],
    ['waivers containing a non-object', { waivers: [42] }, 'validate', 'WAIVERS_INVALID'],
    ['waiver with unknown status', { waivers: [waiver({ status: 'approved' })] }, 'validate', 'WAIVERS_INVALID'],
    ['APPROVED waiver without expiresAtIso', { waivers: [waiver({ expiresAtIso: null })] }, 'validate', 'WAIVERS_INVALID'],
    ['self-approved waiver', { waivers: [waiver({ approvedBy: 'FIXTURE:op-1' })] }, 'validate', 'WAIVERS_INVALID'],
    ['empty nowIso', { nowIso: '' }, 'validate', 'NOW_ISO_INVALID'],
    ['garbage nowIso', { nowIso: 'not-a-date' }, 'validate', 'NOW_ISO_INVALID'],
    ['date-only nowIso', { nowIso: '2026-12-20' }, 'validate', 'NOW_ISO_INVALID'],
    ['non-UTC offset nowIso', { nowIso: '2026-12-20T08:00:00+01:00' }, 'validate', 'NOW_ISO_INVALID'],
    ['impossible calendar nowIso', { nowIso: '2026-02-30T08:00:00Z' }, 'validate', 'NOW_ISO_INVALID'],
    ['numeric nowIso', { nowIso: 1_766_217_600_000 as unknown as string }, 'validate', 'NOW_ISO_INVALID'],
    ['sopId mismatch', { latestSop: sop({ sopId: 'FIXTURE:SOP-OTHER' }) }, 'sop-mismatch', 'SOP_ID_MISMATCH'],
  ] as const)('%s', (_name, overrides, errStep, code) => {
    expectC4Error(() => validateShiftTransition(build(overrides as Partial<Input>)), errStep, code);
  });
  it('a non-object input throws [C4:validate] INPUT_INVALID', () => {
    expectC4Error(() => validateShiftTransition(null as unknown as Input), 'validate', 'INPUT_INVALID');
    expectC4Error(() => validateShiftTransition(undefined as unknown as Input), 'validate', 'INPUT_INVALID');
  });
  it('the thrown error identifies component C4', () => {
    expect(() => validateShiftTransition(build({ nowIso: 'bad' }))).toThrow(expect.objectContaining({ component: 'C4', step: 'validate', code: 'NOW_ISO_INVALID' }));
  });
});
describe('C4 validateShiftTransition: purity', () => {
  it('does not mutate its inputs', () => {
    const input = build({ shift: shift(missingStep2()), waivers: [waiver()] });
    const before = structuredClone(input);
    validateShiftTransition(input);
    expect(input).toEqual(before);
  });
  it('is deterministic and never reads the system clock', () => {
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now must not be used');
    });
    const input = build({ shift: shift(missingStep2()), waivers: [waiver()] });
    expect(() => validateShiftTransition(input)).not.toThrow();
    expect(validateShiftTransition(input)).toEqual(validateShiftTransition(input));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('decides from nowIso only: the same waiver flips from allowed to blocked as nowIso advances', () => {
    const input = build({ shift: shift(missingStep2()), waivers: [waiver()] });
    expect(validateShiftTransition({ ...input, nowIso: '2026-12-20T14:29:59Z' }).allowed).toBe(true);
    expect(validateShiftTransition({ ...input, nowIso: '2026-12-20T14:30:00Z' }).allowed).toBe(false);
    expect(validateShiftTransition({ ...input, nowIso: '2026-12-20T14:30:01Z' }).allowed).toBe(false);
  });
});

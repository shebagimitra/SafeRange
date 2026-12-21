// C4 Workflow Validator adversarial and property-based tests (fast-check). Derived from build guide section 6 (C4)
// and contracts 2, 3, 9, 10 only. These stay permanently in tests/adversarial/.
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateShiftTransition } from '../../src/components/workflow-validator/index';
import { ValidationDecisionSchema } from '../../src/contracts/validation';
import { SafeRangeError } from '../../src/shared/errors';
const SHIFT = 'FIXTURE:SHIFT-ADV';
const SOP_ID = 'FIXTURE:SOP-ADV';
const BASE_MS = Date.UTC(2026, 11, 20, 8, 0, 0);
const NOW = iso(0);
const REQUIRED = ['step-1', 'step-2', 'step-3'] as const;
type Obj = Record<string, unknown>;
function iso(offsetSeconds: number): string {
  return new Date(BASE_MS + offsetSeconds * 1000).toISOString().replace('.000Z', 'Z');
}
function step(stepId: string, order: number, completedOffset: number | null): Obj {
  return {
    stepId,
    order,
    completedAtIso: completedOffset === null ? null : iso(completedOffset),
    operatorId: completedOffset === null ? null : 'FIXTURE:op-1',
    sensorValue: null,
    scheduledAtIso: iso(-86_400),
  };
}
function shift(steps: Obj[], version = '2.1'): Obj {
  return { shiftId: SHIFT, batchName: 'FIXTURE:Adversarial', assetId: 'FIXTURE:ASSET-ADV', sopId: SOP_ID, sopVersionUsed: version, stage: 'ACTIVE', steps };
}
function sop(required: readonly string[] = REQUIRED): Obj {
  return { sopId: SOP_ID, title: 'FIXTURE:Adversarial SOP', latestApprovedVersion: '2.1', requiredStepIds: [...required], changedStepIds: [] };
}
function waiver(waiverId: string, stepId: string, expiresOffset: number | null, overrides: Obj = {}): Obj {
  return {
    waiverId,
    shiftId: SHIFT,
    stepId,
    requestedBy: 'FIXTURE:op-1',
    approvedBy: 'FIXTURE:safety-officer-1',
    reason: 'FIXTURE:adversarial waiver reason',
    createdAtIso: iso(-7200),
    expiresAtIso: expiresOffset === null ? null : iso(expiresOffset),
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
  return { shift: shift([step('step-1', 1, -600), step('step-2', 2, -300)]), latestSop: sop(['step-1', 'step-2']), waivers: [], nowIso: NOW, ...overrides };
}
function twoSteps(c1: number | null, c2: number | null): Obj[] {
  return [step('step-1', 1, c1), step('step-2', 2, c2)];
}
function expectC4Error(runIt: () => unknown, errStep: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C4:${errStep}\\] ${code}:`));
}
afterEach(() => {
  vi.restoreAllMocks();
});
// ---- the five card adversarial cases -----------------------------------------------------------------------------
describe('C4 adversarial: waiver expiry boundary', () => {
  it('a waiver expiring at exactly nowIso is rejected; one second later is accepted; one second earlier is rejected', () => {
    const run = (expiresOffset: number): boolean =>
      validateShiftTransition(build({ shift: shift(twoSteps(-600, null)), waivers: [waiver('FIXTURE:W', 'step-2', expiresOffset)] })).allowed;
    expect(run(0)).toBe(false);
    expect(run(-1)).toBe(false);
    expect(run(1)).toBe(true);
  });
});
describe('C4 adversarial: waiver statuses that never unlock', () => {
  it.each([
    ['PENDING', { status: 'PENDING', approvedBy: null }, null],
    ['PENDING with future expiry', { status: 'PENDING', approvedBy: null }, 3600],
    ['REJECTED with future expiry', { status: 'REJECTED' }, 3600],
    ['REJECTED without expiry', { status: 'REJECTED' }, null],
    ['EXPIRED with future expiry', { status: 'EXPIRED' }, 3600],
  ])('%s', (_name, overrides, expiresOffset) => {
    const decision = validateShiftTransition(build({ shift: shift(twoSteps(-600, null)), waivers: [waiver('FIXTURE:W', 'step-2', expiresOffset, overrides)] }));
    expect(decision.allowed).toBe(false);
    expect(decision.appliedWaiverIds).toEqual([]);
  });
  it('a valid waiver next to a PENDING one only applies the valid one', () => {
    const decision = validateShiftTransition(
      build({
        shift: shift(twoSteps(null, null)),
        waivers: [waiver('FIXTURE:W-PENDING', 'step-1', null, { status: 'PENDING', approvedBy: null }), waiver('FIXTURE:W-OK', 'step-2', 3600)],
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.appliedWaiverIds).not.toContain('FIXTURE:W-PENDING');
  });
});
describe('C4 adversarial: out-of-order completion', () => {
  it('step-2 completed before step-1 is blocked, and a waiver on step-1 (not step-2) is what excuses it', () => {
    const steps = twoSteps(-100, -500);
    expect(validateShiftTransition(build({ shift: shift(steps) })).allowed).toBe(false);
    expect(validateShiftTransition(build({ shift: shift(steps), waivers: [waiver('FIXTURE:W', 'step-2', 3600)] })).allowed).toBe(false);
    expect(validateShiftTransition(build({ shift: shift(steps), waivers: [waiver('FIXTURE:W', 'step-1', 3600)] })).allowed).toBe(true);
  });
  it('an expired waiver on step-1 does not excuse out-of-order completion', () => {
    expect(validateShiftTransition(build({ shift: shift(twoSteps(-100, -500)), waivers: [waiver('FIXTURE:W', 'step-1', 0)] })).allowed).toBe(false);
  });
  it('step-2 completed with step-1 never completed is blocked', () => {
    expect(validateShiftTransition(build({ shift: shift(twoSteps(null, -500)) })).allowed).toBe(false);
  });
});
describe('C4 adversarial: waiver scope', () => {
  it('a waiver for step-1 cannot unlock incomplete step-2', () => {
    const decision = validateShiftTransition(build({ shift: shift(twoSteps(-600, null)), waivers: [waiver('FIXTURE:W', 'step-1', 3600)] }));
    expect(decision.allowed).toBe(false);
    expect(decision.appliedWaiverIds).not.toContain('FIXTURE:W');
  });
  it('a waiver for another shift cannot unlock step-2', () => {
    const decision = validateShiftTransition(build({ shift: shift(twoSteps(-600, null)), waivers: [waiver('FIXTURE:W', 'step-2', 3600, { shiftId: 'FIXTURE:SHIFT-OTHER' })] }));
    expect(decision.allowed).toBe(false);
  });
  it.each([['step-2 '], [' step-2'], ['STEP-2'], ['step-02'], ['step-2\u200b']])('a waiver for look-alike stepId %j cannot unlock step-2', (stepId) => {
    expect(validateShiftTransition(build({ shift: shift(twoSteps(-600, null)), waivers: [waiver('FIXTURE:W', stepId, 3600)] })).allowed).toBe(false);
  });
  it('a waiver for a shiftId differing only by case or whitespace cannot unlock step-2', () => {
    for (const shiftId of ['fixture:shift-adv', `${SHIFT} `]) {
      expect(validateShiftTransition(build({ shift: shift(twoSteps(-600, null)), waivers: [waiver('FIXTURE:W', 'step-2', 3600, { shiftId })] })).allowed).toBe(false);
    }
  });
  it('one waiver covers only its own step when two steps are incomplete', () => {
    const decision = validateShiftTransition(build({ shift: shift(twoSteps(null, null)), waivers: [waiver('FIXTURE:W', 'step-2', 3600)] }));
    expect(decision.allowed).toBe(false);
  });
  it('two valid waivers for two incomplete steps allow the transition and both ids are applied', () => {
    const decision = validateShiftTransition(
      build({ shift: shift(twoSteps(null, null)), waivers: [waiver('FIXTURE:W-1', 'step-1', 3600), waiver('FIXTURE:W-2', 'step-2', 3600)] }),
    );
    expect(decision.allowed).toBe(true);
    expect([...decision.appliedWaiverIds].sort()).toEqual(['FIXTURE:W-1', 'FIXTURE:W-2']);
  });
});
describe('C4 adversarial: revision gap', () => {
  it('blocks a revision gap even when every step is complete', () => {
    expect(validateShiftTransition(build({ shift: shift(twoSteps(-600, -300), '2.0') })).allowed).toBe(false);
  });
  it('a gap in version text alone (case or leading zero) blocks', () => {
    for (const used of ['V2.1', '02.1', '2.1-rc1']) {
      const latest = used === 'V2.1' ? 'v2.1' : '2.1';
      const decision = validateShiftTransition(build({ shift: shift(twoSteps(-600, -300), used), latestSop: { ...sop(['step-1', 'step-2']), latestApprovedVersion: latest } }));
      expect(decision.allowed).toBe(false);
    }
  });
  it('multiple simultaneous problems each produce a blocking reason', () => {
    const decision = validateShiftTransition(build({ shift: shift(twoSteps(null, -500), '2.0') }));
    expect(decision.allowed).toBe(false);
    expect(decision.blockingReasons.length).toBeGreaterThanOrEqual(2);
  });
});
describe('C4 adversarial: invalid input never yields a decision', () => {
  it.each([
    [{ nowIso: '2026-12-20T08:00:00' }],
    [{ nowIso: '2026-12-20 08:00:00Z' }],
    [{ nowIso: ' 2026-12-20T08:00:00Z' }],
    [{ nowIso: 'NaN' }],
    [{ nowIso: '9999-99-99T99:99:99Z' }],
  ])('malformed nowIso %j throws [C4:validate] NOW_ISO_INVALID', (overrides) => {
    expectC4Error(() => validateShiftTransition(build(overrides)), 'validate', 'NOW_ISO_INVALID');
  });
  it('a malformed nowIso is never swallowed even when a valid waiver and a complete shift are present', () => {
    expectC4Error(() => validateShiftTransition(build({ waivers: [waiver('FIXTURE:W', 'step-2', 3600)], nowIso: 'tomorrow' })), 'validate', 'NOW_ISO_INVALID');
  });
  it('a sopId that differs only by case or whitespace throws [C4:sop-mismatch] SOP_ID_MISMATCH', () => {
    for (const sopId of ['fixture:sop-adv', `${SOP_ID} `, 'FIXTURE:SOP-ADV2']) {
      expectC4Error(() => validateShiftTransition(build({ latestSop: { ...sop(['step-1', 'step-2']), sopId } })), 'sop-mismatch', 'SOP_ID_MISMATCH');
    }
  });
  it('an invalid waiver entry anywhere in the list throws [C4:validate] WAIVERS_INVALID', () => {
    const bad = { ...waiver('FIXTURE:BAD', 'step-2', 3600), status: 'MAYBE' };
    expectC4Error(() => validateShiftTransition(build({ waivers: [waiver('FIXTURE:W', 'step-1', 3600), bad] })), 'validate', 'WAIVERS_INVALID');
  });
  it.each([[null], [undefined], [42], ['x'], [[]], [true]])('non-record shift %j throws SHIFT_INVALID', (value) => {
    expectC4Error(() => validateShiftTransition(build({ shift: value })), 'validate', 'SHIFT_INVALID');
  });
  it.each([[null], [undefined], [42], ['x'], [[]], [true]])('non-record latestSop %j throws SOP_INVALID', (value) => {
    expectC4Error(() => validateShiftTransition(build({ latestSop: value })), 'validate', 'SOP_INVALID');
  });
});
// ---- property tests ----------------------------------------------------------------------------------------------
type WaiverKind = 'none' | 'valid' | 'past' | 'boundary' | 'pending' | 'rejected' | 'statusExpired' | 'wrongShift' | 'wrongStep';
const kindArb = fc.constantFrom<WaiverKind>('none', 'valid', 'past', 'boundary', 'pending', 'rejected', 'statusExpired', 'wrongShift', 'wrongStep');
const scenarioArb = fc.record({
  gap: fc.boolean(),
  done: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
  kinds: fc.tuple(kindArb, kindArb, kindArb),
  nowShiftSeconds: fc.integer({ min: -3 * 86_400, max: 3 * 86_400 }),
});
interface Scenario {
  gap: boolean;
  done: [boolean, boolean, boolean];
  kinds: [WaiverKind, WaiverKind, WaiverKind];
  nowShiftSeconds: number;
}
function waiverFor(index: number, kind: WaiverKind): Obj | null {
  const id = `FIXTURE:W-${index + 1}`;
  const stepId = REQUIRED[index] as string;
  switch (kind) {
    case 'none':
      return null;
    case 'valid':
      return waiver(id, stepId, 3600);
    case 'past':
      return waiver(id, stepId, -3600);
    case 'boundary':
      return waiver(id, stepId, 0);
    case 'pending':
      return waiver(id, stepId, null, { status: 'PENDING', approvedBy: null });
    case 'rejected':
      return waiver(id, stepId, 3600, { status: 'REJECTED' });
    case 'statusExpired':
      return waiver(id, stepId, 3600, { status: 'EXPIRED' });
    case 'wrongShift':
      return waiver(id, stepId, 3600, { shiftId: 'FIXTURE:SHIFT-OTHER' });
    case 'wrongStep':
      return waiver(id, 'step-99', 3600);
  }
}
function inputFor(s: Scenario): Input {
  // Completed steps are completed strictly in order, so only the completeness rules can block.
  const steps = REQUIRED.map((id, index) => step(id, index + 1, s.done[index] === true ? -3000 + index * 100 : null));
  const waivers = s.kinds.map((kind, index) => waiverFor(index, kind)).filter((w): w is Obj => w !== null);
  return { shift: shift(steps, s.gap ? '2.0' : '2.1'), latestSop: sop(), waivers, nowIso: NOW };
}
function oracle(s: Scenario): boolean {
  return !s.gap && REQUIRED.every((_id, index) => s.done[index] === true || s.kinds[index] === 'valid');
}
describe('C4 property: decision invariants', () => {
  it('allowed === (blockingReasons.length === 0) and the decision satisfies the contract', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const decision = validateShiftTransition(inputFor(s as Scenario));
        expect(decision.allowed).toBe(decision.blockingReasons.length === 0);
        expect(() => ValidationDecisionSchema.parse(decision)).not.toThrow();
      }),
      { numRuns: 300 },
    );
  });
  it('matches an independent oracle: latest SOP and every required step complete or covered by a valid waiver', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        expect(validateShiftTransition(inputFor(s as Scenario)).allowed).toBe(oracle(s as Scenario));
      }),
      { numRuns: 300 },
    );
  });
  it('applied waiver ids only ever come from valid waivers, and every valid waiver on an incomplete step is applied when allowed', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const sc = s as Scenario;
        const decision = validateShiftTransition(inputFor(sc));
        const validIds = sc.kinds.map((kind, index) => (kind === 'valid' ? `FIXTURE:W-${index + 1}` : null)).filter((id): id is string => id !== null);
        for (const id of decision.appliedWaiverIds) expect(validIds).toContain(id);
        if (decision.allowed) {
          sc.kinds.forEach((kind, index) => {
            if (kind === 'valid' && sc.done[index] !== true) expect(decision.appliedWaiverIds).toContain(`FIXTURE:W-${index + 1}`);
          });
        }
      }),
      { numRuns: 300 },
    );
  });
  it('advancing nowIso never turns a blocked decision into an allowed one when no step is completed later', () => {
    fc.assert(
      fc.property(fc.integer({ min: -7199, max: 7200 }), fc.integer({ min: 1, max: 7200 }), (expiresOffset, advance) => {
        const base = { shift: shift(twoSteps(-600, null)), latestSop: sop(['step-1', 'step-2']), waivers: [waiver('FIXTURE:W', 'step-2', expiresOffset)] };
        const early = validateShiftTransition({ ...base, nowIso: NOW });
        const late = validateShiftTransition({ ...base, nowIso: iso(advance) });
        if (!early.allowed) expect(late.allowed).toBe(false);
        expect(early.allowed).toBe(expiresOffset > 0);
        expect(late.allowed).toBe(expiresOffset > advance);
      }),
      { numRuns: 200 },
    );
  });
  it('two completed steps are allowed iff in order, or step-1 is covered by a valid waiver (never step-2)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -5000, max: -1 }),
        fc.integer({ min: -5000, max: -1 }),
        fc.constantFrom<'none' | 'step-1' | 'step-2'>('none', 'step-1', 'step-2'),
        (c1, c2, waived) => {
          fc.pre(c1 !== c2);
          const waivers = waived === 'none' ? [] : [waiver('FIXTURE:W', waived, 3600)];
          const allowed = validateShiftTransition(build({ shift: shift(twoSteps(c1, c2)), waivers })).allowed;
          expect(allowed).toBe(c1 < c2 || waived === 'step-1');
        },
      ),
      { numRuns: 300 },
    );
  });
  it('waiver order in the array does not change the decision', () => {
    fc.assert(
      fc.property(scenarioArb, fc.integer({ min: 0, max: 5 }), (s, seed) => {
        const input = inputFor(s as Scenario);
        const list = input.waivers as Obj[];
        const rotated = list.length === 0 ? [] : [...list.slice(seed % list.length), ...list.slice(0, seed % list.length)];
        const a = validateShiftTransition(input);
        const b = validateShiftTransition({ ...input, waivers: rotated });
        expect(b.allowed).toBe(a.allowed);
        expect([...b.appliedWaiverIds].sort()).toEqual([...a.appliedWaiverIds].sort());
      }),
      { numRuns: 200 },
    );
  });
});
describe('C4 property: purity', () => {
  it('does not mutate deeply frozen inputs and returns equal decisions on repeat calls', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const input = inputFor(s as Scenario);
        const before = structuredClone(input);
        const frozen = deepFreeze(input);
        const first = validateShiftTransition(frozen);
        expect(input).toEqual(before);
        expect(validateShiftTransition(frozen)).toEqual(first);
      }),
      { numRuns: 200 },
    );
  });
  it('never calls Date.now()', () => {
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now must not be used');
    });
    fc.assert(
      fc.property(scenarioArb, (s) => {
        expect(() => validateShiftTransition(inputFor(s as Scenario))).not.toThrow();
      }),
      { numRuns: 100 },
    );
    expect(spy).not.toHaveBeenCalled();
  });
});
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}


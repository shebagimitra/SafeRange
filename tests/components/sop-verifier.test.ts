// C2 SOP Revision Verifier unit tests. Derived from build guide section 6 (C2) only.
// Error step/code names: the card is inconsistent on the mismatch step (invariant says "match-sop", agent prompt says "sop-mismatch");
// these tests follow the Agent Prompt (C2): validate -> SHIFT_INVALID | SOP_INVALID, sop-mismatch -> SOP_ID_MISMATCH.
import { describe, expect, it } from 'vitest';
import { verifySopRevision } from '../../src/components/sop-verifier/index';
import { SopCheckResultSchema } from '../../src/contracts/sop-check';
import { SafeRangeError } from '../../src/shared/errors';
import shiftFixture from '../fixtures/shift.fixture.json';
import sopCheckFixture from '../fixtures/sop-check.fixture.json';
import sopFixture from '../fixtures/sop.fixture.json';

function shiftWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...structuredClone(shiftFixture), ...overrides };
}
function sopWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...structuredClone(sopFixture), ...overrides };
}
function expectC2Error(run: () => unknown, step: string, code: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SafeRangeError);
  const error = caught as SafeRangeError;
  expect(error.component).toBe('C2');
  expect(error.step).toBe(step);
  expect(error.code).toBe(code);
  expect(error.message).toMatch(new RegExp(`^\\[C2:${step}\\] ${code}:`));
}
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe('C2 verifySopRevision: match', () => {
  it('2.1 vs 2.1 reports no gap and no affected steps', () => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: '2.1' }), sopWith());
    expect(result).toEqual({
      sopId: 'FIXTURE:SOP-403',
      usedVersion: '2.1',
      latestApprovedVersion: '2.1',
      revisionGapDetected: false,
      affectedStepIds: [],
    });
  });
  it('reports no affected steps on a match even when the SOP has changed steps', () => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: '2.1' }), sopWith({ changedStepIds: ['step-1', 'step-2'] }));
    expect(result.revisionGapDetected).toBe(false);
    expect(result.affectedStepIds).toEqual([]);
  });
});

describe('C2 verifySopRevision: gap', () => {
  it('2.0 vs 2.1 reports a gap and affectedStepIds from changedStepIds', () => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: '2.0' }), sopWith());
    expect(result.revisionGapDetected).toBe(true);
    expect(result.usedVersion).toBe('2.0');
    expect(result.latestApprovedVersion).toBe('2.1');
    expect(result.affectedStepIds).toEqual(['step-2']);
  });
  it('matches the shared fixtures exactly (shift.fixture + sop.fixture -> sop-check.fixture)', () => {
    expect(verifySopRevision(shiftFixture, sopFixture)).toEqual(sopCheckFixture);
  });
  it('returns a result that satisfies SopCheckResultSchema', () => {
    expect(() => SopCheckResultSchema.parse(verifySopRevision(shiftFixture, sopFixture))).not.toThrow();
    expect(() => SopCheckResultSchema.parse(verifySopRevision(shiftWith({ sopVersionUsed: '2.1' }), sopFixture))).not.toThrow();
  });
  it('preserves the order of changedStepIds', () => {
    const sop = sopWith({ requiredStepIds: ['a', 'b', 'c'], changedStepIds: ['c', 'a'] });
    expect(verifySopRevision(shiftFixture, sop).affectedStepIds).toEqual(['c', 'a']);
  });
  it('returns affectedStepIds as a copy, not the SOP array', () => {
    const sop = sopWith();
    const result = verifySopRevision(shiftFixture, sop);
    expect(result.affectedStepIds).not.toBe(sop['changedStepIds']);
  });
  it('reports a gap with empty affectedStepIds when the SOP has no changed steps', () => {
    const result = verifySopRevision(shiftFixture, sopWith({ changedStepIds: [] }));
    expect(result.revisionGapDetected).toBe(true);
    expect(result.affectedStepIds).toEqual([]);
  });
  it('treats a newer used version than the latest as a gap too (no ordering semantics)', () => {
    expect(verifySopRevision(shiftWith({ sopVersionUsed: '3.0' }), sopWith()).revisionGapDetected).toBe(true);
  });
});

describe('C2 verifySopRevision: trimming and string comparison', () => {
  it('trims both versions before comparing and returns trimmed versions', () => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: ' 2.1 ' }), sopWith({ latestApprovedVersion: '\t2.1\n' }));
    expect(result.revisionGapDetected).toBe(false);
    expect(result.usedVersion).toBe('2.1');
    expect(result.latestApprovedVersion).toBe('2.1');
  });
  it('does not parse versions as numbers: 2.10 vs 2.1 and 2.1 vs 2.10 are gaps', () => {
    expect(verifySopRevision(shiftWith({ sopVersionUsed: '2.10' }), sopWith()).revisionGapDetected).toBe(true);
    expect(verifySopRevision(shiftWith({ sopVersionUsed: '2.1' }), sopWith({ latestApprovedVersion: '2.10' })).revisionGapDetected).toBe(true);
  });
  it('is case-sensitive and does not normalise a leading v', () => {
    expect(verifySopRevision(shiftWith({ sopVersionUsed: 'v2.1' }), sopWith()).revisionGapDetected).toBe(true);
    expect(verifySopRevision(shiftWith({ sopVersionUsed: 'A' }), sopWith({ latestApprovedVersion: 'a' })).revisionGapDetected).toBe(true);
  });
  it('does not treat 2.1 and 2.1.0 or 02.1 as equal', () => {
    expect(verifySopRevision(shiftWith({ sopVersionUsed: '2.1.0' }), sopWith()).revisionGapDetected).toBe(true);
    expect(verifySopRevision(shiftWith({ sopVersionUsed: '02.1' }), sopWith()).revisionGapDetected).toBe(true);
  });
});

describe('C2 verifySopRevision: invalid input throws SafeRangeError', () => {
  it('throws C2/sop-mismatch/SOP_ID_MISMATCH when sopId differs', () => {
    expectC2Error(() => verifySopRevision(shiftWith({ sopId: 'FIXTURE:SOP-OTHER' }), sopWith()), 'sop-mismatch', 'SOP_ID_MISMATCH');
  });
  it('compares sopId exactly (case differs -> mismatch)', () => {
    expectC2Error(() => verifySopRevision(shiftWith({ sopId: 'fixture:sop-403' }), sopWith()), 'sop-mismatch', 'SOP_ID_MISMATCH');
  });
  it('throws a sopId mismatch even when the versions are equal', () => {
    expectC2Error(
      () => verifySopRevision(shiftWith({ sopId: 'FIXTURE:SOP-OTHER', sopVersionUsed: '2.1' }), sopWith()),
      'sop-mismatch',
      'SOP_ID_MISMATCH',
    );
  });
  it.each([
    ['empty sopVersionUsed', { sopVersionUsed: '' }],
    ['whitespace-only sopVersionUsed', { sopVersionUsed: '   ' }],
    ['non-string sopVersionUsed', { sopVersionUsed: 2.1 }],
    ['missing sopVersionUsed', { sopVersionUsed: undefined }],
    ['blank sopId', { sopId: '' }],
    ['blank shiftId', { shiftId: ' ' }],
    ['unknown stage', { stage: 'LUNCH' }],
    ['unknown extra field', { surprise: true }],
  ])('rejects a shift with %s as C2/validate/SHIFT_INVALID', (_label, overrides) => {
    expectC2Error(() => verifySopRevision(shiftWith(overrides), sopWith()), 'validate', 'SHIFT_INVALID');
  });
  it.each([null, undefined, 42, 'shift', [], {}])('rejects non-shift value %j as SHIFT_INVALID', (bad) => {
    expectC2Error(() => verifySopRevision(bad, sopWith()), 'validate', 'SHIFT_INVALID');
  });
  it.each([
    ['empty latestApprovedVersion', { latestApprovedVersion: '' }],
    ['whitespace-only latestApprovedVersion', { latestApprovedVersion: '  ' }],
    ['blank sopId', { sopId: '' }],
    ['empty requiredStepIds', { requiredStepIds: [] }],
    ['duplicate requiredStepIds', { requiredStepIds: ['step-1', 'step-1'], changedStepIds: [] }],
    ['changedStepIds not in requiredStepIds', { changedStepIds: ['step-99'] }],
    ['unknown extra field', { surprise: true }],
  ])('rejects a SOP with %s as C2/validate/SOP_INVALID', (_label, overrides) => {
    expectC2Error(() => verifySopRevision(shiftWith(), sopWith(overrides)), 'validate', 'SOP_INVALID');
  });
  it.each([null, undefined, 42, 'sop', [], {}])('rejects non-SOP value %j as SOP_INVALID', (bad) => {
    expectC2Error(() => verifySopRevision(shiftWith(), bad), 'validate', 'SOP_INVALID');
  });
  it('validates before comparing sopId (invalid SOP with mismatching sopId is SOP_INVALID)', () => {
    expectC2Error(() => verifySopRevision(shiftWith({ sopId: 'FIXTURE:SOP-OTHER' }), sopWith({ latestApprovedVersion: '' })), 'validate', 'SOP_INVALID');
  });
});

describe('C2 verifySopRevision: purity', () => {
  it('does not mutate frozen inputs', () => {
    const shift = deepFreeze(shiftWith());
    const sop = deepFreeze(sopWith());
    const snapshot = structuredClone({ shift, sop });
    expect(() => verifySopRevision(shift, sop)).not.toThrow();
    expect({ shift, sop }).toEqual(snapshot);
  });
  it('returns deep-equal output for identical input', () => {
    expect(verifySopRevision(shiftFixture, sopFixture)).toEqual(verifySopRevision(structuredClone(shiftFixture), structuredClone(sopFixture)));
  });
});

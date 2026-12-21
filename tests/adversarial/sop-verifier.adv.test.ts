// C2 SOP Revision Verifier adversarial and property-based tests (fast-check). Derived from build guide section 6 (C2) only.
// These stay permanently in tests/adversarial/. Error names follow the C2 Agent Prompt (validate / sop-mismatch).
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { verifySopRevision } from '../../src/components/sop-verifier/index';
import { SopCheckResultSchema } from '../../src/contracts/sop-check';
import { SafeRangeError } from '../../src/shared/errors';
import shiftFixture from '../fixtures/shift.fixture.json';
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
  expect([error.component, error.step, error.code]).toEqual(['C2', step, code]);
}

// Non-blank version strings, with surrounding padding generated separately.
const versionCore = fc.string({ minLength: 1, maxLength: 12 }).filter((value) => value.trim().length > 0);
const padding = fc.constantFrom('', ' ', '  ', '\t', '\n', ' \t ');
const stepIds = fc.uniqueArray(fc.constantFrom('step-1', 'step-2', 'step-3', 'step-4', 'step-5'), { minLength: 1, maxLength: 5 });

describe('C2 adversarial: whitespace padding', () => {
  it('" 2.1 " vs "2.1" is not a revision gap', () => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: ' 2.1 ' }), sopWith());
    expect(result.revisionGapDetected).toBe(false);
    expect(result.usedVersion).toBe('2.1');
    expect(result.affectedStepIds).toEqual([]);
  });
  it('padding on either side never changes the outcome', () => {
    fc.assert(
      fc.property(versionCore, padding, padding, padding, padding, (core, a, b, c, d) => {
        const result = verifySopRevision(shiftWith({ sopVersionUsed: `${a}${core}${b}` }), sopWith({ latestApprovedVersion: `${c}${core}${d}` }));
        expect(result.revisionGapDetected).toBe(false);
        expect(result.usedVersion).toBe(core.trim());
        expect(result.latestApprovedVersion).toBe(core.trim());
      }),
    );
  });
  it('internal whitespace is significant: "2 .1" vs "2.1" is a gap', () => {
    expect(verifySopRevision(shiftWith({ sopVersionUsed: '2 .1' }), sopWith()).revisionGapDetected).toBe(true);
  });
});

describe('C2 adversarial: versions are never parsed as numbers', () => {
  it.each([
    ['2.10', '2.1'],
    ['2.1', '2.10'],
    ['2.1', '2.1.0'],
    ['2.1', '02.1'],
    ['1e1', '10'],
    ['0x10', '16'],
    ['NaN', 'NaNx'],
    ['Infinity', '-Infinity'],
    ['2.1', '2,1'],
  ])('%s vs %s is a gap', (used, latest) => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: used }), sopWith({ latestApprovedVersion: latest }));
    expect(result.revisionGapDetected).toBe(true);
  });
  it('identical non-numeric and numeric-looking strings match', () => {
    for (const version of ['NaN', 'Infinity', '1e1', '0x10', '2.10', 'v2.1-rc1']) {
      const result = verifySopRevision(shiftWith({ sopVersionUsed: version }), sopWith({ latestApprovedVersion: version }));
      expect(result.revisionGapDetected).toBe(false);
    }
  });
});

describe('C2 adversarial: sopId mismatch is never ignored', () => {
  it('throws C2/sop-mismatch for any two different non-blank sopIds, regardless of versions', () => {
    fc.assert(
      fc.property(versionCore, versionCore, versionCore, versionCore, (shiftSop, latestSop, usedVersion, latestVersion) => {
        fc.pre(shiftSop !== latestSop);
        expectC2Error(
          () => verifySopRevision(shiftWith({ sopId: shiftSop, sopVersionUsed: usedVersion }), sopWith({ sopId: latestSop, latestApprovedVersion: latestVersion })),
          'sop-mismatch',
          'SOP_ID_MISMATCH',
        );
      }),
    );
  });
  it('near-identical sopIds (case, trailing char) are mismatches', () => {
    for (const other of ['fixture:sop-403', 'FIXTURE:SOP-4030', 'FIXTURE:SOP-40']) {
      expectC2Error(() => verifySopRevision(shiftWith({ sopId: other }), sopWith()), 'sop-mismatch', 'SOP_ID_MISMATCH');
    }
  });
});

describe('C2 adversarial: empty changedStepIds on a gap', () => {
  it('reports a gap with an empty affectedStepIds array that still satisfies the schema', () => {
    const result = verifySopRevision(shiftWith({ sopVersionUsed: '1.0' }), sopWith({ changedStepIds: [] }));
    expect(result.revisionGapDetected).toBe(true);
    expect(result.affectedStepIds).toEqual([]);
    expect(() => SopCheckResultSchema.parse(result)).not.toThrow();
  });
  it('on a gap affectedStepIds always equals changedStepIds; on a match it is always empty', () => {
    fc.assert(
      fc.property(stepIds, fc.nat(5), fc.boolean(), (required, changedCount, gap) => {
        const changed = required.slice(0, Math.min(changedCount, required.length));
        const result = verifySopRevision(
          shiftWith({ sopVersionUsed: gap ? '1.0' : '2.1' }),
          sopWith({ requiredStepIds: required, changedStepIds: changed }),
        );
        expect(result.affectedStepIds).toEqual(gap ? changed : []);
      }),
    );
  });
});

describe('C2 adversarial: invalid and garbage inputs', () => {
  it('empty or whitespace-only versions are rejected on either side', () => {
    fc.assert(
      fc.property(fc.constantFrom('', ' ', '   ', '\t', '\n', ' \r\n '), (blank) => {
        expectC2Error(() => verifySopRevision(shiftWith({ sopVersionUsed: blank }), sopWith()), 'validate', 'SHIFT_INVALID');
        expectC2Error(() => verifySopRevision(shiftWith(), sopWith({ latestApprovedVersion: blank })), 'validate', 'SOP_INVALID');
      }),
    );
  });
  it('arbitrary non-object inputs throw SafeRangeError rather than returning a result', () => {
    fc.assert(
      fc.property(fc.oneof(fc.constant(null), fc.constant(undefined), fc.integer(), fc.string(), fc.boolean(), fc.array(fc.integer())), (garbage) => {
        expectC2Error(() => verifySopRevision(garbage, sopWith()), 'validate', 'SHIFT_INVALID');
        expectC2Error(() => verifySopRevision(shiftWith(), garbage), 'validate', 'SOP_INVALID');
      }),
    );
  });
  it('non-string version values are rejected, never coerced', () => {
    fc.assert(
      fc.property(fc.oneof(fc.double(), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.string())), (bad) => {
        expectC2Error(() => verifySopRevision(shiftWith({ sopVersionUsed: bad }), sopWith()), 'validate', 'SHIFT_INVALID');
        expectC2Error(() => verifySopRevision(shiftWith(), sopWith({ latestApprovedVersion: bad })), 'validate', 'SOP_INVALID');
      }),
    );
  });
});

describe('C2 adversarial: properties', () => {
  it('revisionGapDetected === (used.trim() !== latest.trim()) for any version strings', () => {
    fc.assert(
      fc.property(versionCore, versionCore, padding, padding, (used, latest, a, b) => {
        const result = verifySopRevision(shiftWith({ sopVersionUsed: `${a}${used}${b}` }), sopWith({ latestApprovedVersion: latest }));
        expect(result.revisionGapDetected).toBe(used.trim() !== latest.trim());
        expect(result.usedVersion).toBe(used.trim());
        expect(result.latestApprovedVersion).toBe(latest.trim());
        expect(() => SopCheckResultSchema.parse(result)).not.toThrow();
      }),
    );
  });
  it('is deterministic and does not mutate its input', () => {
    fc.assert(
      fc.property(versionCore, versionCore, stepIds, (used, latest, required) => {
        const shift = shiftWith({ sopVersionUsed: used });
        const sop = sopWith({ latestApprovedVersion: latest, requiredStepIds: required, changedStepIds: [...required] });
        const snapshot = structuredClone({ shift, sop });
        const first = verifySopRevision(shift, sop);
        expect(verifySopRevision(structuredClone(shift), structuredClone(sop))).toEqual(first);
        expect({ shift, sop }).toEqual(snapshot);
      }),
    );
  });
  it('output sopId and versions come from the inputs (never fabricated)', () => {
    fc.assert(
      fc.property(versionCore, versionCore, (used, latest) => {
        const result = verifySopRevision(shiftWith({ sopVersionUsed: used }), sopWith({ latestApprovedVersion: latest }));
        expect(result.sopId).toBe(sopFixture.sopId);
      }),
    );
  });
});

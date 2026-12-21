// C3 Readiness Check Engine adversarial and property-based tests (fast-check). Derived from build guide section 6 (C3)
// and contracts 1, 5, 6, 7, 8 only. These stay permanently in tests/adversarial/.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateReadiness } from '../../src/components/readiness-engine/index';
import { ReadinessReportSchema, type ReadinessReport } from '../../src/contracts/readiness';
import { SafeRangeError } from '../../src/shared/errors';

const ASSET = 'FIXTURE:ASSET-ADV';
const SHIFT = 'FIXTURE:SHIFT-ADV';
const BASE_MS = Date.UTC(2026, 11, 20, 5, 45, 0);

type OperationalState = 'OPERATIONAL' | 'DEGRADED' | 'MAINTENANCE_OPEN' | 'OUT_OF_SERVICE';
type DriftStatus = 'NONE' | 'DRIFT_WARNING' | 'DRIFT_CRITICAL';
type Code = 'ASSET' | 'SOP' | 'DRIFT' | 'TWG';

function iso(offsetSeconds: number): string {
  return new Date(BASE_MS + offsetSeconds * 1000).toISOString().replace('.000Z', 'Z');
}
function asset(state: OperationalState, dueOffsetSeconds: number, issues: readonly string[]): Record<string, unknown> {
  return {
    assetId: ASSET,
    name: 'FIXTURE:Adversarial Asset',
    operationalState: state,
    calibrationDueIso: iso(dueOffsetSeconds),
    openMaintenanceIssueKeys: [...issues],
  };
}
function sop(gap: boolean): Record<string, unknown> {
  return {
    sopId: 'FIXTURE:SOP-ADV',
    usedVersion: gap ? '2.0' : '2.1',
    latestApprovedVersion: '2.1',
    revisionGapDetected: gap,
    affectedStepIds: gap ? ['step-2'] : [],
  };
}
function drift(status: DriftStatus, assetId: string = ASSET): Record<string, unknown> {
  return {
    assetId,
    windowDays: status === 'NONE' ? 0 : 3,
    status,
    latenessTrendMinutes: status === 'NONE' ? [] : [0, 15, 40],
    sensorCreepDetected: false,
    reasons: status === 'NONE' ? ['FIXTURE:insufficient history'] : ['FIXTURE:drift reason'],
  };
}
function link(index: number, targetType: 'JIRA_ISSUE' | 'JSM_INCIDENT' | 'CONFLUENCE_SOP', sourceAssetId: string = ASSET): Record<string, unknown> {
  return {
    sourceAssetId,
    targetType,
    targetId: `FIXTURE:TARGET-${index}`,
    title: `FIXTURE:Link ${index}`,
    url: `FIXTURE:https://example.atlassian.net/browse/T-${index}`,
  };
}
interface Input {
  shiftId: string;
  asset: unknown;
  sopCheck: unknown;
  drift: unknown;
  twgLinks: unknown;
  nowIso: string;
}
function build(overrides: Partial<Input> = {}): Input {
  return {
    shiftId: SHIFT,
    asset: asset('OPERATIONAL', 3600, []),
    sopCheck: sop(false),
    drift: drift('NONE'),
    twgLinks: [],
    nowIso: iso(0),
    ...overrides,
  };
}
function codeOf(report: ReadinessReport, code: Code): string | undefined {
  return report.checks.find((check) => check.code === code)?.status;
}
function expectC3Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C3:${step}\\] ${code}:`));
}

// ---- arbitraries -------------------------------------------------------------------------------------------------
const stateArb = fc.constantFrom<OperationalState>('OPERATIONAL', 'DEGRADED', 'MAINTENANCE_OPEN', 'OUT_OF_SERVICE');
const driftArb = fc.constantFrom<DriftStatus>('NONE', 'DRIFT_WARNING', 'DRIFT_CRITICAL');
const dueOffsetArb = fc.integer({ min: -90 * 86_400, max: 90 * 86_400 });
const issuesArb = fc.array(fc.constantFrom('FIXTURE:MAINT-1', 'FIXTURE:MAINT-2', 'FIXTURE:MAINT-3'), { minLength: 0, maxLength: 3 });
const linksArb = fc
  .array(fc.constantFrom<'JIRA_ISSUE' | 'JSM_INCIDENT' | 'CONFLUENCE_SOP'>('JIRA_ISSUE', 'JSM_INCIDENT', 'CONFLUENCE_SOP'), { minLength: 0, maxLength: 5 })
  .map((types) => types.map((type, index) => link(index, type)));
const scenario = fc.record({
  state: stateArb,
  dueOffset: dueOffsetArb,
  issues: issuesArb,
  gap: fc.boolean(),
  driftStatus: driftArb,
  links: linksArb,
});

function inputFor(s: { state: OperationalState; dueOffset: number; issues: string[]; gap: boolean; driftStatus: DriftStatus; links: Record<string, unknown>[] }): Input {
  return build({ asset: asset(s.state, s.dueOffset, s.issues), sopCheck: sop(s.gap), drift: drift(s.driftStatus), twgLinks: s.links });
}
/** Independent oracle for the card's FAIL / WARN rules (TWG is never allowed to FAIL). */
function expectedStatus(s: { state: OperationalState; dueOffset: number; issues: string[]; gap: boolean; driftStatus: DriftStatus }): 'PASS' | 'REVIEW_REQUIRED' | 'HOLD' {
  const fail = s.state === 'OUT_OF_SERVICE' || s.dueOffset < 0 || s.gap || s.driftStatus === 'DRIFT_CRITICAL';
  if (fail) return 'HOLD';
  const warn = s.state !== 'OPERATIONAL' || s.issues.length > 0 || s.driftStatus === 'DRIFT_WARNING';
  return warn ? 'REVIEW_REQUIRED' : 'PASS';
}

describe('C3 adversarial: boundary timestamps and single failing signals', () => {
  it('calibration expired by exactly 1 second yields HOLD; due exactly now does not', () => {
    const expired = evaluateReadiness(build({ asset: asset('OPERATIONAL', -1, []) }));
    expect(expired.status).toBe('HOLD');
    expect(codeOf(expired, 'ASSET')).toBe('FAIL');
    const dueNow = evaluateReadiness(build({ asset: asset('OPERATIONAL', 0, []) }));
    expect(dueNow.status).toBe('PASS');
    const dueSoon = evaluateReadiness(build({ asset: asset('OPERATIONAL', 1, []) }));
    expect(dueSoon.status).toBe('PASS');
  });
  it('OUT_OF_SERVICE with clean SOP, clean drift, valid calibration, and no links is still HOLD', () => {
    const report = evaluateReadiness(build({ asset: asset('OUT_OF_SERVICE', 86_400, []) }));
    expect(report.status).toBe('HOLD');
    expect(codeOf(report, 'ASSET')).toBe('FAIL');
    expect(codeOf(report, 'SOP')).toBe('PASS');
    expect(codeOf(report, 'DRIFT')).toBe('PASS');
  });
  it('a long-expired calibration with everything else green is HOLD, not REVIEW_REQUIRED', () => {
    expect(evaluateReadiness(build({ asset: asset('OPERATIONAL', -365 * 86_400, []) })).status).toBe('HOLD');
  });
  it('WARN signals never escalate to HOLD on their own', () => {
    expect(evaluateReadiness(build({ asset: asset('DEGRADED', 60, []) })).status).toBe('REVIEW_REQUIRED');
    expect(evaluateReadiness(build({ asset: asset('OPERATIONAL', 60, ['FIXTURE:MAINT-1']) })).status).toBe('REVIEW_REQUIRED');
    expect(evaluateReadiness(build({ drift: drift('DRIFT_WARNING') })).status).toBe('REVIEW_REQUIRED');
  });
});

describe('C3 adversarial: empty, missing, and unlinked entities', () => {
  it('empty twgLinks does not crash and yields a PASS TWG check with an empty twgLinks list', () => {
    const report = evaluateReadiness(build({ twgLinks: [] }));
    expect(report.twgLinks).toEqual([]);
    expect(codeOf(report, 'TWG')).toBe('PASS');
    expect(() => ReadinessReportSchema.parse(report)).not.toThrow();
  });
  it('an upstream error payload is never mistaken for an empty link list', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
          fc.string(),
          fc.dictionary(fc.string(), fc.integer()),
          fc.constant({ error: 'upstream timeout' }),
        ),
        (garbage) => {
          expectC3Error(() => evaluateReadiness(build({ twgLinks: garbage })), 'validate', 'TWG_LINKS_INVALID');
        },
      ),
    );
  });
  it('a link for a different asset is rejected wherever it sits in the list', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4 }), fc.nat(4), (count, position) => {
        const links = Array.from({ length: count }, (_unused, index) => link(index, 'JIRA_ISSUE'));
        links.splice(Math.min(position, links.length), 0, link(99, 'JSM_INCIDENT', 'FIXTURE:ASSET-OTHER'));
        expectC3Error(() => evaluateReadiness(build({ twgLinks: links })), 'match-asset', 'TWG_ASSET_MISMATCH');
      }),
    );
  });
  it('missing fields on every upstream object are rejected with the matching code', () => {
    expectC3Error(() => evaluateReadiness(build({ asset: undefined })), 'validate', 'ASSET_INVALID');
    expectC3Error(() => evaluateReadiness(build({ sopCheck: undefined })), 'validate', 'SOP_CHECK_INVALID');
    expectC3Error(() => evaluateReadiness(build({ drift: undefined })), 'validate', 'DRIFT_INVALID');
    expectC3Error(() => evaluateReadiness(build({ twgLinks: undefined })), 'validate', 'TWG_LINKS_INVALID');
  });
  it('does not accept a drift assessment with no history as a failure of the asset: windowDays 0 + NONE is not an error', () => {
    const report = evaluateReadiness(build({ drift: drift('NONE') }));
    expect(codeOf(report, 'DRIFT')).toBe('PASS');
    expect(report.status).toBe('PASS');
  });
});

describe('C3 adversarial: malformed input', () => {
  it('throws SHIFT_ID_INVALID for any whitespace-only shiftId', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(' ', '\t', '\n'), { minLength: 0, maxLength: 6 }).map((parts) => parts.join('')), (shiftId) => {
        expectC3Error(() => evaluateReadiness(build({ shiftId })), 'validate', 'SHIFT_ID_INVALID');
      }),
    );
  });
  it('throws NOW_ISO_INVALID for arbitrary non-timestamp strings', () => {
    fc.assert(
      fc.property(
        fc.string().filter((value) => !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)),
        (nowIso) => {
          expectC3Error(() => evaluateReadiness(build({ nowIso })), 'validate', 'NOW_ISO_INVALID');
        },
      ),
    );
  });
  it('rejects asset objects with unknown extra keys and drift objects with wrong types', () => {
    expectC3Error(() => evaluateReadiness(build({ asset: { ...asset('OPERATIONAL', 60, []), isCleared: true } })), 'validate', 'ASSET_INVALID');
    expectC3Error(() => evaluateReadiness(build({ drift: { ...drift('NONE'), windowDays: '0' } })), 'validate', 'DRIFT_INVALID');
  });
  it('throws a SafeRangeError tagged C3 (never a bare Error or ZodError) for every invalid input', () => {
    const bad: Partial<Input>[] = [
      { shiftId: '' },
      { nowIso: 'x' },
      { asset: null },
      { sopCheck: 1 },
      { drift: [] },
      { twgLinks: 'x' },
      { drift: drift('NONE', 'FIXTURE:ASSET-OTHER') },
    ];
    for (const overrides of bad) {
      expect(() => evaluateReadiness(build(overrides))).toThrow(SafeRangeError);
      expect(() => evaluateReadiness(build(overrides))).toThrow(/^\[C3:/);
    }
  });
});

describe('C3 adversarial: asset identity', () => {
  it('any differing drift.assetId throws ASSET_ID_MISMATCH regardless of every other signal', () => {
    fc.assert(
      fc.property(scenario, fc.constantFrom('FIXTURE:ASSET-OTHER', `${ASSET} `, ASSET.toLowerCase(), 'x'), (s, otherId) => {
        const input = { ...inputFor(s), drift: drift(s.driftStatus, otherId) };
        expectC3Error(() => evaluateReadiness(input), 'match-asset', 'ASSET_ID_MISMATCH');
      }),
    );
  });
});

describe('C3 adversarial: properties', () => {
  it('any FAIL check always yields HOLD, and any WARN with no FAIL yields REVIEW_REQUIRED', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const report = evaluateReadiness(inputFor(s));
        const statuses = report.checks.map((check) => check.status);
        if (statuses.includes('FAIL')) expect(report.status).toBe('HOLD');
        else if (statuses.includes('WARN')) expect(report.status).toBe('REVIEW_REQUIRED');
        else expect(report.status).toBe('PASS');
      }),
    );
  });
  it('each card FAIL condition forces a FAIL check and HOLD', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const mustFail = s.state === 'OUT_OF_SERVICE' || s.dueOffset < 0 || s.gap || s.driftStatus === 'DRIFT_CRITICAL';
        fc.pre(mustFail);
        const report = evaluateReadiness(inputFor(s));
        expect(report.status).toBe('HOLD');
        expect(report.checks.some((check) => check.status === 'FAIL')).toBe(true);
        if (s.state === 'OUT_OF_SERVICE' || s.dueOffset < 0) expect(codeOf(report, 'ASSET')).toBe('FAIL');
        if (s.gap) expect(codeOf(report, 'SOP')).toBe('FAIL');
        if (s.driftStatus === 'DRIFT_CRITICAL') expect(codeOf(report, 'DRIFT')).toBe('FAIL');
      }),
    );
  });
  it('overall status matches an independent oracle of the card rules', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        expect(evaluateReadiness(inputFor(s)).status).toBe(expectedStatus(s));
      }),
    );
  });
  it('humanActionRequired is always true and the report always satisfies ReadinessReportSchema', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const report = evaluateReadiness(inputFor(s));
        expect(report.humanActionRequired).toBe(true);
        expect(() => ReadinessReportSchema.parse(report)).not.toThrow();
        expect(report.checks.map((check) => check.code)).toEqual(['ASSET', 'SOP', 'DRIFT', 'TWG']);
        expect(report.assetId).toBe(ASSET);
        expect(report.shiftId).toBe(SHIFT);
      }),
    );
  });
  it('the TWG check never produces FAIL, so links alone can never cause HOLD', () => {
    fc.assert(
      fc.property(linksArb, (links) => {
        const report = evaluateReadiness(build({ twgLinks: links }));
        expect(codeOf(report, 'TWG')).not.toBe('FAIL');
        expect(report.status).not.toBe('HOLD');
        expect(report.twgLinks).toEqual(links);
      }),
    );
  });
  it('is deterministic and does not mutate its input', () => {
    fc.assert(
      fc.property(scenario, (s) => {
        const input = inputFor(s);
        const snapshot = structuredClone(input);
        const first = evaluateReadiness(input);
        expect(input).toEqual(snapshot);
        expect(evaluateReadiness(structuredClone(input))).toEqual(first);
      }),
    );
  });
  it('shifting nowIso and calibration together by the same amount never changes the result', () => {
    fc.assert(
      fc.property(scenario, fc.integer({ min: -1_000_000, max: 1_000_000 }), (s, shift) => {
        const base = evaluateReadiness(inputFor(s));
        const moved = evaluateReadiness({
          ...inputFor(s),
          asset: asset(s.state, s.dueOffset + shift, s.issues),
          nowIso: iso(shift),
        });
        expect(moved.status).toBe(base.status);
        expect(moved.checks.map((check) => check.status)).toEqual(base.checks.map((check) => check.status));
      }),
    );
  });
});

// C3 Readiness Check Engine unit tests. Derived from build guide section 6 (C3) and contracts 1, 5, 6, 7, 8 only.
import { describe, expect, it, vi } from 'vitest';
import { evaluateReadiness } from '../../src/components/readiness-engine/index';
import { ReadinessReportSchema, type ReadinessReport } from '../../src/contracts/readiness';
import { SafeRangeError } from '../../src/shared/errors';
import assetFixture from '../fixtures/asset.fixture.json';
import driftFixture from '../fixtures/drift.fixture.json';
import readinessFixture from '../fixtures/readiness.fixture.json';
import sopCheckFixture from '../fixtures/sop-check.fixture.json';
import twgFixture from '../fixtures/twg.fixture.json';

const ASSET = 'FIXTURE:ASSET-RB-01';
const SHIFT = 'FIXTURE:SHIFT-403';
const NOW = '2026-12-20T05:45:00Z';

type Obj = Record<string, unknown>;

function cleanAsset(overrides: Obj = {}): Obj {
  return {
    assetId: ASSET,
    name: 'FIXTURE:Reactor B',
    operationalState: 'OPERATIONAL',
    calibrationDueIso: '2027-06-30T00:00:00Z',
    openMaintenanceIssueKeys: [],
    ...overrides,
  };
}
function cleanSop(overrides: Obj = {}): Obj {
  return {
    sopId: 'FIXTURE:SOP-403',
    usedVersion: '2.1',
    latestApprovedVersion: '2.1',
    revisionGapDetected: false,
    affectedStepIds: [],
    ...overrides,
  };
}
function gapSop(): Obj {
  return cleanSop({ usedVersion: '2.0', revisionGapDetected: true, affectedStepIds: ['step-2'] });
}
function cleanDrift(overrides: Obj = {}): Obj {
  return {
    assetId: ASSET,
    windowDays: 3,
    status: 'NONE',
    latenessTrendMinutes: [0, 0, 0],
    sensorCreepDetected: false,
    reasons: [],
    ...overrides,
  };
}
function drift(status: 'DRIFT_WARNING' | 'DRIFT_CRITICAL'): Obj {
  return cleanDrift({ status, latenessTrendMinutes: [0, 15, 40], reasons: ['FIXTURE:Progressive lateness detected'] });
}
function sopLink(overrides: Obj = {}): Obj {
  return {
    sourceAssetId: ASSET,
    targetType: 'CONFLUENCE_SOP',
    targetId: 'FIXTURE:SOP-403',
    title: 'FIXTURE:TCP Distillation SOP',
    url: 'FIXTURE:https://example.atlassian.net/wiki/spaces/SAFE/pages/403',
    ...overrides,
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
function allGreen(overrides: Partial<Input> = {}): Input {
  return { shiftId: SHIFT, asset: cleanAsset(), sopCheck: cleanSop(), drift: cleanDrift(), twgLinks: [], nowIso: NOW, ...overrides };
}
function run(overrides: Partial<Input> = {}): ReadinessReport {
  return evaluateReadiness(allGreen(overrides));
}
function checkStatus(report: ReadinessReport, code: 'ASSET' | 'SOP' | 'DRIFT' | 'TWG'): string | undefined {
  return report.checks.find((check) => check.code === code)?.status;
}
function expectC3Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C3:${step}\\] ${code}:`));
}
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe('C3 evaluateReadiness: happy paths', () => {
  it('returns PASS when asset, SOP, drift, and TWG are all green', () => {
    const report = run();
    expect(report.status).toBe('PASS');
    expect(report.checks.map((check) => check.status)).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
  });
  it('returns PASS with only a CONFLUENCE_SOP link attached', () => {
    const report = run({ twgLinks: [sopLink()] });
    expect(report.status).toBe('PASS');
    expect(report.twgLinks).toEqual([sopLink()]);
  });
  it('returns REVIEW_REQUIRED for a drift warning only', () => {
    const report = run({ drift: drift('DRIFT_WARNING') });
    expect(report.status).toBe('REVIEW_REQUIRED');
    expect(checkStatus(report, 'DRIFT')).toBe('WARN');
    expect(checkStatus(report, 'ASSET')).toBe('PASS');
    expect(checkStatus(report, 'SOP')).toBe('PASS');
  });
  it('returns HOLD for a revision gap', () => {
    const report = run({ sopCheck: gapSop() });
    expect(report.status).toBe('HOLD');
    expect(checkStatus(report, 'SOP')).toBe('FAIL');
  });
  it('returns HOLD for DRIFT_CRITICAL', () => {
    const report = run({ drift: drift('DRIFT_CRITICAL') });
    expect(report.status).toBe('HOLD');
    expect(checkStatus(report, 'DRIFT')).toBe('FAIL');
  });
  it('returns HOLD for an OUT_OF_SERVICE asset', () => {
    const report = run({ asset: cleanAsset({ operationalState: 'OUT_OF_SERVICE' }) });
    expect(report.status).toBe('HOLD');
    expect(checkStatus(report, 'ASSET')).toBe('FAIL');
  });
  it.each(['DEGRADED', 'MAINTENANCE_OPEN'])('returns REVIEW_REQUIRED when the asset is %s', (operationalState) => {
    const report = run({ asset: cleanAsset({ operationalState }) });
    expect(report.status).toBe('REVIEW_REQUIRED');
    expect(checkStatus(report, 'ASSET')).toBe('WARN');
  });
  it('returns REVIEW_REQUIRED when an OPERATIONAL asset has open maintenance issues', () => {
    const report = run({ asset: cleanAsset({ openMaintenanceIssueKeys: ['FIXTURE:MAINT-1'] }) });
    expect(report.status).toBe('REVIEW_REQUIRED');
    expect(checkStatus(report, 'ASSET')).toBe('WARN');
  });
  it('lets a FAIL override WARN checks (drift warning + revision gap => HOLD)', () => {
    const report = run({ drift: drift('DRIFT_WARNING'), sopCheck: gapSop() });
    expect(report.status).toBe('HOLD');
    expect(checkStatus(report, 'DRIFT')).toBe('WARN');
    expect(checkStatus(report, 'SOP')).toBe('FAIL');
  });
  it('treats calibration due exactly at nowIso as not expired', () => {
    const report = run({ asset: cleanAsset({ calibrationDueIso: NOW }) });
    expect(report.status).toBe('PASS');
  });
  it('treats calibration due one second before nowIso as expired', () => {
    const report = run({ asset: cleanAsset({ calibrationDueIso: '2026-12-20T05:44:59Z' }) });
    expect(report.status).toBe('HOLD');
    expect(checkStatus(report, 'ASSET')).toBe('FAIL');
  });
  it('evaluates the full fixture set to HOLD with the fixture check statuses', () => {
    const report = evaluateReadiness({
      shiftId: readinessFixture.shiftId,
      asset: assetFixture,
      sopCheck: sopCheckFixture,
      drift: driftFixture,
      twgLinks: twgFixture,
      nowIso: readinessFixture.evaluatedAtIso,
    });
    expect(report.status).toBe('HOLD');
    expect(report.shiftId).toBe(readinessFixture.shiftId);
    expect(report.assetId).toBe(readinessFixture.assetId);
    expect(report.evaluatedAtIso).toBe(readinessFixture.evaluatedAtIso);
    expect(checkStatus(report, 'ASSET')).toBe('WARN');
    expect(checkStatus(report, 'SOP')).toBe('FAIL');
    expect(checkStatus(report, 'DRIFT')).toBe('WARN');
    expect(checkStatus(report, 'TWG')).not.toBe('FAIL');
    expect(report.twgLinks).toEqual(twgFixture);
  });
});

describe('C3 evaluateReadiness: report shape', () => {
  it('returns a report that satisfies ReadinessReportSchema', () => {
    expect(() => ReadinessReportSchema.parse(run())).not.toThrow();
    expect(() => ReadinessReportSchema.parse(run({ sopCheck: gapSop(), drift: drift('DRIFT_WARNING') }))).not.toThrow();
  });
  it('echoes shiftId, asset.assetId and nowIso, with exactly one check per code in ASSET, SOP, DRIFT, TWG order', () => {
    const report = run();
    expect(report.shiftId).toBe(SHIFT);
    expect(report.assetId).toBe(ASSET);
    expect(report.evaluatedAtIso).toBe(NOW);
    expect(report.checks.map((check) => check.code)).toEqual(['ASSET', 'SOP', 'DRIFT', 'TWG']);
    for (const check of report.checks) expect(check.summary.trim()).not.toBe('');
  });
  it('always sets humanActionRequired to true, even when every check passes', () => {
    expect(run().humanActionRequired).toBe(true);
    expect(run({ sopCheck: gapSop() }).humanActionRequired).toBe(true);
  });
  it('passes the validated twgLinks through unchanged', () => {
    const links = [sopLink(), sopLink({ targetType: 'JIRA_ISSUE', targetId: 'FIXTURE:MAINT-2' })];
    expect(run({ twgLinks: links }).twgLinks).toEqual(links);
  });
  it('never calls it AI clearance: summaries do not claim clearance or approval', () => {
    for (const check of run().checks) expect(check.summary).not.toMatch(/\b(cleared|clearance|approved by ai)\b/i);
  });
});

describe('C3 evaluateReadiness: empty TWG links versus upstream errors', () => {
  it('treats an empty twgLinks array as a valid "no links" result, not an error', () => {
    const report = run({ twgLinks: [] });
    expect(report.twgLinks).toEqual([]);
    expect(checkStatus(report, 'TWG')).toBe('PASS');
    expect(report.status).toBe('PASS');
  });
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an object', {}],
    ['an error-like object', { error: 'upstream timeout', code: 503 }],
    ['a string', '[]'],
    ['a number', 0],
  ])('rejects %s as twgLinks with TWG_LINKS_INVALID instead of treating it as empty', (_label, twgLinks) => {
    expectC3Error(() => run({ twgLinks }), 'validate', 'TWG_LINKS_INVALID');
  });
  it.each([
    ['http url', sopLink({ url: 'http://example.atlassian.net/x' })],
    ['unknown targetType', sopLink({ targetType: 'SLACK_THREAD' })],
    ['blank targetId', sopLink({ targetId: ' ' })],
    ['extra field', sopLink({ surprise: true })],
    ['a null entry', null],
  ])('rejects a malformed link (%s) with TWG_LINKS_INVALID', (_label, link) => {
    expectC3Error(() => run({ twgLinks: [sopLink(), link] }), 'validate', 'TWG_LINKS_INVALID');
  });
  it('rejects a link that belongs to another asset (unlinked entity) with TWG_ASSET_MISMATCH', () => {
    expectC3Error(() => run({ twgLinks: [sopLink({ sourceAssetId: 'FIXTURE:ASSET-OTHER' })] }), 'match-asset', 'TWG_ASSET_MISMATCH');
  });
});

describe('C3 evaluateReadiness: invalid input throws SafeRangeError', () => {
  it.each(['', '   '])('rejects blank shiftId %j with SHIFT_ID_INVALID', (shiftId) => {
    expectC3Error(() => run({ shiftId }), 'validate', 'SHIFT_ID_INVALID');
  });
  it('rejects a non-string shiftId with SHIFT_ID_INVALID', () => {
    expectC3Error(() => run({ shiftId: 42 as unknown as string }), 'validate', 'SHIFT_ID_INVALID');
  });
  it.each([
    ['empty string', ''],
    ['garbage', 'not-a-date'],
    ['date only', '2026-12-20'],
    ['non-UTC offset', '2026-12-20T05:45:00+01:00'],
    ['impossible month', '2026-13-20T05:45:00Z'],
    ['no timezone', '2026-12-20T05:45:00'],
  ])('rejects invalid nowIso (%s) with NOW_ISO_INVALID', (_label, nowIso) => {
    expectC3Error(() => run({ nowIso }), 'validate', 'NOW_ISO_INVALID');
  });
  it.each([[null], [undefined], [20261220], [{}]])('rejects non-string nowIso %j with NOW_ISO_INVALID', (nowIso) => {
    expectC3Error(() => run({ nowIso: nowIso as unknown as string }), 'validate', 'NOW_ISO_INVALID');
  });
  it('does not fall back to the system clock when nowIso is invalid', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-20T05:45:00Z'));
      expectC3Error(() => run({ nowIso: 'garbage' }), 'validate', 'NOW_ISO_INVALID');
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([[null], [undefined], ['x'], [42]])('rejects a non-object input %j with INPUT_INVALID', (input) => {
    expectC3Error(() => evaluateReadiness(input as unknown as Input), 'validate', 'INPUT_INVALID');
  });
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['unknown operationalState', cleanAsset({ operationalState: 'BROKEN' })],
    ['malformed calibrationDueIso', cleanAsset({ calibrationDueIso: '2027-06-30' })],
    ['missing calibrationDueIso', { ...cleanAsset(), calibrationDueIso: undefined }],
    ['blank assetId', cleanAsset({ assetId: '' })],
    ['string openMaintenanceIssueKeys', cleanAsset({ openMaintenanceIssueKeys: 'FIXTURE:MAINT-1' })],
    ['extra field', cleanAsset({ surprise: true })],
  ])('rejects invalid asset (%s) with ASSET_INVALID', (_label, asset) => {
    expectC3Error(() => run({ asset }), 'validate', 'ASSET_INVALID');
  });
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['flag true with equal versions', cleanSop({ revisionGapDetected: true })],
    ['flag false with different versions', cleanSop({ usedVersion: '2.0', revisionGapDetected: false })],
    ['non-boolean flag', cleanSop({ revisionGapDetected: 'false' })],
    ['blank usedVersion', cleanSop({ usedVersion: '' })],
    ['missing sopId', { ...cleanSop(), sopId: undefined }],
  ])('rejects invalid sopCheck (%s) with SOP_CHECK_INVALID', (_label, sopCheck) => {
    expectC3Error(() => run({ sopCheck }), 'validate', 'SOP_CHECK_INVALID');
  });
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['unknown status', cleanDrift({ status: 'DRIFT_EXTREME' })],
    ['DRIFT_WARNING without reasons', cleanDrift({ status: 'DRIFT_WARNING', reasons: [] })],
    ['windowDays 0 with a non-NONE status', cleanDrift({ windowDays: 0, status: 'DRIFT_CRITICAL', reasons: ['FIXTURE:x'] })],
    ['negative windowDays', cleanDrift({ windowDays: -1 })],
    ['NaN lateness trend', cleanDrift({ latenessTrendMinutes: [Number.NaN] })],
    ['blank assetId', cleanDrift({ assetId: ' ' })],
  ])('rejects invalid drift (%s) with DRIFT_INVALID', (_label, driftValue) => {
    expectC3Error(() => run({ drift: driftValue }), 'validate', 'DRIFT_INVALID');
  });
});

describe('C3 evaluateReadiness: asset identity', () => {
  it('throws ASSET_ID_MISMATCH when asset.assetId differs from drift.assetId', () => {
    expectC3Error(() => run({ drift: cleanDrift({ assetId: 'FIXTURE:ASSET-OTHER' }) }), 'match-asset', 'ASSET_ID_MISMATCH');
  });
  it('treats assetId comparison as exact (case and whitespace differences are mismatches)', () => {
    expectC3Error(() => run({ drift: cleanDrift({ assetId: ASSET.toLowerCase() }) }), 'match-asset', 'ASSET_ID_MISMATCH');
    expectC3Error(() => run({ drift: cleanDrift({ assetId: `${ASSET} ` }) }), 'match-asset', 'ASSET_ID_MISMATCH');
  });
  it('does not downgrade a mismatch to a HOLD report even when other checks already fail', () => {
    expectC3Error(
      () => run({ sopCheck: gapSop(), drift: cleanDrift({ assetId: 'FIXTURE:ASSET-OTHER' }) }),
      'match-asset',
      'ASSET_ID_MISMATCH',
    );
  });
  it('reports validation errors before the identity check (invalid drift beats mismatched id)', () => {
    expectC3Error(() => run({ drift: cleanDrift({ assetId: 'FIXTURE:ASSET-OTHER', windowDays: -1 }) }), 'validate', 'DRIFT_INVALID');
  });
});

describe('C3 evaluateReadiness: purity', () => {
  it('does not mutate its input, including deeply frozen input', () => {
    const input = deepFreeze(allGreen({ sopCheck: gapSop(), drift: drift('DRIFT_WARNING'), twgLinks: [sopLink()] }));
    const snapshot = structuredClone(input);
    expect(() => evaluateReadiness(input)).not.toThrow();
    expect(input).toEqual(snapshot);
  });
  it('returns deep-equal output for identical input', () => {
    expect(run({ drift: drift('DRIFT_WARNING') })).toEqual(run({ drift: drift('DRIFT_WARNING') }));
  });
  it('ignores the system clock: only the injected nowIso decides calibration expiry', () => {
    const asset = cleanAsset({ calibrationDueIso: '2026-12-20T06:00:00Z' });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      const early = run({ asset, nowIso: '2026-12-20T05:00:00Z' });
      vi.setSystemTime(new Date('2000-01-01T00:00:00Z'));
      const late = run({ asset, nowIso: '2026-12-20T07:00:00Z' });
      expect(early.status).toBe('PASS');
      expect(late.status).toBe('HOLD');
    } finally {
      vi.useRealTimers();
    }
  });
});

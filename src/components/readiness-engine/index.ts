/**
 * PURPOSE: C3 Readiness Check Engine. Deterministically combines asset, SOP, drift, and Teamwork Graph results into advice for a human supervisor.
 * INPUT: shiftId, nowIso, and unknown asset, sopCheck, drift, and twgLinks data (expected AssetStatus, SopCheckResult, DriftAssessment, TwgLink[]) from C8.
 * OUTPUT: validated ReadinessReport (PASS | REVIEW_REQUIRED | HOLD, one check per code, humanActionRequired always true).
 * CALLED BY: src/handlers/* (C8) for the dashboard resolver and the Rovo runReadinessCheck action.
 * CALLS: zod, src/contracts/common.ts, asset.ts, sop-check.ts, drift.ts, twg.ts, readiness.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/readiness-engine.test.ts, tests/adversarial/readiness-engine.adv.test.ts, and the 'C3' log lines.
 */
import { z } from 'zod';
import { AssetStatusSchema, type AssetStatus } from '../../contracts/asset';
import { IsoDateTimeUtc, NonEmptyString } from '../../contracts/common';
import { DriftAssessmentSchema, type DriftAssessment } from '../../contracts/drift';
import {
  ReadinessReportSchema,
  type ReadinessCheck,
  type ReadinessReport,
} from '../../contracts/readiness';
import { SopCheckResultSchema, type SopCheckResult } from '../../contracts/sop-check';
import { TwgLinkSchema, type TwgLink } from '../../contracts/twg';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

const logger = createLogger('C3');

const TwgLinkListSchema = z.array(TwgLinkSchema);

/** Raw input of evaluateReadiness; every field except shiftId and nowIso is validated at the boundary. */
export interface ReadinessInput {
  readonly shiftId: string;
  readonly asset: unknown;
  readonly sopCheck: unknown;
  readonly drift: unknown;
  readonly twgLinks: unknown;
  readonly nowIso: string;
}

/**
 * Evaluate shift readiness for one asset. The result is advice only: a human supervisor always makes the final decision.
 * Any FAIL check gives HOLD, otherwise any WARN gives REVIEW_REQUIRED, otherwise PASS. Calibration is expired only when
 * calibrationDueIso is strictly before nowIso. The clock is never read; the input is never mutated.
 * IN: input: { shiftId: string; asset, sopCheck, drift, twgLinks: unknown; nowIso: string (ISO-8601 UTC) }.
 * OUT: ReadinessReport validated against ReadinessReportSchema; checks are ordered ASSET, SOP, DRIFT, TWG.
 * FAILS-WITH: SafeRangeError('C3', 'validate', 'INPUT_INVALID' | 'SHIFT_ID_INVALID' | 'NOW_ISO_INVALID' | 'ASSET_INVALID' | 'SOP_CHECK_INVALID' | 'DRIFT_INVALID' | 'TWG_LINKS_INVALID');
 *             SafeRangeError('C3', 'match-asset', 'ASSET_ID_MISMATCH' | 'TWG_ASSET_MISMATCH');
 *             SafeRangeError('C3', 'validate-output', 'REPORT_INVALID') if the computed report breaks the contract.
 */
export function evaluateReadiness(input: ReadinessInput): ReadinessReport {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw fail('validate', 'INPUT_INVALID', 'input must be an object');
  }
  const shiftId = parseWith(NonEmptyString, input.shiftId, 'SHIFT_ID_INVALID', 'shiftId');
  const nowIso = parseWith(IsoDateTimeUtc, input.nowIso, 'NOW_ISO_INVALID', 'nowIso');
  const asset = parseWith(AssetStatusSchema, input.asset, 'ASSET_INVALID', 'asset');
  const sopCheck = parseWith(SopCheckResultSchema, input.sopCheck, 'SOP_CHECK_INVALID', 'sopCheck');
  const drift = parseWith(DriftAssessmentSchema, input.drift, 'DRIFT_INVALID', 'drift');
  const twgLinks = parseWith(TwgLinkListSchema, input.twgLinks, 'TWG_LINKS_INVALID', 'twgLinks');
  logger.info('evaluate', 'readiness evaluation started', { shiftId, assetId: asset.assetId });

  assertSameAsset(asset, drift, twgLinks);

  const checks: ReadinessCheck[] = [
    checkAsset(asset, nowIso),
    checkSop(sopCheck),
    checkDrift(drift),
    checkTwg(twgLinks),
  ];
  const report = parseReport({
    shiftId,
    assetId: asset.assetId,
    evaluatedAtIso: nowIso,
    status: overallStatus(checks),
    checks,
    twgLinks,
    humanActionRequired: true,
  });
  logger.info('evaluate', 'readiness evaluation finished', {
    shiftId: report.shiftId,
    assetId: report.assetId,
    status: report.status,
    checkStatuses: report.checks.map((check) => `${check.code}:${check.status}`),
  });
  return report;
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown, code: string, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', code, `${label} ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function assertSameAsset(asset: AssetStatus, drift: DriftAssessment, twgLinks: readonly TwgLink[]): void {
  if (asset.assetId !== drift.assetId) {
    throw fail('match-asset', 'ASSET_ID_MISMATCH', `asset.assetId ${asset.assetId} does not match drift.assetId ${drift.assetId}`);
  }
  const foreign = twgLinks.find((link) => link.sourceAssetId !== asset.assetId);
  if (foreign !== undefined) {
    throw fail(
      'match-asset',
      'TWG_ASSET_MISMATCH',
      `twg link ${foreign.targetId} has sourceAssetId ${foreign.sourceAssetId}, expected ${asset.assetId}`,
    );
  }
}

/** FAIL: OUT_OF_SERVICE or calibration strictly before nowIso. WARN: any other non-OPERATIONAL state or open maintenance issues. */
function checkAsset(asset: AssetStatus, nowIso: string): ReadinessCheck {
  const failures: string[] = [];
  if (asset.operationalState === 'OUT_OF_SERVICE') failures.push('asset is OUT_OF_SERVICE');
  if (Date.parse(asset.calibrationDueIso) < Date.parse(nowIso)) {
    failures.push(`calibration expired (due ${asset.calibrationDueIso})`);
  }
  if (failures.length > 0) return { code: 'ASSET', status: 'FAIL', summary: failures.join('; ') };

  const warnings: string[] = [];
  if (asset.operationalState !== 'OPERATIONAL') warnings.push(`asset state is ${asset.operationalState}`);
  if (asset.openMaintenanceIssueKeys.length > 0) {
    warnings.push(`${asset.openMaintenanceIssueKeys.length} open maintenance issue(s): ${asset.openMaintenanceIssueKeys.join(', ')}`);
  }
  if (warnings.length > 0) return { code: 'ASSET', status: 'WARN', summary: warnings.join('; ') };
  return { code: 'ASSET', status: 'PASS', summary: `Asset is OPERATIONAL and calibration is valid until ${asset.calibrationDueIso}` };
}

function checkSop(sopCheck: SopCheckResult): ReadinessCheck {
  if (sopCheck.revisionGapDetected) {
    const steps = sopCheck.affectedStepIds.length > 0 ? `; affected steps: ${sopCheck.affectedStepIds.join(', ')}` : '';
    return {
      code: 'SOP',
      status: 'FAIL',
      summary: `Shift used SOP ${sopCheck.sopId} version ${sopCheck.usedVersion}, latest approved is ${sopCheck.latestApprovedVersion}${steps}`,
    };
  }
  return { code: 'SOP', status: 'PASS', summary: `SOP ${sopCheck.sopId} version ${sopCheck.usedVersion} is the latest approved version` };
}

function checkDrift(drift: DriftAssessment): ReadinessCheck {
  if (drift.status === 'DRIFT_CRITICAL') {
    return { code: 'DRIFT', status: 'FAIL', summary: `Critical drift: ${drift.reasons.join('; ')}` };
  }
  if (drift.status === 'DRIFT_WARNING') {
    return { code: 'DRIFT', status: 'WARN', summary: `Drift warning: ${drift.reasons.join('; ')}` };
  }
  return { code: 'DRIFT', status: 'PASS', summary: `No drift detected over ${drift.windowDays} day(s) of history` };
}

/** Links are context for the supervisor and never fail or warn on their own. */
function checkTwg(twgLinks: readonly TwgLink[]): ReadinessCheck {
  const summary =
    twgLinks.length === 0 ? 'No related Teamwork Graph links found for this asset' : `${twgLinks.length} related Teamwork Graph link(s) attached for review`;
  return { code: 'TWG', status: 'PASS', summary };
}

function overallStatus(checks: readonly ReadinessCheck[]): ReadinessReport['status'] {
  if (checks.some((check) => check.status === 'FAIL')) return 'HOLD';
  if (checks.some((check) => check.status === 'WARN')) return 'REVIEW_REQUIRED';
  return 'PASS';
}

function parseReport(report: unknown): ReadinessReport {
  const parsed = ReadinessReportSchema.safeParse(report);
  if (!parsed.success) {
    throw fail('validate-output', 'REPORT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C3', step, code, message, cause === undefined ? {} : { cause });
}

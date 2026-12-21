/**
 * PURPOSE: C2 SOP Revision Verifier. Deterministically detects whether a shift was run on an outdated SOP revision.
 * INPUT: unknown shift data (expected ShiftRecord) and unknown latest SOP data (expected SopMetadata) from C8 or C7.
 * OUTPUT: validated SopCheckResult (revisionGapDetected, plus the changed step ids when a gap exists).
 * CALLED BY: src/handlers/* (C8), which hands the result to C3 Readiness Engine and C9 Dashboard.
 * CALLS: zod, src/contracts/shift.ts, src/contracts/sop.ts, src/contracts/sop-check.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/sop-verifier.test.ts, tests/adversarial/sop-verifier.adv.test.ts, and the 'C2' log lines.
 */
import { z } from 'zod';
import { ShiftRecordSchema, type ShiftRecord } from '../../contracts/shift';
import { SopCheckResultSchema, type SopCheckResult } from '../../contracts/sop-check';
import { SopMetadataSchema, type SopMetadata } from '../../contracts/sop';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

const logger = createLogger('C2');

/**
 * Compare the SOP revision a shift used with the latest approved revision.
 * Versions are opaque strings: each is trimmed and compared by exact string equality, never parsed as a number.
 * sopId values are compared exactly. Inputs are never mutated.
 * IN: shift: unknown (must parse as ShiftRecord); latestSop: unknown (must parse as SopMetadata).
 * OUT: SopCheckResult validated against SopCheckResultSchema. affectedStepIds is a copy of changedStepIds on a gap, empty otherwise.
 * FAILS-WITH: SafeRangeError('C2', 'validate', 'SHIFT_INVALID' | 'SOP_INVALID');
 *             SafeRangeError('C2', 'sop-mismatch', 'SOP_ID_MISMATCH') if the shift and SOP have different sopId values;
 *             SafeRangeError('C2', 'validate-output', 'RESULT_INVALID') if the computed result breaks the contract.
 */
export function verifySopRevision(shift: unknown, latestSop: unknown): SopCheckResult {
  const validShift = parseShift(shift);
  const validSop = parseSop(latestSop);
  logger.info('verify', 'SOP revision check started', { sopId: validShift.sopId, shiftId: validShift.shiftId });

  if (validShift.sopId !== validSop.sopId) {
    throw fail('sop-mismatch', 'SOP_ID_MISMATCH', `shift ${validShift.shiftId} uses sopId "${validShift.sopId}" but the SOP supplied is "${validSop.sopId}"`);
  }

  const usedVersion = validShift.sopVersionUsed.trim();
  const latestApprovedVersion = validSop.latestApprovedVersion.trim();
  const revisionGapDetected = usedVersion !== latestApprovedVersion;

  const result = parseResult({
    sopId: validSop.sopId,
    usedVersion,
    latestApprovedVersion,
    revisionGapDetected,
    affectedStepIds: revisionGapDetected ? [...validSop.changedStepIds] : [],
  });
  logger.info('verify', 'SOP revision check finished', {
    sopId: result.sopId,
    revisionGapDetected: result.revisionGapDetected,
    affectedStepCount: result.affectedStepIds.length,
  });
  return result;
}

function parseShift(shift: unknown): ShiftRecord {
  const parsed = ShiftRecordSchema.safeParse(shift);
  if (!parsed.success) {
    throw fail('validate', 'SHIFT_INVALID', `shift ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function parseSop(latestSop: unknown): SopMetadata {
  const parsed = SopMetadataSchema.safeParse(latestSop);
  if (!parsed.success) {
    throw fail('validate', 'SOP_INVALID', `latestSop ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function parseResult(result: SopCheckResult): SopCheckResult {
  const parsed = SopCheckResultSchema.safeParse(result);
  if (!parsed.success) {
    throw fail('validate-output', 'RESULT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C2', step, code, message, cause === undefined ? {} : { cause });
}

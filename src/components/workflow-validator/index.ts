/**
 * PURPOSE: C4 Workflow Validator. Deterministically allows or blocks a Jira shift transition on SOP revision, step completion, and step order.
 * INPUT: unknown shift (ShiftRecord), latestSop (SopMetadata), waivers (WaiverRecord[]) and a UTC ISO nowIso string.
 * OUTPUT: validated ValidationDecision (allowed, blockingReasons, appliedWaiverIds). The supervisor still makes the final call.
 * CALLED BY: src/handlers/* (C8, the jira:workflowValidator handler).
 * CALLS: zod, src/contracts/common.ts, shift.ts, sop.ts, waiver.ts, validation.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/workflow-validator.test.ts, tests/adversarial/workflow-validator.adv.test.ts, and the 'C4' log lines.
 */
import { z } from 'zod';
import { IsoDateTimeUtc } from '../../contracts/common';
import { ShiftRecordSchema, type ShiftRecord, type ShiftStep } from '../../contracts/shift';
import { SopMetadataSchema, type SopMetadata } from '../../contracts/sop';
import { ValidationDecisionSchema, type ValidationDecision } from '../../contracts/validation';
import { WaiverRecordSchema, type WaiverRecord } from '../../contracts/waiver';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

// Logs only on error paths: the success path stays silent so the component never touches the console (and the system clock behind it).
const logger = createLogger('C4');

const WaiverListSchema = z.array(WaiverRecordSchema);

/**
 * Decide whether a shift may make its Jira transition.
 * Blocks on: SOP version differing from the latest approved version (exact compare after trim, never waivable);
 * a required step that is incomplete or absent without a valid waiver; a step completed before an earlier step
 * (by order) without a valid waiver on the earlier step. A waiver is valid only when it is APPROVED, names this
 * shiftId and the exact stepId, and its expiresAtIso is strictly later than nowIso. Time comes from nowIso only.
 * Inputs are never mutated. appliedWaiverIds is empty whenever the decision is blocked.
 * IN: input.shift, input.latestSop, input.waivers: unknown (parsed as ShiftRecord, SopMetadata, WaiverRecord[]); input.nowIso: UTC ISO-8601 string.
 * OUT: ValidationDecision validated against ValidationDecisionSchema; allowed is true iff blockingReasons is empty.
 * FAILS-WITH: SafeRangeError('C4', 'validate', 'INPUT_INVALID' | 'SHIFT_INVALID' | 'SOP_INVALID' | 'WAIVERS_INVALID' | 'NOW_ISO_INVALID');
 *             SafeRangeError('C4', 'sop-mismatch', 'SOP_ID_MISMATCH') if shift.sopId !== latestSop.sopId;
 *             SafeRangeError('C4', 'validate-output', 'DECISION_INVALID') if the computed result breaks the contract.
 */
export function validateShiftTransition(input: { shift: unknown; latestSop: unknown; waivers: unknown; nowIso: string }): ValidationDecision {
  const raw: unknown = input;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw fail('validate', 'INPUT_INVALID', 'input must be an object with shift, latestSop, waivers and nowIso');
  }
  const shift = parseShift(input.shift);
  const latestSop = parseSop(input.latestSop);
  const waivers = parseWaivers(input.waivers);
  const nowIso = parseNowIso(input.nowIso);

  if (shift.sopId !== latestSop.sopId) {
    throw fail('sop-mismatch', 'SOP_ID_MISMATCH', `shift sopId "${shift.sopId}" does not match latest SOP sopId "${latestSop.sopId}"`);
  }

  const nowMs = Date.parse(nowIso);
  const blockingReasons: string[] = [];
  const applied = new Set<string>();

  const usedVersion = shift.sopVersionUsed.trim();
  const latestVersion = latestSop.latestApprovedVersion.trim();
  if (usedVersion !== latestVersion) {
    blockingReasons.push(`SOP revision gap: shift used version ${usedVersion} but the latest approved version is ${latestVersion}`);
  }

  const waiversByStep = validWaiversByStep(shift.shiftId, waivers, nowMs);
  const covered = (stepId: string): boolean => {
    const ids = waiversByStep.get(stepId);
    if (ids === undefined) return false;
    ids.forEach((id) => applied.add(id));
    return true;
  };

  const required = new Set(latestSop.requiredStepIds);
  const stepsById = new Map(shift.steps.map((step) => [step.stepId, step]));

  for (const stepId of latestSop.requiredStepIds) {
    const step = stepsById.get(stepId);
    if ((step === undefined || step.completedAtIso === null) && !covered(stepId)) {
      blockingReasons.push(`Required step ${stepId} is not complete and has no valid approved waiver`);
    }
  }

  for (const reason of orderingViolations(shift, required, covered)) {
    blockingReasons.push(reason);
  }

  const allowed = blockingReasons.length === 0;
  return parseDecision({ allowed, blockingReasons, appliedWaiverIds: allowed ? [...applied].sort() : [] });
}

/**
 * Violations where a step was completed before an earlier step (lower order).
 * The earlier step counts as a violation when it was completed later, or when it is a required step never completed.
 * A valid waiver on the earlier step excuses it.
 */
function orderingViolations(shift: ShiftRecord, required: ReadonlySet<string>, covered: (stepId: string) => boolean): string[] {
  const reasons: string[] = [];
  const flagged = new Set<string>();
  shift.steps.forEach((later, laterIndex) => {
    if (later.completedAtIso === null) return;
    const laterMs = Date.parse(later.completedAtIso);
    for (const earlier of shift.steps.slice(0, laterIndex)) {
      if (flagged.has(`${earlier.stepId}|${later.stepId}`) || !isOutOfOrder(earlier, laterMs, required)) continue;
      flagged.add(`${earlier.stepId}|${later.stepId}`);
      if (!covered(earlier.stepId)) {
        reasons.push(`Step ${later.stepId} was completed before earlier step ${earlier.stepId}, and step ${earlier.stepId} has no valid approved waiver`);
      }
    }
  });
  return reasons;
}

function isOutOfOrder(earlier: ShiftStep, laterMs: number, required: ReadonlySet<string>): boolean {
  if (earlier.completedAtIso === null) return required.has(earlier.stepId);
  return Date.parse(earlier.completedAtIso) > laterMs;
}

/** Map stepId to the ids of waivers that are APPROVED, for this shift, and expire strictly after now. */
function validWaiversByStep(shiftId: string, waivers: readonly WaiverRecord[], nowMs: number): Map<string, string[]> {
  const byStep = new Map<string, string[]>();
  for (const waiver of waivers) {
    const valid =
      waiver.status === 'APPROVED' && waiver.shiftId === shiftId && waiver.expiresAtIso !== null && Date.parse(waiver.expiresAtIso) > nowMs;
    if (!valid) continue;
    byStep.set(waiver.stepId, [...(byStep.get(waiver.stepId) ?? []), waiver.waiverId]);
  }
  return byStep;
}

function parseShift(value: unknown): ShiftRecord {
  const parsed = ShiftRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', 'SHIFT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function parseSop(value: unknown): SopMetadata {
  const parsed = SopMetadataSchema.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', 'SOP_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function parseWaivers(value: unknown): WaiverRecord[] {
  const parsed = WaiverListSchema.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', 'WAIVERS_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function parseNowIso(value: unknown): string {
  const parsed = IsoDateTimeUtc.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', 'NOW_ISO_INVALID', `nowIso ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function parseDecision(decision: ValidationDecision): ValidationDecision {
  const parsed = ValidationDecisionSchema.safeParse(decision);
  if (!parsed.success) {
    throw fail('validate-output', 'DECISION_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C4', step, code, message, cause === undefined ? {} : { cause });
}

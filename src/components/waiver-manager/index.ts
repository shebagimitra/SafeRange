/**
 * PURPOSE: C5 Waiver Manager. Creates PENDING waiver requests and approves them with a second person, a role check and a bounded duration.
 * INPUT: unknown request fields or an unknown PENDING WaiverRecord plus approver identity, roles, durationMinutes and a UTC ISO nowIso string.
 * OUTPUT: validated WaiverRecord (PENDING on create, APPROVED with expiresAtIso on approve). The safety officer still makes the final call.
 * CALLED BY: src/handlers/* (C8, waiver resolvers).
 * CALLS: zod, src/contracts/common.ts, waiver.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/waiver-manager.test.ts, tests/adversarial/waiver-manager.adv.test.ts, and the 'C5' log lines.
 */
import { z } from 'zod';
import { IsoDateTimeUtc, NonEmptyString } from '../../contracts/common';
import { WaiverRecordSchema, type WaiverRecord } from '../../contracts/waiver';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

// Logs only on error paths: the success path stays silent so the component never touches the console (and the system clock behind it).
const logger = createLogger('C5');

const REQUIRED_ROLE = 'SAFETY_OFFICER';
const MIN_DURATION_MINUTES = 15;
const MAX_DURATION_MINUTES = 240;
const MS_PER_MINUTE = 60_000;

const CreateInputSchema = z.strictObject({
  waiverId: NonEmptyString,
  shiftId: NonEmptyString,
  stepId: NonEmptyString,
  reason: z.string().min(10),
  requestedBy: NonEmptyString,
});

// Same fields as WaiverRecordSchema without its cross-field rules, so state problems surface as WAIVER_NOT_PENDING rather than INPUT_INVALID.
const WaiverShapeSchema = z.strictObject(WaiverRecordSchema.shape);

const ApproveInputSchema = z.object({
  waiver: WaiverShapeSchema,
  approverId: NonEmptyString,
  approverRoles: z.array(z.string()),
});

/**
 * Create a PENDING waiver request for one step of one shift.
 * createdAtIso equals nowIso; approvedBy and expiresAtIso are null. Time comes from nowIso only.
 * IN: input.waiverId, shiftId, stepId, requestedBy: non-blank strings; input.reason: string of at least 10 characters; input.nowIso: UTC ISO-8601 string.
 * OUT: WaiverRecord validated against WaiverRecordSchema with status PENDING.
 * FAILS-WITH: SafeRangeError('C5', 'validate', 'INPUT_INVALID' | 'NOW_ISO_INVALID');
 *             SafeRangeError('C5', 'validate-output', 'WAIVER_INVALID') if the computed record breaks the contract.
 */
export function createWaiverRequest(input: {
  waiverId: string;
  shiftId: string;
  stepId: string;
  reason: string;
  requestedBy: string;
  nowIso: string;
}): WaiverRecord {
  const raw: unknown = input;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw fail('validate', 'INPUT_INVALID', 'input must be an object with waiverId, shiftId, stepId, reason, requestedBy and nowIso');
  }
  const { nowIso: rawNowIso, ...fields } = input;
  const parsed = CreateInputSchema.safeParse(fields);
  if (!parsed.success) {
    throw fail('validate', 'INPUT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  const nowIso = parseNowIso(rawNowIso);
  return parseRecord({
    ...parsed.data,
    approvedBy: null,
    createdAtIso: nowIso,
    expiresAtIso: null,
    status: 'PENDING',
  });
}

/**
 * Approve a PENDING waiver. The approver must differ from the requester (compared after trim) and hold the exact role SAFETY_OFFICER.
 * Check order: validate, self-approval, unauthorized, state, duration. expiresAtIso is nowIso plus durationMinutes, computed from nowIso only.
 * The input waiver is never mutated; a new record is returned.
 * IN: input.waiver: unknown (parsed as WaiverRecord fields); input.approverId: non-blank string; input.approverRoles: string[];
 *     input.durationMinutes: integer 15..240 inclusive; input.nowIso: UTC ISO-8601 string.
 * OUT: WaiverRecord validated against WaiverRecordSchema with status APPROVED, approvedBy set and expiresAtIso set.
 * FAILS-WITH: SafeRangeError('C5', 'validate', 'INPUT_INVALID' | 'NOW_ISO_INVALID');
 *             SafeRangeError('C5', 'self-approval', 'SELF_APPROVAL'); SafeRangeError('C5', 'unauthorized', 'ROLE_REQUIRED');
 *             SafeRangeError('C5', 'state', 'WAIVER_NOT_PENDING'); SafeRangeError('C5', 'duration', 'DURATION_INVALID');
 *             SafeRangeError('C5', 'validate-output', 'WAIVER_INVALID') if the computed record breaks the contract.
 */
export function approveWaiverRequest(input: {
  waiver: unknown;
  approverId: string;
  approverRoles: string[];
  durationMinutes: number;
  nowIso: string;
}): WaiverRecord {
  const raw: unknown = input;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw fail('validate', 'INPUT_INVALID', 'input must be an object with waiver, approverId, approverRoles, durationMinutes and nowIso');
  }
  const parsed = ApproveInputSchema.safeParse({ waiver: input.waiver, approverId: input.approverId, approverRoles: input.approverRoles });
  if (!parsed.success) {
    throw fail('validate', 'INPUT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  const nowIso = parseNowIso(input.nowIso);
  const { waiver, approverId, approverRoles } = parsed.data;

  if (approverId.trim() === waiver.requestedBy.trim()) {
    throw fail('self-approval', 'SELF_APPROVAL', 'the approver must be a different person from the requester');
  }
  if (!approverRoles.includes(REQUIRED_ROLE)) {
    throw fail('unauthorized', 'ROLE_REQUIRED', `approver must hold the ${REQUIRED_ROLE} role`);
  }
  if (waiver.status !== 'PENDING') {
    throw fail('state', 'WAIVER_NOT_PENDING', `only a PENDING waiver can be approved, this one is ${waiver.status}`);
  }
  const minutes: unknown = input.durationMinutes;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < MIN_DURATION_MINUTES || minutes > MAX_DURATION_MINUTES) {
    throw fail('duration', 'DURATION_INVALID', `durationMinutes must be an integer from ${MIN_DURATION_MINUTES} to ${MAX_DURATION_MINUTES}`);
  }

  return parseRecord({
    ...waiver,
    approvedBy: approverId,
    expiresAtIso: toIso(Date.parse(nowIso) + minutes * MS_PER_MINUTE),
    status: 'APPROVED',
  });
}

/** Format epoch milliseconds as YYYY-MM-DDTHH:MM:SSZ (no milliseconds). Pure: builds a Date from the given value only. */
function toIso(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseNowIso(value: unknown): string {
  const parsed = IsoDateTimeUtc.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', 'NOW_ISO_INVALID', `nowIso ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function parseRecord(record: WaiverRecord): WaiverRecord {
  const parsed = WaiverRecordSchema.safeParse(record);
  if (!parsed.success) {
    throw fail('validate-output', 'WAIVER_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C5', step, code, message, cause === undefined ? {} : { cause });
}

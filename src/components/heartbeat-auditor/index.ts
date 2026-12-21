/**
 * PURPOSE: C6 Heartbeat Auditor. Deterministically audits end-of-day shifts into HeartbeatRecords, a Confluence Daily Report payload, and handover carryovers.
 * INPUT: unknown shifts and waiversByShift (expected ShiftRecord[] and Record<shiftId, WaiverRecord[]>), sensorUpperLimits per asset, and auditDateIso (YYYY-MM-DD).
 * OUTPUT: { heartbeats: HeartbeatRecord[]; reportMarkdown: string; carryovers: Array<{ shiftId; assetId; missingStepIds }> }.
 * CALLED BY: src/handlers/* (C8) scheduled trigger, which appends heartbeats to Forge Storage and renders the report to Confluence.
 * CALLS: zod, src/contracts/common.ts, src/contracts/shift.ts, src/contracts/waiver.ts, src/contracts/heartbeat.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/heartbeat-auditor.test.ts, tests/adversarial/heartbeat-auditor.adv.test.ts, and the 'C6' log lines.
 */
import { z } from 'zod';
import { FiniteNumber, IsoDate } from '../../contracts/common';
import { HeartbeatRecordSchema, type HeartbeatRecord } from '../../contracts/heartbeat';
import { ShiftRecordSchema, type ShiftRecord } from '../../contracts/shift';
import { WaiverRecordSchema, type WaiverRecord } from '../../contracts/waiver';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

const logger = createLogger('C6');

const MS_PER_MINUTE = 60_000;

export interface Carryover {
  readonly shiftId: string;
  readonly assetId: string;
  readonly missingStepIds: string[];
}

export interface HeartbeatAuditResult {
  readonly heartbeats: HeartbeatRecord[];
  readonly reportMarkdown: string;
  readonly carryovers: Carryover[];
}

const InputSchema = z.record(z.string(), z.unknown());
const ShiftListSchema = z.array(ShiftRecordSchema);
const WaiversByShiftSchema = z.record(z.string(), z.array(WaiverRecordSchema));
const SensorLimitsSchema = z.record(z.string(), FiniteNumber.nullable());

/**
 * Audit every shift for one calendar day.
 * Per shift: missingStepIds = steps with completedAtIso null (waivers never clear a step); lateMinutes = max over completed steps of
 * max(0, floor((completedAt - scheduledAt) / 60000)); maxSensorReading = max non-null sensorValue; sensorUpperLimit = limit for the asset or null;
 * activeWaiverCount = APPROVED waivers under waiversByShift[shiftId] whose expiresAtIso is later than `${auditDateIso}T00:00:00Z`.
 * auditStatus is EXCEPTION exactly when a step is missing. Inputs are never mutated and every shift yields one heartbeat, in input order.
 * IN: input: { shifts: unknown; waiversByShift: unknown; sensorUpperLimits: Record<string, number | null>; auditDateIso: string }.
 * OUT: { heartbeats, reportMarkdown, carryovers }. The report opens with an "AUDIT EXCEPTION" banner when any shift is an exception,
 *      and describes itself as versioned and auditable. No shifts yields no heartbeats and a "no active shifts" report.
 * FAILS-WITH: SafeRangeError('C6', 'validate', 'INPUT_INVALID' | 'AUDIT_DATE_INVALID' | 'SHIFTS_INVALID' | 'WAIVERS_INVALID' | 'SENSOR_LIMITS_INVALID');
 *             SafeRangeError('C6', 'validate-output', 'HEARTBEAT_INVALID') if a computed record breaks the contract.
 */
export function runHeartbeatAudit(input: {
  shifts: unknown;
  waiversByShift: unknown;
  sensorUpperLimits: Record<string, number | null>;
  auditDateIso: string;
}): HeartbeatAuditResult {
  const raw = parseWith(InputSchema, input, 'INPUT_INVALID', 'input');
  const auditDateIso = parseWith(IsoDate, raw['auditDateIso'], 'AUDIT_DATE_INVALID', 'auditDateIso');
  const shifts = parseWith(ShiftListSchema, raw['shifts'], 'SHIFTS_INVALID', 'shifts');
  const waiversByShift = parseWith(WaiversByShiftSchema, raw['waiversByShift'], 'WAIVERS_INVALID', 'waiversByShift');
  const limits = parseWith(SensorLimitsSchema, raw['sensorUpperLimits'], 'SENSOR_LIMITS_INVALID', 'sensorUpperLimits');
  logger.info('audit', 'heartbeat audit started', { auditDateIso, shiftCount: shifts.length });

  const auditStartMs = Date.parse(`${auditDateIso}T00:00:00Z`);
  const heartbeats = shifts.map((shift) =>
    parseHeartbeat(auditShift(shift, auditDateIso, auditStartMs, lookup(waiversByShift, shift.shiftId) ?? [], lookup(limits, shift.assetId) ?? null)),
  );
  const carryovers: Carryover[] = heartbeats
    .filter((heartbeat) => heartbeat.missingStepIds.length > 0)
    .map((heartbeat) => ({ shiftId: heartbeat.shiftId, assetId: heartbeat.assetId, missingStepIds: [...heartbeat.missingStepIds] }));

  const result = { heartbeats, reportMarkdown: buildReport(auditDateIso, heartbeats), carryovers };
  logger.info('audit', 'heartbeat audit finished', {
    auditDateIso,
    shiftCount: heartbeats.length,
    exceptionCount: carryovers.length,
  });
  return result;
}

/** Own-property lookup so ids such as "constructor" never resolve to inherited members. */
function lookup<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function auditShift(
  shift: ShiftRecord,
  auditDateIso: string,
  auditStartMs: number,
  waivers: readonly WaiverRecord[],
  sensorUpperLimit: number | null,
): HeartbeatRecord {
  const missingStepIds: string[] = [];
  let lateMinutes = 0;
  let maxSensorReading: number | null = null;
  for (const step of shift.steps) {
    if (step.completedAtIso === null) {
      missingStepIds.push(step.stepId);
    } else {
      const lateMs = Date.parse(step.completedAtIso) - Date.parse(step.scheduledAtIso);
      lateMinutes = Math.max(lateMinutes, Math.floor(lateMs / MS_PER_MINUTE));
    }
    if (step.sensorValue !== null) {
      maxSensorReading = maxSensorReading === null ? step.sensorValue : Math.max(maxSensorReading, step.sensorValue);
    }
  }
  return {
    dateIso: auditDateIso,
    shiftId: shift.shiftId,
    assetId: shift.assetId,
    lateMinutes,
    missingStepIds,
    maxSensorReading,
    sensorUpperLimit,
    activeWaiverCount: waivers.filter((waiver) => isActiveWaiver(waiver, auditStartMs)).length,
    auditStatus: missingStepIds.length > 0 ? 'EXCEPTION' : 'OK',
  };
}

/** APPROVED and expiring strictly after the start of the audit date (UTC). */
function isActiveWaiver(waiver: WaiverRecord, auditStartMs: number): boolean {
  return waiver.status === 'APPROVED' && waiver.expiresAtIso !== null && Date.parse(waiver.expiresAtIso) > auditStartMs;
}

function buildReport(auditDateIso: string, heartbeats: readonly HeartbeatRecord[]): string {
  const exceptions = heartbeats.filter((heartbeat) => heartbeat.auditStatus === 'EXCEPTION');
  const lines: string[] = [];
  if (exceptions.length > 0) {
    lines.push(`# AUDIT EXCEPTION: ${exceptions.length} of ${heartbeats.length} shift(s) have missing steps`, '');
  }
  lines.push(`## SafeRange Daily Report ${auditDateIso}`, '', 'This report is versioned and auditable. A human supervisor makes every final decision.', '');
  if (heartbeats.length === 0) {
    lines.push('No active shifts were found for this date.');
  } else {
    for (const heartbeat of heartbeats) {
      const missing = heartbeat.missingStepIds.length > 0 ? `missing steps: ${heartbeat.missingStepIds.join(', ')}` : 'all steps complete';
      lines.push(
        `- \`${heartbeat.shiftId}\` (asset \`${heartbeat.assetId}\`): ${heartbeat.auditStatus}, ${missing}, ` +
          `late ${heartbeat.lateMinutes} min, active waivers ${heartbeat.activeWaiverCount}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown, code: string, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw fail('validate', code, `${label} ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function parseHeartbeat(heartbeat: HeartbeatRecord): HeartbeatRecord {
  const parsed = HeartbeatRecordSchema.safeParse(heartbeat);
  if (!parsed.success) {
    throw fail('validate-output', 'HEARTBEAT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C6', step, code, message, cause === undefined ? {} : { cause });
}

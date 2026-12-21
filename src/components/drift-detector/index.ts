/**
 * PURPOSE: C1 Drift Detector. Deterministically flags progressive sign-off lateness and sensor creep in one asset's heartbeat history.
 * INPUT: assetId (non-empty string) and unknown heartbeat data (expected HeartbeatRecord[] from Forge Storage via C8).
 * OUTPUT: validated DriftAssessment (status NONE | DRIFT_WARNING | DRIFT_CRITICAL, with reasons for every non-NONE status).
 * CALLED BY: src/handlers/* (C8), which hands the result to C3 Readiness Engine and C9 Dashboard.
 * CALLS: zod, src/contracts/common.ts, src/contracts/heartbeat.ts, src/contracts/drift.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/drift-detector.test.ts, tests/adversarial/drift-detector.adv.test.ts, and the 'drift-detector' log lines.
 */
import { z } from 'zod';
import { NonEmptyString } from '../../contracts/common';
import { DriftAssessmentSchema, type DriftAssessment, type DriftStatus } from '../../contracts/drift';
import { HeartbeatRecordSchema, type HeartbeatRecord } from '../../contracts/heartbeat';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

const logger = createLogger('drift-detector');

/** Most recent records (after asset filtering and sorting) that the trend is computed over. */
export const DRIFT_WINDOW_RECORDS = 7;
/** Consecutive strictly increasing lateMinutes steps, ending at the latest record, needed for a warning. */
export const LATENESS_MIN_CONSECUTIVE_INCREASES = 3;
/** Latest lateMinutes at or above this value is required for a lateness warning. */
export const LATENESS_WARNING_MINUTES = 15;
/** Latest lateMinutes at or above this value is critical on its own. */
export const LATENESS_CRITICAL_MINUTES = 45;
/** A reading at or above this fraction of sensorUpperLimit counts as a creep day. */
export const SENSOR_CREEP_RATIO = 0.9;
/** Consecutive creep records (ending at the latest record or anywhere in the window) needed for critical creep. */
export const SENSOR_CREEP_MIN_CONSECUTIVE_DAYS = 2;

const HeartbeatListSchema = z.array(HeartbeatRecordSchema);

/**
 * Assess progressive drift for one asset from its daily heartbeat history.
 * Records for other assets are ignored; the remaining records are sorted by dateIso (then shiftId) on a copy,
 * and only the latest DRIFT_WINDOW_RECORDS are analysed. The input is never mutated.
 * IN: assetId: string (non-empty); heartbeats: unknown (must parse as HeartbeatRecord[]).
 * OUT: DriftAssessment validated against DriftAssessmentSchema. Empty history yields status NONE, windowDays 0, and an insufficient-history reason.
 * FAILS-WITH: SafeRangeError('C1', 'validate', 'ASSET_ID_INVALID' | 'HEARTBEATS_INVALID' | 'HEARTBEATS_DUPLICATE');
 *             SafeRangeError('C1', 'validate-output', 'ASSESSMENT_INVALID') if the computed result breaks the contract.
 */
export function assessDrift(assetId: string, heartbeats: unknown): DriftAssessment {
  const validAssetId = parseAssetId(assetId);
  const records = parseHeartbeats(heartbeats);
  logger.info('assess', 'drift assessment started', { assetId: validAssetId, recordCount: records.length });

  const forAsset = records.filter((record) => record.assetId === validAssetId);
  const ignoredCount = records.length - forAsset.length;
  if (ignoredCount > 0) {
    logger.warn('filter', 'ignored heartbeat records for other assets', { assetId: validAssetId, ignoredCount });
  }
  assertNoDuplicateShifts(validAssetId, forAsset);

  const window = [...forAsset].sort(compareChronologically).slice(-DRIFT_WINDOW_RECORDS);
  const assessment = window.length === 0 ? insufficientHistory(validAssetId) : analyseWindow(validAssetId, window);

  const result = parseAssessment(assessment);
  logger.info('assess', 'drift assessment finished', {
    assetId: result.assetId,
    status: result.status,
    windowDays: result.windowDays,
    sensorCreepDetected: result.sensorCreepDetected,
  });
  return result;
}

function parseAssetId(assetId: unknown): string {
  const parsed = NonEmptyString.safeParse(assetId);
  if (!parsed.success) {
    throw fail('validate', 'ASSET_ID_INVALID', `assetId ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

function parseHeartbeats(heartbeats: unknown): HeartbeatRecord[] {
  const parsed = HeartbeatListSchema.safeParse(heartbeats);
  if (!parsed.success) {
    throw fail('validate', 'HEARTBEATS_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

/** Two records for the same asset, date, and shift are conflicting history; refuse to pick one. */
function assertNoDuplicateShifts(assetId: string, records: readonly HeartbeatRecord[]): void {
  const seen = new Set<string>();
  for (const record of records) {
    const key = `${record.dateIso}|${record.shiftId}`;
    if (seen.has(key)) {
      throw fail('validate', 'HEARTBEATS_DUPLICATE', `duplicate heartbeat for asset ${assetId}, date ${record.dateIso}, shift ${record.shiftId}`);
    }
    seen.add(key);
  }
}

/** Ascending by dateIso (YYYY-MM-DD sorts lexically), ties broken by shiftId so the order never depends on input order. */
function compareChronologically(a: HeartbeatRecord, b: HeartbeatRecord): number {
  if (a.dateIso !== b.dateIso) return a.dateIso < b.dateIso ? -1 : 1;
  if (a.shiftId !== b.shiftId) return a.shiftId < b.shiftId ? -1 : 1;
  return 0;
}

function insufficientHistory(assetId: string): DriftAssessment {
  return {
    assetId,
    windowDays: 0,
    status: 'NONE',
    latenessTrendMinutes: [],
    sensorCreepDetected: false,
    reasons: [`Insufficient history: no heartbeat records for asset ${assetId}; drift cannot be assessed`],
  };
}

function analyseWindow(assetId: string, window: readonly HeartbeatRecord[]): DriftAssessment {
  const trend = window.map((record) => record.lateMinutes);
  const latest = trend[trend.length - 1] ?? 0;
  const increases = trailingIncreases(trend);
  const creep = sensorCreep(window);
  const reasons: string[] = [...creep.notes];

  let status: DriftStatus = 'NONE';
  if (increases >= LATENESS_MIN_CONSECUTIVE_INCREASES && latest >= LATENESS_WARNING_MINUTES) {
    status = 'DRIFT_WARNING';
    reasons.push(`Progressive lateness detected over ${increases + 1} consecutive shifts (latest ${latest} min late)`);
  }
  if (latest >= LATENESS_CRITICAL_MINUTES) {
    status = 'DRIFT_CRITICAL';
    reasons.push(`Latest sign-off was ${latest} min late (critical at ${LATENESS_CRITICAL_MINUTES} min)`);
  }
  if (creep.detected) {
    status = 'DRIFT_CRITICAL';
    reasons.push(
      `Sensor creep: reading at or above ${SENSOR_CREEP_RATIO * 100}% of upper limit for ${creep.longestRun} consecutive records`,
    );
  }

  return {
    assetId,
    windowDays: new Set(window.map((record) => record.dateIso)).size,
    status,
    latenessTrendMinutes: trend,
    sensorCreepDetected: creep.detected,
    reasons,
  };
}

/** Number of strictly increasing steps in the run that ends at the latest value. */
function trailingIncreases(trend: readonly number[]): number {
  let count = 0;
  for (let i = trend.length - 1; i > 0; i -= 1) {
    const current = trend[i];
    const previous = trend[i - 1];
    if (current === undefined || previous === undefined || current <= previous) break;
    count += 1;
  }
  return count;
}

interface SensorCreepResult {
  readonly detected: boolean;
  readonly longestRun: number;
  readonly notes: string[];
}

/**
 * Longest run of consecutive records whose reading is >= SENSOR_CREEP_RATIO of the upper limit.
 * Uses multiplication, never division. A record with no reading or no limit breaks the run.
 * A non-positive limit cannot define a creep band: the record breaks the run and is reported in notes.
 */
function sensorCreep(window: readonly HeartbeatRecord[]): SensorCreepResult {
  const notes: string[] = [];
  let run = 0;
  let longestRun = 0;
  for (const record of window) {
    const { maxSensorReading: reading, sensorUpperLimit: limit } = record;
    if (limit !== null && limit <= 0) {
      notes.push(`Sensor creep check skipped for ${record.dateIso} shift ${record.shiftId}: sensorUpperLimit ${limit} is not positive`);
    }
    const creeping = reading !== null && limit !== null && limit > 0 && reading >= SENSOR_CREEP_RATIO * limit;
    run = creeping ? run + 1 : 0;
    longestRun = Math.max(longestRun, run);
  }
  return { detected: longestRun >= SENSOR_CREEP_MIN_CONSECUTIVE_DAYS, longestRun, notes };
}

function parseAssessment(assessment: DriftAssessment): DriftAssessment {
  const parsed = DriftAssessmentSchema.safeParse(assessment);
  if (!parsed.success) {
    throw fail('validate-output', 'ASSESSMENT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C1', step, code, message, cause === undefined ? {} : { cause });
}

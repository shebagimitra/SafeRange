/**
 * PURPOSE: C8 Forge resolver functions for the SafeRange Control Dashboard (Blueprint 6.3). Thin glue: validate payload, load data, delegate to C1-C7, persist.
 * INPUT: HandlerDeps and unknown resolver payloads from C9 via @forge/bridge invoke(...).
 * OUTPUT: DashboardState, ReadinessReport, ShiftRecord, or HeartbeatAuditSummary, matching static/dashboard/src/types.ts ResolverMap, plus WaiverRecord and ValidationDecision for the waiver flow.
 * CALLED BY: Forge resolver wiring (P5), src/handlers/rovo.ts (shared runReadinessCheck), and tests/handlers/forge-handlers.test.ts.
 * CALLS: zod, src/components/{drift-detector,sop-verifier,readiness-engine,seed-sandbox} (C1, C2, C3, C7), src/contracts/*, src/handlers/internal.ts, src/shared/*.
 * IF IT BREAKS CHECK: tests/handlers/forge-handlers.test.ts and the 'C8' log lines.
 */
import { z } from 'zod';
import { assessDrift } from '../components/drift-detector/index';
import { evaluateReadiness } from '../components/readiness-engine/index';
import { applySimulatedEvent, parseIndustryPreset } from '../components/seed-sandbox/index';
import { approveWaiverRequest, createWaiverRequest } from '../components/waiver-manager/index';
import { verifySopRevision } from '../components/sop-verifier/index';
import { AssetStatusSchema } from '../contracts/asset';
import { FiniteNumber, NonEmptyString } from '../contracts/common';
import { ReadinessReportSchema, type ReadinessCheck, type ReadinessReport } from '../contracts/readiness';
import { HeartbeatRecordSchema, type HeartbeatRecord } from '../contracts/heartbeat';
import { IndustryPresetSchema, PresetIdSchema, SimulatedEventSchema, type IndustryPreset } from '../contracts/sandbox';
import { ShiftRecordSchema, type ShiftRecord } from '../contracts/shift';
import type { ValidationDecision } from '../contracts/validation';
import type { WaiverRecord } from '../contracts/waiver';
import {
  assetFallbackKey,
  customDraftKey,
  customMetaKey,
  customPresetKey,
  heartbeatsKey,
  presetActiveKey,
  readinessKey,
  shiftKey,
  sopFallbackKey,
  twgFallbackKey,
  waiversKey,
  type HandlerDeps,
  type StorageKey,
} from '../shared/atlassian-clients';
import { createLogger } from '../shared/logger';
import {
  auditAndPublish,
  c8Error,
  callUpstream,
  HeartbeatListSchema,
  loadActivePreset,
  loadAsset,
  loadHeartbeats,
  loadShift,
  loadSop,
  loadTwgLinks,
  loadWaivers,
  parsePayload,
  readOptional,
  writeKey,
} from './internal';

import { workflowValidator } from './validator';

const logger = createLogger('C8');

/** Dashboard view: the active preset plus the last stored readiness report for its active shift. */
export interface DashboardState {
  readonly preset: IndustryPreset;
  readonly lastReadiness: ReadinessReport | null;
  /** Waivers stored for the active shift (waivers:<shiftId>); empty only when the key is absent. */
  readonly waivers: WaiverRecord[];
  /** True while the user's custom plant is the active scenario (preset.presetId then carries a demo id only for contract compatibility). */
  readonly isCustomActive?: boolean;
  /** True once a custom plant has been saved (it survives switching to a demo preset). */
  readonly hasCustomScenario?: boolean;
  /** Plain-English checklist step titles of the active custom plant. */
  readonly customStepTitles?: Record<string, string>;
  readonly customFacilityName?: string;
  /** The saved custom plant input, for editing it again. */
  readonly customInput?: CustomScenarioInput;
  /** A Rovo-staged draft waiting for human approval; absent when none is staged. */
  readonly stagedDraft?: StagedDraft;
}

/** A custom plant draft staged by Rovo. It never changes the active scenario by itself. */
export interface StagedDraft {
  readonly draft: CustomScenarioInput;
  readonly stagedAtIso: string;
  readonly source: 'ROVO';
}

/** Human-readable result of a dashboard-triggered heartbeat audit. */
export interface HeartbeatAuditSummary {
  readonly message: string;
}

const ReadinessPayloadSchema = z.strictObject({ shiftId: NonEmptyString, assetId: NonEmptyString });
const LogStepPayloadSchema = z.strictObject({
  shiftId: NonEmptyString,
  stepId: NonEmptyString,
  operatorId: NonEmptyString,
  sensorValue: FiniteNumber.nullable(),
});
const LoadPresetPayloadSchema = z.strictObject({ presetId: PresetIdSchema });
const CleanBaselinePayloadSchema = z.strictObject({ presetId: PresetIdSchema.optional() });
const InjectEventPayloadSchema = z.strictObject({ event: SimulatedEventSchema });
const AuditPayloadSchema = z.strictObject({ assetId: NonEmptyString });
const RequestWaiverPayloadSchema = z.strictObject({ shiftId: NonEmptyString, stepId: NonEmptyString, reason: z.string(), requestedBy: NonEmptyString });
const ApproveWaiverPayloadSchema = z.strictObject({
  shiftId: NonEmptyString,
  waiverId: NonEmptyString,
  approverId: NonEmptyString,
  approverRoles: z.array(z.string()),
  durationMinutes: FiniteNumber,
});
const DriftReviewPayloadSchema = z.strictObject({ shiftId: NonEmptyString, reviewerId: z.string().trim().min(1), reviewerRoles: z.array(z.string()), reason: z.string().trim().min(10) });
const StoredDriftReviewSchema = z.strictObject({ shiftId: NonEmptyString, reviewerId: NonEmptyString, reason: NonEmptyString, reviewedAtIso: NonEmptyString }).nullable();
const CheckGatePayloadSchema = z.strictObject({ shiftId: NonEmptyString });
const AcknowledgeSopPayloadSchema = z.strictObject({ shiftId: NonEmptyString });
const MAX_ID_ATTEMPTS = 1000;

/**
 * Readiness Check advice for a human supervisor. Shared verbatim by the dashboard resolver and the Rovo action.
 * Loads the shift, asset, latest SOP, Teamwork Graph links and heartbeat history, then delegates to C2, C1 and C3,
 * and stores the report as `readiness:<shiftId>`. Never an automatic clearance: humanActionRequired is always true.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, assetId }: non-empty strings, no extra keys).
 * OUT: ReadinessReport exactly as computed by C3.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND' | 'ASSET_MISMATCH');
 *             ('C8', 'load-asset' | 'load-sop' | 'load-twg', 'UPSTREAM_FAILED' | 'UPSTREAM_INVALID' | '<X>_NOT_FOUND');
 *             storage errors from src/handlers/internal.ts; C1/C2/C3 SafeRangeErrors propagate unchanged.
 */
export async function runReadinessCheck(deps: HandlerDeps, payload?: unknown): Promise<ReadinessReport> {
  const { shiftId, assetId } = parsePayload(ReadinessPayloadSchema, payload);
  logger.info('readiness', 'readiness check started', { shiftId, assetId });
  const shift = await loadShift(deps, shiftId);
  if (shift.assetId !== assetId) {
    throw c8Error('load-shift', 'ASSET_MISMATCH', `shift ${shiftId} runs on asset ${shift.assetId}, not ${assetId}`);
  }
  const asset = await loadAsset(deps, assetId);
  const latestSop = await loadSop(deps, shift.sopId);
  const twgLinks = await loadTwgLinks(deps, assetId);
  const heartbeats = await loadHeartbeats(deps, assetId);
  const nowIso = deps.clock.nowIso();
  const breaches = liveSensorBreaches(shift, latestSensorLimit(heartbeats, assetId));
  const base = evaluateReadiness({
    shiftId,
    asset,
    sopCheck: verifySopRevision(shift, latestSop),
    drift: assessDrift(assetId, withLiveHeartbeat(heartbeats, shift, nowIso)),
    twgLinks,
    nowIso,
  });
  const review = await loadDriftReview(deps, shiftId);
  const report = applyDriftOverrides(base, breaches, review);
  await writeKey(deps, readinessKey(shiftId), report, 'store-readiness');
  logger.info('readiness', 'readiness check finished', { shiftId, assetId, status: report.status });
  return report;
}

/**
 * Current dashboard state.
 * IN: deps: HandlerDeps; payload is ignored (the resolver takes no request body).
 * OUT: DashboardState with the active preset and `readiness:<activeShiftId>` (null when never checked).
 * FAILS-WITH: SafeRangeError('C8', 'load-preset', 'PRESET_NOT_FOUND'); storage errors from src/handlers/internal.ts.
 */
export async function getDashboardState(deps: HandlerDeps): Promise<DashboardState> {
  const preset = await loadActivePreset(deps);
  return dashboardStateFor(deps, preset);
}

/**
 * Record (or re-verify) a step sign-off on a stored shift, stamped with the injected clock; a re-verification overwrites reading and operator and never moves the sign-off time later.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, stepId, operatorId: non-empty strings; sensorValue: finite number | null }).
 * OUT: the updated, validated ShiftRecord (also stored at `shift:<shiftId>`); other steps are unchanged.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'log-step', 'STEP_NOT_FOUND' | 'SHIFT_INVALID'); storage errors from src/handlers/internal.ts.
 */
export async function logStepCheck(deps: HandlerDeps, payload?: unknown): Promise<ShiftRecord> {
  const { shiftId, stepId, operatorId, sensorValue } = parsePayload(LogStepPayloadSchema, payload);
  const shift = await loadShift(deps, shiftId);
  const target = shift.steps.find((step) => step.stepId === stepId);
  if (target === undefined) {
    throw c8Error('log-step', 'STEP_NOT_FOUND', `step ${stepId} is not in shift ${shiftId}`);
  }
  // Re-verification of a signed step is allowed (new reading/operator). The sign-off time never moves later than the original,
  // so a re-check cannot manufacture lateness that the first sign-off did not have.
  const nowIso = deps.clock.nowIso();
  const completedAtIso = target.completedAtIso !== null && Date.parse(target.completedAtIso) < Date.parse(nowIso) ? target.completedAtIso : nowIso;
  const candidate = {
    ...shift,
    steps: shift.steps.map((step) => (step.stepId === stepId ? { ...step, completedAtIso, operatorId, sensorValue } : step)),
  };
  const parsed = ShiftRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    throw c8Error('log-step', 'SHIFT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  await writeKey(deps, shiftKey(shiftId), parsed.data, 'log-step');
  logger.info('log-step', 'step sign-off recorded', { shiftId, stepId, completedAtIso });
  return parsed.data;
}

const driftReviewKey = (shiftId: string): StorageKey => `drift-review:${shiftId}`;
type DriftReview = NonNullable<z.infer<typeof StoredDriftReviewSchema>>;
async function loadDriftReview(deps: HandlerDeps, shiftId: string): Promise<DriftReview | undefined> {
  return (await readOptional(deps, driftReviewKey(shiftId), StoredDriftReviewSchema, 'load-drift-review')) ?? undefined;
}
/** A cleared review is deleted from Forge Storage (live KVS rejects null values) and reads back as absent. */
async function clearDriftReview(deps: HandlerDeps, shiftId: string, step: string): Promise<void> {
  try {
    await deps.storage.delete(driftReviewKey(shiftId));
  } catch (cause) {
    throw c8Error(step, 'STORAGE_FAILED', `could not delete drift-review:${shiftId}: ${cause instanceof Error ? cause.message : String(cause)}`, cause);
  }
}

/** Sensor upper limit of the asset: the latest heartbeat that carries one (same source loadCleanBaseline uses). */
function latestSensorLimit(heartbeats: readonly HeartbeatRecord[], assetId: string): number | null {
  const sorted = heartbeats.filter((r) => r.assetId === assetId && r.sensorUpperLimit !== null).sort((a, b) => (a.dateIso < b.dateIso ? -1 : a.dateIso > b.dateIso ? 1 : 0));
  return sorted[sorted.length - 1]?.sensorUpperLimit ?? null;
}
/** Fallback safe limit when an asset has no recorded limit. */
const DEFAULT_SPIKE_LIMIT = 28;
/** Judge Sandbox spike: 125% of the safe limit (min 96.5), rounded to 0.1. Mirrored in the dashboard Sandbox card label. */
function sensorSpikeValue(limit: number): number {
  return Math.max(96.5, Math.round(limit * 1.25 * 10) / 10);
}
/** Live steps whose sensor reading is above the safe limit. */
function liveSensorBreaches(shift: ShiftRecord, limit: number | null): string[] {
  if (limit === null) return [];
  return shift.steps.filter((s) => s.sensorValue !== null && s.sensorValue > limit).map((s) => `Live sensor breach: step ${s.stepId} reading ${s.sensorValue} exceeds safe limit ${limit}`);
}
/**
 * Today's live heartbeat synthesized from the active shift (late minutes, overdue unsigned steps, peak sensor reading), so C1 sees live faults.
 * Returns the stored history unchanged when nothing has been signed or read yet. Replaces any same-date entry of the asset in the copy only; storage is never touched.
 */
function withLiveHeartbeat(heartbeats: readonly HeartbeatRecord[], shift: ShiftRecord, nowIso: string): HeartbeatRecord[] {
  const live = shift.steps.some((s) => s.completedAtIso !== null || s.sensorValue !== null);
  if (!live) return [...heartbeats];
  const nowMs = Date.parse(nowIso);
  const lateMinutes = shift.steps.reduce((max, s) => (s.completedAtIso === null ? max : Math.max(max, Math.floor((Date.parse(s.completedAtIso) - Date.parse(s.scheduledAtIso)) / 60_000))), 0);
  const missingStepIds = shift.steps.filter((s) => s.completedAtIso === null && Date.parse(s.scheduledAtIso) < nowMs).map((s) => s.stepId);
  const readings = shift.steps.flatMap((s) => (s.sensorValue === null ? [] : [s.sensorValue]));
  const dateIso = utcDate(nowIso);
  const entry = HeartbeatRecordSchema.parse({
    dateIso,
    shiftId: shift.shiftId,
    assetId: shift.assetId,
    lateMinutes,
    missingStepIds,
    maxSensorReading: readings.length === 0 ? null : Math.max(...readings),
    sensorUpperLimit: latestSensorLimit(heartbeats, shift.assetId),
    activeWaiverCount: 0,
    auditStatus: missingStepIds.length > 0 ? 'EXCEPTION' : 'OK',
  });
  return [...heartbeats.filter((r) => !(r.assetId === shift.assetId && r.dateIso === dateIso)), entry];
}
/** Applies the live sensor breach (always FAIL) or a stored supervisor drift review (WARN/FAIL -> PASS) to the DRIFT check, then recomputes the overall status. */
function applyDriftOverrides(report: ReadinessReport, breaches: readonly string[], review: DriftReview | undefined): ReadinessReport {
  const drift = report.checks.find((c) => c.code === 'DRIFT');
  if (drift === undefined) return report;
  let next: ReadinessCheck = drift;
  if (breaches.length > 0) {
    next = { code: 'DRIFT', status: 'FAIL', summary: drift.status === 'PASS' ? breaches.join('; ') : `${breaches.join('; ')}; ${drift.summary}` };
  } else if (review !== undefined && drift.status !== 'PASS') {
    next = { code: 'DRIFT', status: 'PASS', summary: `Drift reviewed & cleared by ${review.reviewerId}: ${review.reason}` };
  }
  if (next === drift) return report;
  const checks = report.checks.map((c) => (c.code === 'DRIFT' ? next : c));
  const status = checks.some((c) => c.status === 'FAIL') ? 'HOLD' : checks.some((c) => c.status === 'WARN') ? 'REVIEW_REQUIRED' : 'PASS';
  return ReadinessReportSchema.parse({ ...report, checks, status });
}

/**
 * Supervisor Drift Sign-Off: records an auditable human review that clears a historical drift WARN/FAIL for one shift.
 * Refused while a live sensor reading is above the limit (that must be re-verified in the Shift Checklist). Historical heartbeats are never touched.
 * Only a SAFETY_OFFICER may clear a drift hold (same governance as C5 waiver approval).
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, reviewerId: non-blank, reviewerRoles: string[], reason: >= 10 chars }, no extra keys).
 * OUT: the refreshed ReadinessReport (stored review: `drift-review:<shiftId>`).
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'unauthorized', 'ROLE_REQUIRED'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'acknowledge-drift', 'LIVE_SENSOR_BREACH'); everything runReadinessCheck can throw.
 */
export async function acknowledgeDriftHold(deps: HandlerDeps, payload?: unknown): Promise<ReadinessReport> {
  const { shiftId, reviewerId, reviewerRoles, reason } = parsePayload(DriftReviewPayloadSchema, payload);
  if (!reviewerRoles.includes('SAFETY_OFFICER')) {
    throw c8Error('unauthorized', 'ROLE_REQUIRED', 'clearing a drift hold requires the SAFETY_OFFICER role');
  }
  const shift = await loadShift(deps, shiftId);
  const breaches = liveSensorBreaches(shift, latestSensorLimit(await loadHeartbeats(deps, shift.assetId), shift.assetId));
  if (breaches.length > 0) {
    throw c8Error('acknowledge-drift', 'LIVE_SENSOR_BREACH', `${breaches.join('; ')}. Re-verify the step in the Shift Checklist before a drift review.`);
  }
  await writeKey(deps, driftReviewKey(shiftId), { shiftId, reviewerId: reviewerId.trim(), reason: reason.trim(), reviewedAtIso: deps.clock.nowIso() }, 'acknowledge-drift');
  logger.info('acknowledge-drift', 'drift review recorded', { shiftId, reviewerId });
  return runReadinessCheck(deps, { shiftId, assetId: shift.assetId });
}

/**
 * Load and activate a demo industry preset (validated by C7). Seeds `heartbeats:<assetId>` only when that key is absent,
 * so existing history is never overwritten, and refreshes the asset, SOP and Teamwork Graph fallback registries.
 * IN: deps: HandlerDeps; payload: unknown ({ presetId: 'chemical' | 'nuclear' | 'explosives' }).
 * OUT: DashboardState for the newly active preset.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-preset', 'PRESET_NOT_FOUND' | 'UPSTREAM_FAILED');
 *             storage errors from src/handlers/internal.ts; C7 SafeRangeError('C7', 'validate', 'PRESET_INVALID') propagates unchanged.
 */
export async function loadDemoPreset(deps: HandlerDeps, payload?: unknown): Promise<DashboardState> {
  const { presetId } = parsePayload(LoadPresetPayloadSchema, payload);
  const raw = await callUpstream('load-preset', `seed preset ${presetId}`, () => deps.seeds.loadPreset(presetId));
  if (raw === undefined || raw === null) {
    throw c8Error('load-preset', 'PRESET_NOT_FOUND', `no seed data for preset ${presetId}`);
  }
  const preset = alignToToday(parseIndustryPreset(raw), deps.clock.nowIso());
  await writeKey(deps, presetActiveKey(), preset, 'activate-preset');
  await writeKey(deps, shiftKey(preset.activeShift.shiftId), preset.activeShift, 'activate-preset');
  // Clean slate for judges: waivers from an earlier run of this shift must not survive a preset reload.
  await writeKey(deps, waiversKey(preset.activeShift.shiftId), [], 'activate-preset');
  await clearDriftReview(deps, preset.activeShift.shiftId, 'activate-preset');
  await writeKey(deps, sopFallbackKey(preset.sop.sopId), preset.sop, 'activate-preset');
  for (const asset of preset.assets) {
    await writeKey(deps, assetFallbackKey(asset.assetId), asset, 'activate-preset');
    const links = preset.twgLinks.filter((link) => link.sourceAssetId === asset.assetId);
    await writeKey(deps, twgFallbackKey(asset.assetId), links, 'activate-preset');
    const existing = await readOptional(deps, heartbeatsKey(asset.assetId), HeartbeatListSchema, 'seed-heartbeats');
    if (existing === undefined) {
      const seeded = preset.heartbeats.filter((record) => record.assetId === asset.assetId);
      await writeKey(deps, heartbeatsKey(asset.assetId), seeded, 'seed-heartbeats');
    } else {
      logger.info('seed-heartbeats', 'heartbeat history already present; left untouched', { assetId: asset.assetId, recordCount: existing.length });
    }
  }
  await markCustomInactive(deps);
  logger.info('activate-preset', 'demo preset activated', { presetId });
  return dashboardStateFor(deps, preset);
}

/**
 * Apply one Judge Sandbox event to the active preset through C7 and persist the result. Nothing is stored if C7 rejects the event.
 * IN: deps: HandlerDeps; payload: unknown ({ event: SimulatedEvent }).
 * OUT: DashboardState for the updated preset (also stored as 'preset:active', `shift:<id>` and `sop:<sopId>`).
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-preset', 'PRESET_NOT_FOUND');
 *             storage errors from src/handlers/internal.ts; C7 SafeRangeErrors propagate unchanged.
 */
export async function injectSimulatedEvent(deps: HandlerDeps, payload?: unknown): Promise<DashboardState> {
  const { event: requested } = parsePayload(InjectEventPayloadSchema, payload);
  const stored = await loadActivePreset(deps);
  // shift:<id> holds the live checklist (e.g. steps signed via logStepCheck); preset:active only holds the seed snapshot.
  const liveShift = await readOptional(deps, shiftKey(stored.activeShift.shiftId), ShiftRecordSchema, 'load-shift');
  const preset = liveShift === undefined ? stored : { ...stored, activeShift: liveShift };
  // Sensor Spike scales with the asset's safe limit so it exceeds 100% on any plant (96.5 stays for limits <= 77.2).
  let event = requested;
  if (requested.type === 'SENSOR_SPIKE') {
    const assetId = requested.assetId;
    const kvsLimit = latestSensorLimit(await loadHeartbeats(deps, assetId), assetId);
    const limit = kvsLimit ?? latestSensorLimit(preset.heartbeats, assetId) ?? DEFAULT_SPIKE_LIMIT;
    // A caller-supplied reading that already exceeds the limit is kept; anything lower is raised to the dynamic spike.
    if (!(requested.payload.sensorValue > limit)) event = { ...requested, payload: { ...requested.payload, sensorValue: sensorSpikeValue(limit) } };
  }
  const applied = applySimulatedEvent(preset, event);
  const next = event.type === 'SENSOR_SPIKE' ? signSpikedStepOnTime(applied, event.payload.stepId) : applied;
  await writeKey(deps, presetActiveKey(), next, 'apply-event');
  await writeKey(deps, shiftKey(next.activeShift.shiftId), next.activeShift, 'apply-event');
  await writeKey(deps, sopFallbackKey(next.sop.sopId), next.sop, 'apply-event');
  await clearDriftReview(deps, next.activeShift.shiftId, 'apply-event');
  logger.info('apply-event', 'simulated event applied', { type: event.type, shiftId: event.shiftId });
  return dashboardStateFor(deps, next);
}

/**
 * "Clean Baseline (All Green)" scenario: reloads the active preset (default chemical) and makes every safety layer pass so judges can inject faults one at a time.
 * Sets sopVersionUsed to the latest approved version, clears waivers, replaces heartbeats:<assetId> with 6 clean days (0 min late, no missing steps, peak sensor ~75% of the limit),
 * clears asset maintenance/calibration warnings in the stored preset, schedules every step 1-4 h ahead of the clock and signs them all off on time.
 * Live Jira data still wins for Equipment: an open live ticket on the asset keeps that layer at WARN until it is closed.
 * IN: deps: HandlerDeps; payload: unknown (optional { presetId }, no extra keys; defaults to the stored active preset, else 'chemical').
 * OUT: DashboardState for the baseline (also stored as preset:active, shift:<id>, heartbeats:<assetId>, waivers:<shiftId>).
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); everything loadDemoPreset can throw; ('C8', 'clean-baseline', 'BASELINE_INVALID').
 */
export async function loadCleanBaseline(deps: HandlerDeps, payload?: unknown): Promise<DashboardState> {
  const { presetId: requested } = parsePayload(CleanBaselinePayloadSchema, payload ?? {});
  const stored = await readOptional(deps, presetActiveKey(), IndustryPresetSchema, 'load-preset');
  const customMeta = await readOptional(deps, customMetaKey(), CustomMetaSchema, 'load-custom');
  // With the custom plant active (and no demo preset requested) the baseline is built on the custom plant, never on a demo preset.
  const useCustom = requested === undefined && customMeta?.isCustomActive === true;
  const presetId = requested ?? stored?.presetId ?? 'chemical';
  const { preset: seeded } = useCustom ? await loadCustomScenario(deps) : await loadDemoPreset(deps, { presetId });
  const nowIso = deps.clock.nowIso();
  const nowMs = Date.parse(nowIso);
  const sop = seeded.sop;
  const steps = seeded.activeShift.steps.map((step, index) => {
    const scheduledAtIso = isoFromMs(nowMs + (index + 1) * HOUR_MS);
    return { ...step, scheduledAtIso, completedAtIso: nowIso, operatorId: SANDBOX_OPERATOR, sensorValue: null as number | null };
  });
  const assetId = seeded.activeShift.assetId;
  const limit = [...seeded.heartbeats].reverse().find((record) => record.assetId === assetId && record.sensorUpperLimit !== null)?.sensorUpperLimit ?? null;
  const safeReading = limit === null ? null : Math.round(limit * BASELINE_SENSOR_RATIO * 100) / 100;
  const sensorStep = steps[1] ?? steps[0];
  const withSensor = steps.map((step) => (step === sensorStep && safeReading !== null ? { ...step, sensorValue: safeReading } : step));
  const today = utcDate(nowIso);
  const heartbeats: HeartbeatRecord[] = Array.from({ length: BASELINE_DAYS }, (_, i) =>
    HeartbeatRecordSchema.parse({
      dateIso: utcDate(shiftIso(`${today}T00:00:00Z`, i - BASELINE_DAYS)),
      shiftId: `${seeded.activeShift.shiftId}-BASELINE-${i + 1}`,
      assetId,
      lateMinutes: 0,
      missingStepIds: [],
      maxSensorReading: safeReading,
      sensorUpperLimit: limit,
      activeWaiverCount: 0,
      auditStatus: 'OK',
    }),
  );
  const parsed = IndustryPresetSchema.safeParse({
    ...seeded,
    assets: seeded.assets.map((asset) => ({
      ...asset,
      operationalState: 'OPERATIONAL',
      openMaintenanceIssueKeys: [],
      calibrationDueIso: isoFromMs(nowMs + BASELINE_CALIBRATION_DAYS * DAY_MS),
    })),
    heartbeats: [...seeded.heartbeats.filter((record) => record.assetId !== assetId), ...heartbeats],
    activeShift: { ...seeded.activeShift, sopVersionUsed: sop.latestApprovedVersion, steps: withSensor },
  });
  if (!parsed.success) {
    throw c8Error('clean-baseline', 'BASELINE_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  const preset = parsed.data;
  const shiftId = preset.activeShift.shiftId;
  await writeKey(deps, presetActiveKey(), preset, 'clean-baseline');
  await writeKey(deps, shiftKey(shiftId), preset.activeShift, 'clean-baseline');
  await writeKey(deps, waiversKey(shiftId), [], 'clean-baseline');
  await clearDriftReview(deps, shiftId, 'clean-baseline');
  await writeKey(deps, heartbeatsKey(assetId), heartbeats, 'clean-baseline');
  for (const asset of preset.assets) {
    await writeKey(deps, assetFallbackKey(asset.assetId), asset, 'clean-baseline');
  }
  logger.info('clean-baseline', 'clean baseline loaded', { presetId, shiftId });
  return dashboardStateFor(deps, preset);
}
/**
 * Dashboard-triggered heartbeat audit for one asset, using the same append-and-publish path as the scheduled trigger.
 * A known asset without the active shift is audited with no shifts (C6 then reports "no active shifts").
 * IN: deps: HandlerDeps; payload: unknown ({ assetId: non-empty string }).
 * OUT: HeartbeatAuditSummary with a one-line message.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-preset', 'PRESET_NOT_FOUND');
 *             ('C8', 'load-asset', 'ASSET_NOT_FOUND'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND'); ('C8', 'publish-report', 'UPSTREAM_FAILED');
 *             storage errors from src/handlers/internal.ts; C6 SafeRangeErrors propagate unchanged.
 */
export async function triggerHeartbeatAudit(deps: HandlerDeps, payload?: unknown): Promise<HeartbeatAuditSummary> {
  const { assetId } = parsePayload(AuditPayloadSchema, payload);
  const preset = await loadActivePreset(deps);
  if (!preset.assets.some((asset) => asset.assetId === assetId)) {
    const registered = await readOptional(deps, assetFallbackKey(assetId), AssetStatusSchema, 'load-asset');
    if (registered === undefined) {
      throw c8Error('load-asset', 'ASSET_NOT_FOUND', `asset ${assetId} is not in the active preset or the asset registry`);
    }
  }
  const shifts = preset.activeShift.assetId === assetId ? [await loadShift(deps, preset.activeShift.shiftId)] : [];
  const outcome = await auditAndPublish(deps, assetId, shifts);
  return {
    message:
      `Heartbeat audit ${outcome.auditDateIso} for asset ${outcome.assetId}: ${outcome.heartbeatCount} shift(s) audited, ` +
      `${outcome.exceptionCount} exception(s). Daily Report published to Confluence (page ${outcome.publishedPageId}).`,
  };
}

/**
 * Create a PENDING waiver request for one step of a stored shift (C5) and append it to `waivers:<shiftId>`.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, stepId, reason, requestedBy }: strings, no extra keys; C5 enforces reason length).
 * OUT: the new PENDING WaiverRecord.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'request-waiver', 'STEP_NOT_FOUND' | 'WAIVER_ID_CONFLICT'); storage errors from src/handlers/internal.ts; C5 errors propagate unchanged.
 */
export async function requestWaiver(deps: HandlerDeps, payload?: unknown): Promise<WaiverRecord> {
  const { shiftId, stepId, reason, requestedBy } = parsePayload(RequestWaiverPayloadSchema, payload);
  const shift = await loadShift(deps, shiftId);
  if (!shift.steps.some((step) => step.stepId === stepId)) {
    throw c8Error('request-waiver', 'STEP_NOT_FOUND', `step ${stepId} is not in shift ${shiftId}`);
  }
  const existing = await loadWaivers(deps, shiftId);
  // The Forge id counter restarts on every invocation, so skip ids already stored for this shift.
  let waiverId = deps.ids.nextId('WVR');
  for (let attempt = 1; existing.some((waiver) => waiver.waiverId === waiverId); attempt += 1) {
    if (attempt >= MAX_ID_ATTEMPTS) {
      throw c8Error('request-waiver', 'WAIVER_ID_CONFLICT', `could not allocate an unused waiver id for shift ${shiftId}`);
    }
    waiverId = deps.ids.nextId('WVR');
  }
  const created = createWaiverRequest({ waiverId, shiftId, stepId, reason, requestedBy, nowIso: deps.clock.nowIso() });
  await writeKey(deps, waiversKey(shiftId), [...existing, created], 'request-waiver');
  logger.info('request-waiver', 'waiver requested', { shiftId, stepId, waiverId });
  return created;
}

/**
 * Approve a stored PENDING waiver (C5 enforces second person, SAFETY_OFFICER role and duration) and replace it in `waivers:<shiftId>`.
 * `approverRoles` comes from the caller payload (demo actor); the live Jira group lookup is a VERIFY item.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, waiverId, approverId, approverRoles: string[], durationMinutes: number }, no extra keys).
 * OUT: the updated APPROVED WaiverRecord.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-waiver', 'WAIVER_NOT_FOUND');
 *             storage errors from src/handlers/internal.ts; C5 SafeRangeErrors (SELF_APPROVAL, ROLE_REQUIRED, ...) propagate unchanged.
 */
export async function approveWaiver(deps: HandlerDeps, payload?: unknown): Promise<WaiverRecord> {
  const { shiftId, waiverId, approverId, approverRoles, durationMinutes } = parsePayload(ApproveWaiverPayloadSchema, payload);
  const existing = await loadWaivers(deps, shiftId);
  const target = existing.find((waiver) => waiver.waiverId === waiverId);
  if (target === undefined) {
    throw c8Error('load-waiver', 'WAIVER_NOT_FOUND', `waiver ${waiverId} is not stored for shift ${shiftId}`);
  }
  const approved = approveWaiverRequest({ waiver: target, approverId, approverRoles, durationMinutes, nowIso: deps.clock.nowIso() });
  await writeKey(deps, waiversKey(shiftId), existing.map((waiver) => (waiver.waiverId === waiverId ? approved : waiver)), 'approve-waiver');
  logger.info('approve-waiver', 'waiver approved', { shiftId, waiverId });
  return approved;
}

/**
 * Preview the live transition gate for the dashboard. Delegates to the C4 workflow validator handler with the stored waivers.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId: non-empty string }, no extra keys).
 * OUT: ValidationDecision exactly as returned by workflowValidator.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); every error of workflowValidator propagates unchanged.
 */
export async function checkWorkflowGate(deps: HandlerDeps, payload?: unknown): Promise<ValidationDecision> {
  const { shiftId } = parsePayload(CheckGatePayloadSchema, payload);
  return workflowValidator(deps, { shiftId });
}
/**
 * Explicit supervisor SOP adoption: records that the stored shift now runs the latest approved SOP revision.
 * This never bypasses C2 or C4. It only updates `sopVersionUsed`; C2 then compares that version with the latest approved one as usual.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId: non-empty string }, no extra keys).
 * OUT: DashboardState with the updated shift (stored at `shift:<shiftId>`, and mirrored into `preset:active` when it is the active shift).
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-preset', 'PRESET_NOT_FOUND'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'load-sop', 'SOP_NOT_FOUND' | 'UPSTREAM_FAILED' | 'UPSTREAM_INVALID'); ('C8', 'adopt-sop', 'SHIFT_INVALID'); storage errors from src/handlers/internal.ts.
 */
export async function acknowledgeLatestSop(deps: HandlerDeps, payload?: unknown): Promise<DashboardState> {
  const { shiftId } = parsePayload(AcknowledgeSopPayloadSchema, payload);
  const preset = await loadActivePreset(deps);
  const shift = await loadShift(deps, shiftId);
  const sop = await loadSop(deps, shift.sopId);
  // Revised step deadlines of the adopted version (e.g. C2 08:30 -> 08:20 in v2.1), from the seed when the loader offers them.
  const loadDeadlines = deps.seeds.loadStepDeadlines?.bind(deps.seeds);
  const deadlines =
    loadDeadlines !== undefined && shift.sopId === preset.sop.sopId
      ? await callUpstream('load-preset', `step deadlines ${preset.presetId} ${sop.latestApprovedVersion}`, () => loadDeadlines(preset.presetId, sop.latestApprovedVersion))
      : undefined;
  const parsed = ShiftRecordSchema.safeParse({ ...shift, sopVersionUsed: sop.latestApprovedVersion, steps: withDeadlines(shift.steps, deadlines) });
  if (!parsed.success) {
    throw c8Error('adopt-sop', 'SHIFT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  await writeKey(deps, shiftKey(shiftId), parsed.data, 'adopt-sop');
  const isActive = preset.activeShift.shiftId === shiftId;
  const nextPreset: IndustryPreset = isActive ? { ...preset, activeShift: { ...preset.activeShift, sopVersionUsed: sop.latestApprovedVersion, steps: withDeadlines(preset.activeShift.steps, deadlines) } } : preset;
  if (isActive) {
    await writeKey(deps, presetActiveKey(), nextPreset, 'adopt-sop');
  }
  logger.info('adopt-sop', 'latest SOP version adopted', { shiftId, sopId: sop.sopId, from: shift.sopVersionUsed, to: sop.latestApprovedVersion });
  return dashboardStateFor(deps, nextPreset);
}
/** Moves each step's scheduledAtIso to the given UTC time of day on the step's own date; steps without a deadline entry are unchanged. */
function withDeadlines<T extends { stepId: string; scheduledAtIso: string }>(steps: T[], deadlines: Readonly<Record<string, string>> | undefined): T[] {
  if (deadlines === undefined) return steps;
  return steps.map((step) => {
    const time = Object.hasOwn(deadlines, step.stepId) ? deadlines[step.stepId] : undefined;
    return time === undefined ? step : { ...step, scheduledAtIso: `${step.scheduledAtIso.slice(0, 10)}T${time}Z` };
  });
}
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const BASELINE_DAYS = 6;
const BASELINE_SENSOR_RATIO = 0.75;
const BASELINE_CALIBRATION_DAYS = 90;
const SANDBOX_OPERATOR = 'sandbox-operator';
const utcDate = (iso: string): string => iso.slice(0, 10);
/** ISO UTC string in the seed format (no ".000" milliseconds). */
const isoFromMs = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const shiftIso = (iso: string, days: number): string => isoFromMs(Date.parse(iso) + days * DAY_MS);
/** Whole UTC days from the preset's active shift date to the UTC date of nowIso. Positive when the clock is later. */
function wholeDayOffset(preset: IndustryPreset, nowIso: string): number {
  const first = preset.activeShift.steps[0];
  if (first === undefined) return 0;
  const shiftDay = Date.parse(`${utcDate(first.scheduledAtIso)}T00:00:00Z`);
  const today = Date.parse(`${utcDate(nowIso)}T00:00:00Z`);
  return Number.isFinite(shiftDay) && Number.isFinite(today) ? Math.round((today - shiftDay) / DAY_MS) : 0;
}
/**
 * Moves the seed's dates forward by the whole-day offset so the active shift belongs to today's UTC date (no false multi-hour lateness on a later live day).
 * Only a positive offset is applied: a clock on or before the seed date leaves the preset exactly as seeded.
 */
function alignToToday(preset: IndustryPreset, nowIso: string): IndustryPreset {
  const offset = wholeDayOffset(preset, nowIso);
  if (offset <= 0) return preset;
  return IndustryPresetSchema.parse({
    ...preset,
    assets: preset.assets.map((asset) => ({ ...asset, calibrationDueIso: shiftIso(asset.calibrationDueIso, offset) })),
    heartbeats: preset.heartbeats.map((record) => ({ ...record, dateIso: utcDate(shiftIso(`${record.dateIso}T00:00:00Z`, offset)) })),
    activeShift: { ...preset.activeShift, steps: preset.activeShift.steps.map((step) => ({ ...step, scheduledAtIso: shiftIso(step.scheduledAtIso, offset) })) },
  });
}
/** A sensor spike isolates the reading: an unsigned step is signed exactly on its deadline so no late sign-off is implied. */
function signSpikedStepOnTime(preset: IndustryPreset, stepId: string): IndustryPreset {
  const steps = preset.activeShift.steps.map((step) =>
    step.stepId === stepId && step.completedAtIso === null ? { ...step, completedAtIso: step.scheduledAtIso, operatorId: step.operatorId ?? SANDBOX_OPERATOR } : step,
  );
  const parsed = IndustryPresetSchema.safeParse({ ...preset, activeShift: { ...preset.activeShift, steps } });
  if (!parsed.success) {
    throw c8Error('apply-event', 'SHIFT_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}
async function dashboardStateFor(deps: HandlerDeps, preset: IndustryPreset): Promise<DashboardState> {
  // `shift:<id>` is the single source of truth for the live checklist; preset.activeShift is only the seed snapshot.
  const liveShift = await readOptional(deps, shiftKey(preset.activeShift.shiftId), ShiftRecordSchema, 'load-shift');
  const lastReadiness = await readOptional(deps, readinessKey(preset.activeShift.shiftId), ReadinessReportSchema, 'load-readiness');
  const custom = await readOptional(deps, customMetaKey(), CustomMetaSchema, 'load-custom');
  const staged = await readOptional(deps, customDraftKey(), StoredDraftSchema, 'load-draft');
  return {
    preset: liveShift === undefined ? preset : { ...preset, activeShift: liveShift },
    lastReadiness: lastReadiness === undefined ? null : lastReadiness,
    waivers: await loadWaivers(deps, preset.activeShift.shiftId),
    ...(staged === undefined ? {} : { stagedDraft: staged }),
    ...(custom === undefined
      ? {}
      : {
          hasCustomScenario: true,
          customInput: custom.customInput,
          isCustomActive: custom.isCustomActive,
          ...(custom.isCustomActive ? { customStepTitles: custom.stepTitles, customFacilityName: custom.facilityName } : {}),
        }),
  };
}

const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;
const SAFE_ID = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;
const VERSION = /^v?\d+(\.\d+){0,2}$/i;
const printable = (min: number, max: number) => z.string().trim().min(min).max(max).regex(PRINTABLE_ASCII, 'use printable ASCII characters only');
const safeId = z.string().trim().regex(SAFE_ID, 'use 2-32 characters: A-Z, 0-9, hyphen, underscore (starting with a letter or digit)');
const CUSTOM_PRESET_ID = 'chemical' as const;
const CUSTOM_HISTORY_DRIFT_LATE = [0, 0, 0, 15, 25, 40] as const;
const CUSTOM_DEMO_LINK_BASE = 'https://saferange-demo.atlassian.net/wiki/spaces/SAFERANGE/pages';

/** User-provided plant definition (Custom mode). Strict: unknown keys, bad ids and non-positive limits are rejected loudly. */
export const CustomScenarioInputSchema = z
  .strictObject({
    facilityName: printable(3, 80),
    batchName: printable(3, 80),
    assetId: safeId,
    assetName: printable(3, 80),
    sensorName: printable(2, 50),
    sensorUpperLimit: z.number().positive(),
    sopId: safeId,
    sopTitle: printable(3, 100),
    sopVersionUsed: z.string().trim().regex(VERSION, 'use a version such as v1.0'),
    sopLatestVersion: z.string().trim().regex(VERSION, 'use a version such as v1.1'),
    baselineMode: z.enum(['CLEAN', 'DRIFT_WARNING']),
    steps: z
      .array(
        z.strictObject({
          stepId: z.string().trim().regex(/^[A-Z][A-Z0-9_-]{0,15}$/, 'use a short id such as S1'),
          title: printable(3, 80),
          dueOffsetMinutes: z.number().int().min(15).max(720),
        }),
      )
      .min(2)
      .max(6),
  })
  .superRefine((input, ctx) => {
    const ids = input.steps.map((s) => s.stepId);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', path: ['steps'], message: 'step ids must be unique' });
  });
export type CustomScenarioInput = z.infer<typeof CustomScenarioInputSchema>;

const CustomMetaSchema = z.strictObject({
  isCustom: z.literal(true),
  isCustomActive: z.boolean(),
  facilityName: NonEmptyString,
  sensorName: NonEmptyString,
  stepTitles: z.record(z.string(), z.string()),
  customInput: CustomScenarioInputSchema,
});
type CustomMeta = z.infer<typeof CustomMetaSchema>;
const StoredDraftSchema = z.strictObject({ draft: CustomScenarioInputSchema, stagedAtIso: NonEmptyString, source: z.literal('ROVO') });

/** Complete contract-valid preset for a user plant, anchored to nowIso. The presetId is a demo id only because IndustryPresetSchema requires one. */
function buildCustomPreset(input: CustomScenarioInput, nowIso: string): IndustryPreset {
  const nowMs = Math.floor(Date.parse(nowIso) / 1000) * 1000;
  const shiftId = `${input.assetId}-01`;
  const today = utcDate(isoFromMs(nowMs));
  const reading = Math.round(input.sensorUpperLimit * BASELINE_SENSOR_RATIO * 100) / 100;
  const late = input.baselineMode === 'DRIFT_WARNING' ? CUSTOM_HISTORY_DRIFT_LATE : [0, 0, 0, 0, 0, 0];
  const changed = input.sopVersionUsed.trim() === input.sopLatestVersion.trim() ? [] : [input.steps[0]?.stepId ?? ''];
  return IndustryPresetSchema.parse({
    presetId: CUSTOM_PRESET_ID,
    assets: [{ assetId: input.assetId, name: input.assetName, operationalState: 'OPERATIONAL', calibrationDueIso: isoFromMs(nowMs + 365 * DAY_MS), openMaintenanceIssueKeys: [] }],
    sop: { sopId: input.sopId, title: input.sopTitle, latestApprovedVersion: input.sopLatestVersion, requiredStepIds: input.steps.map((s) => s.stepId), changedStepIds: changed },
    heartbeats: late.map((lateMinutes, i) => ({
      dateIso: utcDate(shiftIso(`${today}T00:00:00Z`, i - BASELINE_DAYS)),
      shiftId: `${shiftId}-HIST-${i + 1}`,
      assetId: input.assetId,
      lateMinutes,
      missingStepIds: [],
      maxSensorReading: reading,
      sensorUpperLimit: input.sensorUpperLimit,
      activeWaiverCount: 0,
      auditStatus: 'OK',
    })),
    activeShift: {
      shiftId,
      batchName: input.batchName,
      assetId: input.assetId,
      sopId: input.sopId,
      sopVersionUsed: input.sopVersionUsed,
      stage: 'ACTIVE',
      steps: input.steps.map((s, i) => ({ stepId: s.stepId, order: i + 1, completedAtIso: null, operatorId: null, sensorValue: null, scheduledAtIso: isoFromMs(nowMs + s.dueOffsetMinutes * 60_000) })),
    },
    twgLinks: [{ sourceAssetId: input.assetId, targetType: 'CONFLUENCE_SOP', targetId: input.sopId, title: `${input.sopId} - ${input.sopTitle} (${input.sopLatestVersion})`, url: `${CUSTOM_DEMO_LINK_BASE}/custom-${input.sopId}` }],
  });
}

/** Writes a preset as the active scenario with a clean slate (waivers, drift review and stale readiness removed). Custom heartbeats replace the stored history of the custom asset. */
async function activateCustomPreset(deps: HandlerDeps, preset: IndustryPreset, step: string): Promise<void> {
  const shiftId = preset.activeShift.shiftId;
  await writeKey(deps, presetActiveKey(), preset, step);
  await writeKey(deps, shiftKey(shiftId), preset.activeShift, step);
  await writeKey(deps, waiversKey(shiftId), [], step);
  await clearDriftReview(deps, shiftId, step);
  try {
    await deps.storage.delete(readinessKey(shiftId));
  } catch (cause) {
    throw c8Error(step, 'STORAGE_FAILED', `could not delete readiness:${shiftId}: ${cause instanceof Error ? cause.message : String(cause)}`, cause);
  }
  await writeKey(deps, sopFallbackKey(preset.sop.sopId), preset.sop, step);
  for (const asset of preset.assets) {
    await writeKey(deps, assetFallbackKey(asset.assetId), asset, step);
    await writeKey(deps, twgFallbackKey(asset.assetId), preset.twgLinks.filter((link) => link.sourceAssetId === asset.assetId), step);
    await writeKey(deps, heartbeatsKey(asset.assetId), preset.heartbeats.filter((record) => record.assetId === asset.assetId), step);
  }
}

/** Marks a saved custom plant as inactive (demo preset loaded) without deleting `preset:custom` or the metadata. */
async function markCustomInactive(deps: HandlerDeps): Promise<void> {
  const meta = await readOptional(deps, customMetaKey(), CustomMetaSchema, 'load-custom');
  if (meta !== undefined && meta.isCustomActive) {
    await writeKey(deps, customMetaKey(), { ...meta, isCustomActive: false }, 'activate-preset');
  }
}

/** Asset ids of the bundled demo presets: a custom plant must not reuse them, because demo heartbeat history is never overwritten. */
async function demoAssetIds(deps: HandlerDeps): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const presetId of PresetIdSchema.options) {
    const raw = await callUpstream('load-preset', `seed preset ${presetId}`, () => deps.seeds.loadPreset(presetId));
    if (raw === undefined || raw === null) continue;
    for (const asset of parseIndustryPreset(raw).assets) ids.add(asset.assetId);
  }
  return ids;
}

async function assertNotReserved(deps: HandlerDeps, assetId: string, step: string): Promise<void> {
  if ((await demoAssetIds(deps)).has(assetId)) {
    throw c8Error(step, 'CUSTOM_ID_RESERVED', `asset id ${assetId} belongs to a demo preset; choose a different asset id`);
  }
}

/** Deletes a key (never writes null; live KVS rejects it). */
async function deleteKey(deps: HandlerDeps, key: StorageKey, step: string): Promise<void> {
  try {
    await deps.storage.delete(key);
  } catch (cause) {
    throw c8Error(step, 'STORAGE_FAILED', `could not delete ${key}: ${cause instanceof Error ? cause.message : String(cause)}`, cause);
  }
}

async function activateCustomInput(deps: HandlerDeps, input: CustomScenarioInput, step: string): Promise<DashboardState> {
  const preset = buildCustomPreset(input, deps.clock.nowIso());
  const meta: CustomMeta = {
    isCustom: true,
    isCustomActive: true,
    facilityName: input.facilityName,
    sensorName: input.sensorName,
    stepTitles: Object.fromEntries(input.steps.map((s) => [s.stepId, s.title])),
    customInput: input,
  };
  await writeKey(deps, customPresetKey(), preset, step);
  await writeKey(deps, customMetaKey(), meta, step);
  await activateCustomPreset(deps, preset, step);
  logger.info(step, 'custom plant activated', { assetId: input.assetId, shiftId: preset.activeShift.shiftId });
  return dashboardStateFor(deps, preset);
}

/**
 * Save a user-defined plant (facility, equipment, SOP, sensor limit, checklist steps) and make it the active scenario.
 * Builds a contract-valid preset anchored to the injected clock (steps due now + offset, calibration due in one year, 6 history days per baselineMode)
 * and stores it as `preset:custom` (kept when demo presets are loaded later), plus `custom:meta`; waivers and drift review of the shift are reset.
 * IN: deps: HandlerDeps; payload: unknown (CustomScenarioInput, no extra keys).
 * OUT: DashboardState of the custom plant with isCustomActive, hasCustomScenario, customStepTitles and customFacilityName.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'save-custom', 'CUSTOM_ID_RESERVED' | 'PRESET_INVALID'); storage errors from src/handlers/internal.ts.
 */
export async function saveCustomScenario(deps: HandlerDeps, payload?: unknown): Promise<DashboardState> {
  const input = parsePayload(CustomScenarioInputSchema, payload);
  await assertNotReserved(deps, input.assetId, 'save-custom');
  // Approving or saving a custom plant consumes any staged Rovo draft (before the state is read back).
  await deleteKey(deps, customDraftKey(), 'save-custom');
  return activateCustomInput(deps, input, 'save-custom');
}

/**
 * Re-activate the saved custom plant (after the user switched to a demo preset), re-anchoring all dates to the injected clock and resetting waivers and drift review.
 * IN: deps: HandlerDeps; payload is ignored.
 * OUT: DashboardState of the custom plant.
 * FAILS-WITH: SafeRangeError('C8', 'load-custom', 'CUSTOM_NOT_FOUND'); storage errors from src/handlers/internal.ts.
 */
export async function loadCustomScenario(deps: HandlerDeps): Promise<DashboardState> {
  const saved = await readOptional(deps, customPresetKey(), IndustryPresetSchema, 'load-custom');
  const meta = await readOptional(deps, customMetaKey(), CustomMetaSchema, 'load-custom');
  if (saved === undefined || meta === undefined) {
    throw c8Error('load-custom', 'CUSTOM_NOT_FOUND', 'no custom plant has been saved yet; use + Add Your Data first');
  }
  return activateCustomInput(deps, meta.customInput, 'load-custom');
}

const optionalText = z.preprocess((v) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v), z.string().trim().optional());
const optionalNumber = z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v === null || v === '' ? undefined : v), z.number().optional());
const StageDraftPayloadSchema = z.object({
  facilityName: optionalText,
  batchName: optionalText,
  assetId: optionalText,
  assetName: optionalText,
  sensorName: optionalText,
  sensorUpperLimit: optionalNumber,
  sopId: optionalText,
  sopTitle: optionalText,
  sopVersionUsed: optionalText,
  sopLatestVersion: optionalText,
  baselineMode: optionalText,
  step1Title: optionalText,
  step2Title: optionalText,
  step3Title: optionalText,
  step4Title: optionalText,
});
const STAGE_STEP_OFFSETS = [60, 120, 180, 240] as const;
/** Upper-cases an id and turns every run of characters outside [A-Z0-9_-] into one hyphen. */
const sanitizeId = (raw: string | undefined): string | undefined => raw?.toUpperCase().replace(/[^A-Z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '');

/**
 * Rovo action stage-custom-draft: validates a custom plant described with flat primitives and stores it as `custom:draft` for human approval.
 * Never touches `preset:active`, `preset:custom` or any shift data; the plant only goes live when a person clicks "Approve & Load" on the dashboard.
 * IN: deps: HandlerDeps; payload: unknown (flat strings/number: facilityName, assetName, assetId, sensorName, sensorUpperLimit, sopId, sopTitle, step1Title..step4Title; optional batchName, sopVersionUsed, sopLatestVersion, baselineMode). Ids are upper-cased and sanitized; steps S1..S4 are due +60/+120/+180/+240 min.
 * OUT: { staged: true, summary, draft } where summary tells the user to review and approve the draft in the SafeRange Control Room.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID') naming each bad field (including fewer than 2 step titles); ('C8', 'stage-custom-draft', 'CUSTOM_ID_RESERVED'); storage errors from src/handlers/internal.ts.
 */
export async function stageCustomDraft(deps: HandlerDeps, payload?: unknown): Promise<{ staged: true; summary: string; draft: CustomScenarioInput }> {
  const flat = parsePayload(StageDraftPayloadSchema, payload ?? {});
  const titles = [flat.step1Title, flat.step2Title, flat.step3Title, flat.step4Title].filter((title): title is string => title !== undefined && title !== '');
  if (titles.length < 2) {
    throw c8Error('validate-payload', 'PAYLOAD_INVALID', `steps: at least 2 step titles are required (got ${titles.length}); provide step1Title and step2Title`);
  }
  const draft = parsePayload(CustomScenarioInputSchema, {
    facilityName: flat.facilityName,
    batchName: flat.batchName ?? (flat.facilityName === undefined ? undefined : `${flat.facilityName} Shift 01`),
    assetId: sanitizeId(flat.assetId),
    assetName: flat.assetName,
    sensorName: flat.sensorName,
    sensorUpperLimit: flat.sensorUpperLimit,
    sopId: sanitizeId(flat.sopId),
    sopTitle: flat.sopTitle,
    sopVersionUsed: flat.sopVersionUsed ?? 'v1.0',
    sopLatestVersion: flat.sopLatestVersion ?? 'v1.0',
    baselineMode: flat.baselineMode ?? 'CLEAN',
    steps: titles.map((title, i) => ({ stepId: `S${i + 1}`, title, dueOffsetMinutes: STAGE_STEP_OFFSETS[i] })),
  });
  await assertNotReserved(deps, draft.assetId, 'stage-custom-draft');
  const stored: StagedDraft = { draft, stagedAtIso: deps.clock.nowIso(), source: 'ROVO' };
  await writeKey(deps, customDraftKey(), stored, 'stage-custom-draft');
  logger.info('stage-custom-draft', 'custom draft staged for human review', { assetId: draft.assetId, stepCount: draft.steps.length });
  return {
    staged: true,
    summary: `Staged a draft for "${draft.facilityName}" (asset ${draft.assetId}, SOP ${draft.sopId}, ${draft.steps.length} checklist steps). It is not active yet: open the SafeRange Control Room, review the "Rovo Draft Ready for Review" card and click "Approve & Load Into Control Room". A human supervisor decides.`,
    draft,
  };
}

/**
 * The staged Rovo draft, if any.
 * IN: deps: HandlerDeps.
 * OUT: the stored { draft, stagedAtIso, source } or null.
 * FAILS-WITH: SafeRangeError('C8', 'load-draft', 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function getStagedDraft(deps: HandlerDeps): Promise<StagedDraft | null> {
  return (await readOptional(deps, customDraftKey(), StoredDraftSchema, 'load-draft')) ?? null;
}

/**
 * Discard the staged Rovo draft (deletes `custom:draft`; never writes null). Active data is untouched.
 * IN: deps: HandlerDeps.
 * OUT: { cleared: true }.
 * FAILS-WITH: SafeRangeError('C8', 'dismiss-draft', 'STORAGE_FAILED').
 */
export async function dismissStagedDraft(deps: HandlerDeps): Promise<{ cleared: true }> {
  await deleteKey(deps, customDraftKey(), 'dismiss-draft');
  return { cleared: true };
}
const OBSERVATION_TYPES = ['SENSOR_READING', 'SOP_UPDATE', 'EQUIPMENT_HOLD', 'LATE_CHECK'] as const;
const blankToUndefined = (v: unknown): unknown => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v);
const LogObservationPayloadSchema = z.object({
  observationType: z.enum(OBSERVATION_TYPES),
  note: z.string().trim().min(5).max(240),
  numericValue: z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : blankToUndefined(v)), z.number().finite().positive().optional()),
  newSopVersion: z.preprocess((v) => (typeof v === 'string' ? blankToUndefined(v.trim()) : blankToUndefined(v)), z.string().regex(/^v?\d+\.\d+$/).optional()),
  stepId: z.preprocess((v) => (typeof v === 'string' ? blankToUndefined(v.trim()) : blankToUndefined(v)), z.string().optional()),
});
const DEFAULT_LATE_MINUTES = 50;
const OBSERVATION_OPERATOR = 'field-observation';

/** v1.0 -> v1.1 (keeps a leading "v"). Throws SOP_VERSION_UNPARSEABLE when the stored version is not major.minor. */
function bumpMinorVersion(version: string): string {
  const match = /^(v?)(\d+)\.(\d+)$/.exec(version.trim());
  if (match === null) {
    throw c8Error('log-observation', 'SOP_VERSION_UNPARSEABLE', `cannot auto-bump SOP version "${version}"; provide newSopVersion such as v1.1`);
  }
  return `${match[1] ?? ''}${match[2] ?? '0'}.${Number(match[3] ?? '0') + 1}`;
}

/**
 * Rovo action log-shift-observation: records a real field observation on the active shift so the Swiss Cheese layers react, without the Judge Sandbox.
 * Never resolves anything: it only writes the observation (sensor reading, late sign-off, SOP revision, equipment hold) and deletes `drift-review:<shiftId>`.
 * A human reviews the resulting Readiness Check in the SafeRange Control Room and resolves holds there.
 * IN: deps: HandlerDeps; payload: unknown ({ observationType, note: 5-240 chars, numericValue?, newSopVersion?, stepId? }).
 * OUT: { recorded: true, observationType, assetId, shiftId, readinessStatus, summary }.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-preset', 'PRESET_NOT_FOUND'); ('C8', 'log-observation', 'STEP_NOT_FOUND' | 'SHIFT_INVALID' | 'SOP_VERSION_UNPARSEABLE'); everything runReadinessCheck can throw.
 */
export async function logShiftObservation(
  deps: HandlerDeps,
  payload?: unknown,
): Promise<{ recorded: true; observationType: (typeof OBSERVATION_TYPES)[number]; assetId: string; shiftId: string; readinessStatus: ReadinessReport['status']; summary: string }> {
  const input = parsePayload(LogObservationPayloadSchema, payload ?? {});
  const stored = await loadActivePreset(deps);
  const liveShift = await readOptional(deps, shiftKey(stored.activeShift.shiftId), ShiftRecordSchema, 'load-shift');
  const shift = liveShift ?? stored.activeShift;
  const { shiftId, assetId } = shift;
  let nextPreset: IndustryPreset;
  let detail: string;
  if (input.observationType === 'SENSOR_READING' || input.observationType === 'LATE_CHECK') {
    const target = input.stepId === undefined ? shift.steps[0] : shift.steps.find((step) => step.stepId === input.stepId);
    if (target === undefined) {
      throw c8Error('log-observation', 'STEP_NOT_FOUND', `step ${input.stepId ?? '(first)'} is not in shift ${shiftId}`);
    }
    let changed: ShiftRecord['steps'][number];
    if (input.observationType === 'SENSOR_READING') {
      const limit = latestSensorLimit(await loadHeartbeats(deps, assetId), assetId) ?? latestSensorLimit(stored.heartbeats, assetId) ?? DEFAULT_SPIKE_LIMIT;
      const reading = input.numericValue ?? sensorSpikeValue(limit);
      changed = { ...target, sensorValue: reading, completedAtIso: target.completedAtIso ?? target.scheduledAtIso, operatorId: target.operatorId ?? OBSERVATION_OPERATOR };
      detail = `sensor reading ${reading} on step ${target.stepId}`;
    } else {
      const lateMinutes = input.numericValue ?? DEFAULT_LATE_MINUTES;
      changed = { ...target, completedAtIso: isoFromMs(Date.parse(target.scheduledAtIso) + lateMinutes * 60_000), operatorId: target.operatorId ?? OBSERVATION_OPERATOR };
      detail = `step ${target.stepId} signed ${lateMinutes} min after its due time`;
    }
    const parsed = ShiftRecordSchema.safeParse({ ...shift, steps: shift.steps.map((step) => (step.stepId === target.stepId ? changed : step)) });
    if (!parsed.success) {
      throw c8Error('log-observation', 'SHIFT_INVALID', z.prettifyError(parsed.error), parsed.error);
    }
    nextPreset = { ...stored, activeShift: parsed.data };
    await writeKey(deps, shiftKey(shiftId), parsed.data, 'log-observation');
  } else if (input.observationType === 'SOP_UPDATE') {
    const sop = await loadSop(deps, shift.sopId);
    const version = input.newSopVersion ?? bumpMinorVersion(sop.latestApprovedVersion);
    await writeKey(deps, sopFallbackKey(sop.sopId), { ...sop, latestApprovedVersion: version }, 'log-observation');
    nextPreset = { ...stored, activeShift: shift, sop: { ...stored.sop, latestApprovedVersion: version } };
    detail = `SOP ${sop.sopId} revised to ${version}`;
  } else {
    const asset = await loadAsset(deps, assetId);
    await writeKey(deps, assetFallbackKey(assetId), { ...asset, operationalState: 'OUT_OF_SERVICE' }, 'log-observation');
    nextPreset = { ...stored, activeShift: shift, assets: stored.assets.map((a) => (a.assetId === assetId ? { ...a, operationalState: 'OUT_OF_SERVICE' } : a)) };
    detail = `equipment ${assetId} placed on maintenance hold (OUT_OF_SERVICE)`;
  }
  await writeKey(deps, presetActiveKey(), nextPreset, 'log-observation');
  await clearDriftReview(deps, shiftId, 'log-observation');
  const report = await runReadinessCheck(deps, { shiftId, assetId });
  logger.info('log-observation', 'field observation recorded', { observationType: input.observationType, shiftId, assetId, status: report.status });
  return {
    recorded: true,
    observationType: input.observationType,
    assetId,
    shiftId,
    readinessStatus: report.status,
    summary: `Recorded ${detail} on shift ${shiftId}. Readiness Check status is now ${report.status}. Open the SafeRange Control Room and click "Run Readiness Check" to review the layers and resolve any hold. A human shift supervisor reviews and decides next steps.`,
  };
}

const ClearEquipmentPayloadSchema = z.strictObject({
  shiftId: NonEmptyString,
  assetId: NonEmptyString,
  reviewerId: z.string().trim().min(1),
  reviewerRoles: z.array(z.string()),
  reason: z.string().trim().min(10),
});

/**
 * Safety Officer sign-off that equipment is ready again: restores the active asset to OPERATIONAL (asset registry and preset:active), then re-runs the Readiness Check.
 * A live open Jira issue on the asset still shows as WARN from runtime data. Only a SAFETY_OFFICER may do this (same governance as acknowledgeDriftHold).
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, assetId, reviewerId, reviewerRoles: string[], reason: >= 10 chars }, no extra keys).
 * OUT: the refreshed ReadinessReport.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'unauthorized', 'ROLE_REQUIRED'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND' | 'ASSET_MISMATCH'); everything runReadinessCheck can throw.
 */
export async function clearEquipmentHold(deps: HandlerDeps, payload?: unknown): Promise<ReadinessReport> {
  const { shiftId, assetId, reviewerId, reviewerRoles } = parsePayload(ClearEquipmentPayloadSchema, payload);
  if (!reviewerRoles.includes('SAFETY_OFFICER')) {
    throw c8Error('unauthorized', 'ROLE_REQUIRED', 'verifying equipment ready requires the SAFETY_OFFICER role');
  }
  const shift = await loadShift(deps, shiftId);
  if (shift.assetId !== assetId) {
    throw c8Error('load-shift', 'ASSET_MISMATCH', `shift ${shiftId} runs on asset ${shift.assetId}, not ${assetId}`);
  }
  const asset = await loadAsset(deps, assetId);
  await writeKey(deps, assetFallbackKey(assetId), { ...asset, operationalState: 'OPERATIONAL' }, 'clear-equipment');
  const stored = await readOptional(deps, presetActiveKey(), IndustryPresetSchema, 'load-preset');
  if (stored !== undefined) {
    await writeKey(deps, presetActiveKey(), { ...stored, assets: stored.assets.map((a) => (a.assetId === assetId ? { ...a, operationalState: 'OPERATIONAL' } : a)) }, 'clear-equipment');
  }
  logger.info('clear-equipment', 'equipment verified ready by safety officer', { shiftId, assetId, reviewerId });
  return runReadinessCheck(deps, { shiftId, assetId });
}

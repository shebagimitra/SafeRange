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
import { ReadinessReportSchema, type ReadinessReport } from '../contracts/readiness';
import { PresetIdSchema, SimulatedEventSchema, type IndustryPreset } from '../contracts/sandbox';
import { ShiftRecordSchema, type ShiftRecord } from '../contracts/shift';
import type { ValidationDecision } from '../contracts/validation';
import type { WaiverRecord } from '../contracts/waiver';
import {
  assetFallbackKey,
  heartbeatsKey,
  presetActiveKey,
  readinessKey,
  shiftKey,
  sopFallbackKey,
  twgFallbackKey,
  waiversKey,
  type HandlerDeps,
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
  const report = evaluateReadiness({
    shiftId,
    asset,
    sopCheck: verifySopRevision(shift, latestSop),
    drift: assessDrift(assetId, heartbeats),
    twgLinks,
    nowIso: deps.clock.nowIso(),
  });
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
 * Record a completed step sign-off on a stored shift, stamped with the injected clock.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId, stepId, operatorId: non-empty strings; sensorValue: finite number | null }).
 * OUT: the updated, validated ShiftRecord (also stored at `shift:<shiftId>`); other steps are unchanged.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'log-step', 'STEP_NOT_FOUND' | 'STEP_ALREADY_COMPLETED' | 'SHIFT_INVALID'); storage errors from src/handlers/internal.ts.
 */
export async function logStepCheck(deps: HandlerDeps, payload?: unknown): Promise<ShiftRecord> {
  const { shiftId, stepId, operatorId, sensorValue } = parsePayload(LogStepPayloadSchema, payload);
  const shift = await loadShift(deps, shiftId);
  const target = shift.steps.find((step) => step.stepId === stepId);
  if (target === undefined) {
    throw c8Error('log-step', 'STEP_NOT_FOUND', `step ${stepId} is not in shift ${shiftId}`);
  }
  if (target.completedAtIso !== null) {
    throw c8Error('log-step', 'STEP_ALREADY_COMPLETED', `step ${stepId} of shift ${shiftId} was already signed off at ${target.completedAtIso}`);
  }
  const completedAtIso = deps.clock.nowIso();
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
  const preset = parseIndustryPreset(raw);
  await writeKey(deps, presetActiveKey(), preset, 'activate-preset');
  await writeKey(deps, shiftKey(preset.activeShift.shiftId), preset.activeShift, 'activate-preset');
  // Clean slate for judges: waivers from an earlier run of this shift must not survive a preset reload.
  await writeKey(deps, waiversKey(preset.activeShift.shiftId), [], 'activate-preset');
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
  const { event } = parsePayload(InjectEventPayloadSchema, payload);
  const stored = await loadActivePreset(deps);
  // shift:<id> holds the live checklist (e.g. steps signed via logStepCheck); preset:active only holds the seed snapshot.
  const liveShift = await readOptional(deps, shiftKey(stored.activeShift.shiftId), ShiftRecordSchema, 'load-shift');
  const preset = liveShift === undefined ? stored : { ...stored, activeShift: liveShift };
  const next = applySimulatedEvent(preset, event);
  await writeKey(deps, presetActiveKey(), next, 'apply-event');
  await writeKey(deps, shiftKey(next.activeShift.shiftId), next.activeShift, 'apply-event');
  await writeKey(deps, sopFallbackKey(next.sop.sopId), next.sop, 'apply-event');
  logger.info('apply-event', 'simulated event applied', { type: event.type, shiftId: event.shiftId });
  return dashboardStateFor(deps, next);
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
async function dashboardStateFor(deps: HandlerDeps, preset: IndustryPreset): Promise<DashboardState> {
  // `shift:<id>` is the single source of truth for the live checklist; preset.activeShift is only the seed snapshot.
  const liveShift = await readOptional(deps, shiftKey(preset.activeShift.shiftId), ShiftRecordSchema, 'load-shift');
  const lastReadiness = await readOptional(deps, readinessKey(preset.activeShift.shiftId), ReadinessReportSchema, 'load-readiness');
  return {
    preset: liveShift === undefined ? preset : { ...preset, activeShift: liveShift },
    lastReadiness: lastReadiness === undefined ? null : lastReadiness,
    waivers: await loadWaivers(deps, preset.activeShift.shiftId),
  };
}

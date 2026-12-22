/**
 * PURPOSE: Seed normalizer. Deterministically maps the raw seed/*.json files (chemical, nuclear, explosives) onto the IndustryPreset contract.
 * INPUT: unknown raw seed JSON (one file, already parsed) and, for the loader helper, a record of raw seeds keyed by PresetId.
 * OUTPUT: IndustryPreset validated against IndustryPresetSchema (so it always passes C7 parseIndustryPreset); the raw input is never mutated.
 * CALLED BY: tests/integration/vertical-slice.test.ts, static/dashboard mock bridge, and the Forge wiring that supplies HandlerDeps.seeds (P5).
 * CALLS: zod, src/contracts/*, src/shared/atlassian-clients.ts (type only), src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/integration/vertical-slice.test.ts, seed/*.json (rule text, enum values), and the 'SEED' log lines.
 */
import { z } from 'zod';
import { IsoDate, NonEmptyString } from '../contracts/common';
import type { AssetStatus, OperationalState } from '../contracts/asset';
import type { HeartbeatRecord } from '../contracts/heartbeat';
import { IndustryPresetSchema, PresetIdSchema, type IndustryPreset, type PresetId } from '../contracts/sandbox';
import type { ShiftRecord } from '../contracts/shift';
import type { SopMetadata } from '../contracts/sop';
import type { TwgLink } from '../contracts/twg';
import type { SeedLoader } from '../shared/atlassian-clients';
import { SafeRangeError, type SafeRangeComponent } from '../shared/errors';
import { createLogger } from '../shared/logger';

const logger = createLogger('SEED');
const SEED_COMPONENT: SafeRangeComponent = 'SEED';

const MS_PER_DAY = 86_400_000;
const SECONDS_PER_MINUTE = 60;
/** Assets with no calibration schedule (lastCalibrationDate and nextCalibrationDue both null) get evaluationDate + this many days. Must exceed calibrationDueSoonDays. */
const NO_CALIBRATION_HORIZON_DAYS = 365;
const SEED_URL_BASE = 'https://saferange-demo.atlassian.net';

/** Raw presetId -> contract PresetId. Every id present in seed/*.json is listed; anything else throws. */
const PRESET_ID_MAP: Readonly<Record<string, PresetId>> = {
  chemical_manufacturing: 'chemical',
  nuclear_power: 'nuclear',
  energetics_manufacturing: 'explosives',
};
/** Raw asset status -> AssetStatus.operationalState. Anything else throws. */
const ASSET_STATUS_MAP: Readonly<Record<string, OperationalState>> = {
  in_service: 'OPERATIONAL',
  minor_maintenance_open: 'MAINTENANCE_OPEN',
};
/** Raw maintenance ticket status -> whether the ticket counts as an open maintenance issue. Anything else throws. */
const TICKET_STATUS_OPEN: Readonly<Record<string, boolean>> = { open: true };
/** Raw ticket severities understood by the normalizer. Anything else throws. */
const KNOWN_TICKET_SEVERITIES: readonly string[] = ['minor'];

const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/, { message: 'must be HH:mm:ss' });
const NullableDate = IsoDate.nullable();

const RawSensorThresholdSchema = z.strictObject({
  readingKey: NonEmptyString,
  unit: NonEmptyString,
  minInclusive: z.number(),
  maxInclusive: z.number(),
});
const RawStepSchema = z.strictObject({
  order: z.number().int().positive(),
  stepId: NonEmptyString,
  instruction: NonEmptyString,
  assetId: NonEmptyString.optional(),
  sensorThreshold: RawSensorThresholdSchema.optional(),
  signoffDeadlineByVersion: z.record(z.string(), TimeOfDay),
  critical: z.literal(true).optional(),
  changedBetweenVersions: z.boolean(),
  revisionSummary: NonEmptyString.optional(),
});
const RawHeartbeatSchema = z.strictObject({
  date: IsoDate,
  shiftId: NonEmptyString,
  assetId: NonEmptyString,
  sopVersionUsed: NonEmptyString,
  stepTimestamps: z.record(z.string(), TimeOfDay),
  sensorReadings: z.record(z.string(), z.number()),
  status: z.string(),
});
/** evaluationRules is pinned to the exact rules this normalizer implements; a changed rule text must be reviewed, not guessed. */
const RawRulesSchema = z.strictObject({
  timestampFormat: z.literal('HH:mm:ss on the heartbeat date in UTC'),
  stepTimestampMeaning: z.literal('Time the operator submitted the sign-off'),
  deadlineComparison: z.literal('A sign-off exactly at its deadline is on time.'),
  delayCalculation: z.literal(
    "Subtract the deadline in the heartbeat's recorded SOP version from the sign-off time, with a minimum delay of zero.",
  ),
  driftRule: z.strictObject({
    consecutiveLateShifts: z.literal(3),
    requireIncreasingDelay: z.literal(true),
    groupBy: z.tuple([z.literal('assetId'), z.literal('criticalStepId')]),
  }),
  revisionRule: z.literal(
    'Flag a revision gap when activeShift.sopVersionUsed differs from sop.currentVersion. Use stable step IDs to identify the changed requirement.',
  ),
  calibrationDueSoonDays: z.number().int().nonnegative(),
  heartbeatStatuses: z.tuple([z.literal('complete_on_time'), z.literal('complete_with_late_check')]),
});
const RawSeedSchema = z.strictObject({
  schemaVersion: z.literal('1.0'),
  dataClassification: z.literal('synthetic_training_data'),
  scope: NonEmptyString,
  evaluationDate: IsoDate,
  timeZone: z.literal('UTC'),
  evaluationRules: RawRulesSchema,
  presetId: z.string(),
  industry: NonEmptyString,
  scenario: NonEmptyString,
  terminologyReference: z.url().optional(),
  assets: z.array(
    z.strictObject({
      id: NonEmptyString,
      name: NonEmptyString,
      type: NonEmptyString,
      status: z.string(),
      lastCalibrationDate: NullableDate,
      nextCalibrationDue: NullableDate,
      ownerRole: NonEmptyString,
    }),
  ),
  sop: z.strictObject({
    sopId: NonEmptyString,
    title: NonEmptyString,
    currentVersion: NonEmptyString,
    previousVersion: NonEmptyString,
    currentVersionEffectiveDate: IsoDate,
    criticalStepId: NonEmptyString,
    steps: z.array(RawStepSchema).min(1),
  }),
  historicalHeartbeats: z.array(RawHeartbeatSchema),
  activeShift: z.strictObject({
    shiftId: NonEmptyString,
    date: IsoDate,
    batchName: NonEmptyString,
    linkedAssetId: NonEmptyString,
    sopVersionUsed: NonEmptyString,
    maintenanceTickets: z.array(
      z.strictObject({
        externalId: NonEmptyString,
        assetId: NonEmptyString,
        summary: NonEmptyString,
        status: z.string(),
        severity: z.string(),
      }),
    ),
  }),
  // Read by the tests as the expected answer; the normalizer never uses it to shape its output.
  expectedAssertions: z.strictObject({
    driftStepId: NonEmptyString,
    lateMinutesByDay: z.array(z.number()),
    driftDetected: z.boolean(),
    revisionGap: z.boolean(),
    changedStepIds: z.array(NonEmptyString),
    calibrationDueSoonAssetIds: z.array(NonEmptyString),
    historicalSensorThresholdViolations: z.number().int().nonnegative(),
  }),
});
type RawSeed = z.infer<typeof RawSeedSchema>;
type RawStep = RawSeed['sop']['steps'][number];
type RawAsset = RawSeed['assets'][number];
type RawHeartbeat = RawSeed['historicalHeartbeats'][number];

/**
 * Normalize one raw seed file into an IndustryPreset.
 * Mapping rules: presetId and asset status via explicit tables; heartbeat lateMinutes = max(0, signoff - deadline of the heartbeat's recorded SOP version)
 * on the critical step, in whole minutes (floor); calibrationDueIso = `${nextCalibrationDue}T23:59:59Z` (no schedule: evaluationDate + 365 days);
 * openMaintenanceIssueKeys = open tickets of the asset; sensorUpperLimit = critical step maxInclusive and maxSensorReading = its reading; twgLinks = SOP page
 * plus one Jira link per maintenance ticket under https://saferange-demo.atlassian.net.
 * IN: raw: unknown (parsed seed JSON, never mutated).
 * OUT: IndustryPreset validated against IndustryPresetSchema.
 * FAILS-WITH: SafeRangeError('SEED', 'validate-raw', 'RAW_SEED_INVALID'); ('SEED', 'map-preset', 'PRESET_ID_UNKNOWN'); ('SEED', 'map-assets', 'ASSET_STATUS_UNMAPPED' | 'ASSET_DUPLICATE' | 'ASSET_NOT_FOUND' | 'CALIBRATION_INCONSISTENT' | 'MAINTENANCE_STATE_MISMATCH' | 'TICKET_UNMAPPED');
 *             ('SEED', 'map-sop', 'SOP_INVALID'); ('SEED', 'map-heartbeats', 'HEARTBEAT_INVALID' | 'HEARTBEAT_STATUS_UNMAPPED' | 'HEARTBEAT_DUPLICATE');
 *             ('SEED', 'map-shift', 'SHIFT_INVALID'); ('SEED', 'validate-output', 'OUTPUT_INVALID').
 */
export function normalizeRawSeed(raw: unknown): IndustryPreset {
  const parsed = RawSeedSchema.safeParse(raw);
  if (!parsed.success) {
    throw fail('validate-raw', 'RAW_SEED_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  const seed = parsed.data;
  logger.info('normalize', 'normalizing raw seed', { rawPresetId: seed.presetId });
  const presetId = mapPresetId(seed.presetId);
  const critical = findCriticalStep(seed);
  const assets = mapAssets(seed);
  const sop = mapSop(seed);
  const heartbeats = mapHeartbeats(seed, critical);
  const activeShift = mapActiveShift(seed);
  const twgLinks = mapTwgLinks(seed);
  const candidate = { presetId, assets, sop, heartbeats, activeShift, twgLinks };
  const output = IndustryPresetSchema.safeParse(candidate);
  if (!output.success) {
    throw fail('validate-output', 'OUTPUT_INVALID', z.prettifyError(output.error), output.error);
  }
  logger.info('normalize', 'raw seed normalized', { presetId, assetCount: assets.length, heartbeatCount: heartbeats.length });
  return output.data;
}

/**
 * Build the SeedLoader that HandlerDeps.seeds expects, backed by already-loaded raw seed objects (no file or env access here).
 * IN: sources: Record<PresetId, unknown> holding the parsed seed JSON of each preset.
 * OUT: SeedLoader whose loadPreset(presetId) resolves the normalized IndustryPreset.
 * FAILS-WITH: loadPreset rejects with SafeRangeError('SEED', 'load-preset', 'PRESET_ID_UNKNOWN' | 'PRESET_ID_MISMATCH') or any normalizeRawSeed error.
 */
export function createSeedLoader(sources: Readonly<Record<PresetId, unknown>>): SeedLoader {
  return {
    // async: any throw below becomes a rejection, which the C8 handler reports as UPSTREAM_FAILED.
    loadPreset: async (presetId: string): Promise<IndustryPreset> => {
      const known = PresetIdSchema.safeParse(presetId);
      if (!known.success) {
        throw fail('load-preset', 'PRESET_ID_UNKNOWN', `unknown presetId "${presetId}"`, known.error);
      }
      const preset = normalizeRawSeed(sources[known.data]);
      if (preset.presetId !== known.data) {
        throw fail('load-preset', 'PRESET_ID_MISMATCH', `source for "${known.data}" normalized to "${preset.presetId}"`);
      }
      return preset;
    },
    // Same async-rejection contract as loadPreset. Steps with no deadline for the version are left out.
    loadStepDeadlines: async (presetId: string, sopVersion: string): Promise<Record<string, string>> => {
      const known = PresetIdSchema.safeParse(presetId);
      if (!known.success) {
        throw fail('load-preset', 'PRESET_ID_UNKNOWN', `unknown presetId "${presetId}"`, known.error);
      }
      const parsed = RawSeedSchema.safeParse(sources[known.data]);
      if (!parsed.success) {
        throw fail('validate-raw', 'RAW_SEED_INVALID', z.prettifyError(parsed.error), parsed.error);
      }
      const out: Record<string, string> = {};
      for (const step of parsed.data.sop.steps) {
        const deadline = Object.hasOwn(step.signoffDeadlineByVersion, sopVersion) ? step.signoffDeadlineByVersion[sopVersion] : undefined;
        if (deadline !== undefined) out[step.stepId] = deadline;
      }
      return out;
    },
  };
}

function mapPresetId(rawId: string): PresetId {
  const mapped = Object.hasOwn(PRESET_ID_MAP, rawId) ? PRESET_ID_MAP[rawId] : undefined;
  if (mapped === undefined) {
    throw fail('map-preset', 'PRESET_ID_UNKNOWN', `raw presetId "${rawId}" has no mapping (known: ${Object.keys(PRESET_ID_MAP).join(', ')})`);
  }
  return mapped;
}

function findCriticalStep(seed: RawSeed): RawStep {
  const critical = seed.sop.steps.find((step) => step.stepId === seed.sop.criticalStepId);
  if (critical === undefined) {
    throw fail('map-sop', 'SOP_INVALID', `criticalStepId ${seed.sop.criticalStepId} is not a step of ${seed.sop.sopId}`);
  }
  if (critical.critical !== true || critical.sensorThreshold === undefined) {
    throw fail('map-sop', 'SOP_INVALID', `critical step ${critical.stepId} must be flagged critical and carry a sensorThreshold`);
  }
  if (critical.sensorThreshold.minInclusive > critical.sensorThreshold.maxInclusive) {
    throw fail('map-sop', 'SOP_INVALID', `critical step ${critical.stepId} sensorThreshold min exceeds max`);
  }
  return critical;
}

function mapAssets(seed: RawSeed): AssetStatus[] {
  const ids = seed.assets.map((asset) => asset.id);
  if (new Set(ids).size !== ids.length) {
    throw fail('map-assets', 'ASSET_DUPLICATE', 'asset ids must be unique');
  }
  for (const ticket of seed.activeShift.maintenanceTickets) {
    if (!Object.hasOwn(TICKET_STATUS_OPEN, ticket.status)) {
      throw fail('map-assets', 'TICKET_UNMAPPED', `ticket ${ticket.externalId} has unmapped status "${ticket.status}"`);
    }
    if (!KNOWN_TICKET_SEVERITIES.includes(ticket.severity)) {
      throw fail('map-assets', 'TICKET_UNMAPPED', `ticket ${ticket.externalId} has unmapped severity "${ticket.severity}"`);
    }
    if (!ids.includes(ticket.assetId)) {
      throw fail('map-assets', 'ASSET_NOT_FOUND', `ticket ${ticket.externalId} references unknown asset ${ticket.assetId}`);
    }
  }
  return seed.assets.map((asset) => {
    if (!Object.hasOwn(ASSET_STATUS_MAP, asset.status)) {
      throw fail('map-assets', 'ASSET_STATUS_UNMAPPED', `asset ${asset.id} has unmapped status "${asset.status}"`);
    }
    const operationalState = ASSET_STATUS_MAP[asset.status];
    if (operationalState === undefined) {
      throw fail('map-assets', 'ASSET_STATUS_UNMAPPED', `asset ${asset.id} has unmapped status "${asset.status}"`);
    }
    const openKeys = seed.activeShift.maintenanceTickets
      .filter((ticket) => ticket.assetId === asset.id && TICKET_STATUS_OPEN[ticket.status] === true)
      .map((ticket) => ticket.externalId);
    if ((operationalState === 'MAINTENANCE_OPEN') !== (openKeys.length > 0)) {
      throw fail('map-assets', 'MAINTENANCE_STATE_MISMATCH', `asset ${asset.id} is ${operationalState} but has ${openKeys.length} open ticket(s)`);
    }
    return {
      assetId: asset.id,
      name: asset.name,
      operationalState,
      calibrationDueIso: calibrationDueIso(asset, seed.evaluationDate),
      openMaintenanceIssueKeys: openKeys,
    };
  });
}

function calibrationDueIso(asset: RawAsset, evaluationDate: string): string {
  const { lastCalibrationDate: last, nextCalibrationDue: next } = asset;
  if (last === null && next === null) {
    return `${addDays(evaluationDate, NO_CALIBRATION_HORIZON_DAYS)}T23:59:59Z`;
  }
  if (last === null || next === null) {
    throw fail('map-assets', 'CALIBRATION_INCONSISTENT', `asset ${asset.id} has only one of lastCalibrationDate and nextCalibrationDue`);
  }
  if (last > next || last > evaluationDate) {
    throw fail('map-assets', 'CALIBRATION_INCONSISTENT', `asset ${asset.id} calibration dates are out of order (last ${last}, next ${next}, evaluation ${evaluationDate})`);
  }
  return `${next}T23:59:59Z`;
}

function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

function mapSop(seed: RawSeed): SopMetadata {
  const { sop } = seed;
  const ordered = [...sop.steps].sort((a, b) => a.order - b.order);
  ordered.forEach((step, index) => {
    if (step.order !== index + 1) {
      throw fail('map-sop', 'SOP_INVALID', `step orders must be 1..n without gaps or repeats (got ${step.order} at position ${index + 1})`);
    }
  });
  if (new Set(ordered.map((step) => step.stepId)).size !== ordered.length) {
    throw fail('map-sop', 'SOP_INVALID', 'step ids must be unique');
  }
  if (sop.currentVersion === sop.previousVersion) {
    throw fail('map-sop', 'SOP_INVALID', 'currentVersion and previousVersion must differ');
  }
  if (sop.currentVersionEffectiveDate > seed.evaluationDate) {
    throw fail('map-sop', 'SOP_INVALID', `currentVersionEffectiveDate ${sop.currentVersionEffectiveDate} is after evaluationDate ${seed.evaluationDate}`);
  }
  for (const step of ordered) {
    const versions = Object.keys(step.signoffDeadlineByVersion).sort();
    if (versions.join('|') !== [sop.currentVersion, sop.previousVersion].sort().join('|')) {
      throw fail('map-sop', 'SOP_INVALID', `step ${step.stepId} must define deadlines for exactly ${sop.previousVersion} and ${sop.currentVersion}`);
    }
    const deadlineChanged = deadlineFor(step, sop.previousVersion) !== deadlineFor(step, sop.currentVersion);
    if (deadlineChanged !== step.changedBetweenVersions) {
      throw fail('map-sop', 'SOP_INVALID', `step ${step.stepId} changedBetweenVersions=${step.changedBetweenVersions} contradicts its deadlines`);
    }
    if (step.changedBetweenVersions !== (step.revisionSummary !== undefined)) {
      throw fail('map-sop', 'SOP_INVALID', `step ${step.stepId} must carry revisionSummary exactly when changedBetweenVersions is true`);
    }
    if (step.assetId !== undefined && !seed.assets.some((asset) => asset.id === step.assetId)) {
      throw fail('map-sop', 'SOP_INVALID', `step ${step.stepId} references unknown asset ${step.assetId}`);
    }
  }
  return {
    sopId: sop.sopId,
    title: sop.title,
    latestApprovedVersion: sop.currentVersion,
    requiredStepIds: ordered.map((step) => step.stepId),
    changedStepIds: ordered.filter((step) => step.changedBetweenVersions).map((step) => step.stepId),
  };
}

function deadlineFor(step: RawStep, version: string): string {
  const deadline = Object.hasOwn(step.signoffDeadlineByVersion, version) ? step.signoffDeadlineByVersion[version] : undefined;
  if (deadline === undefined) {
    throw fail('map-sop', 'SOP_INVALID', `step ${step.stepId} has no deadline for SOP version ${version}`);
  }
  return deadline;
}

function secondsOfDay(time: string): number {
  const [hours = 0, minutes = 0, seconds = 0] = time.split(':').map(Number);
  return hours * 3600 + minutes * SECONDS_PER_MINUTE + seconds;
}

/** evaluationRules.delayCalculation: max(0, signoff - deadline of the recorded SOP version), whole minutes (floor, as C6 does). */
function lateMinutes(signoff: string, deadline: string): number {
  return Math.floor(Math.max(0, secondsOfDay(signoff) - secondsOfDay(deadline)) / SECONDS_PER_MINUTE);
}

function mapHeartbeats(seed: RawSeed, critical: RawStep): HeartbeatRecord[] {
  const threshold = critical.sensorThreshold;
  if (threshold === undefined) {
    throw fail('map-sop', 'SOP_INVALID', `critical step ${critical.stepId} has no sensorThreshold`);
  }
  const seen = new Set<string>();
  return seed.historicalHeartbeats.map((beat) => {
    const key = `${beat.date}|${beat.shiftId}`;
    if (seen.has(key)) {
      throw fail('map-heartbeats', 'HEARTBEAT_DUPLICATE', `duplicate heartbeat for ${beat.date} shift ${beat.shiftId}`);
    }
    seen.add(key);
    if (beat.date >= seed.evaluationDate) {
      throw fail('map-heartbeats', 'HEARTBEAT_INVALID', `historical heartbeat ${beat.shiftId} dated ${beat.date} is not before evaluationDate ${seed.evaluationDate}`);
    }
    if (!seed.assets.some((asset) => asset.id === beat.assetId)) {
      throw fail('map-heartbeats', 'HEARTBEAT_INVALID', `heartbeat ${beat.shiftId} references unknown asset ${beat.assetId}`);
    }
    for (const stepId of Object.keys(beat.stepTimestamps)) {
      if (!seed.sop.steps.some((step) => step.stepId === stepId)) {
        throw fail('map-heartbeats', 'HEARTBEAT_INVALID', `heartbeat ${beat.shiftId} has a timestamp for unknown step ${stepId}`);
      }
    }
    const missingStepIds = [...seed.sop.steps]
      .sort((a, b) => a.order - b.order)
      .filter((step) => !Object.hasOwn(beat.stepTimestamps, step.stepId))
      .map((step) => step.stepId);
    const status = mapHeartbeatStatus(beat);
    if (missingStepIds.length > 0) {
      throw fail('map-heartbeats', 'HEARTBEAT_INVALID', `heartbeat ${beat.shiftId} is "${beat.status}" but has no timestamp for ${missingStepIds.join(', ')}`);
    }
    const signoff = beat.stepTimestamps[critical.stepId];
    const reading = Object.hasOwn(beat.sensorReadings, threshold.readingKey) ? beat.sensorReadings[threshold.readingKey] : undefined;
    if (signoff === undefined || reading === undefined) {
      throw fail('map-heartbeats', 'HEARTBEAT_INVALID', `heartbeat ${beat.shiftId} lacks the critical step ${critical.stepId} timestamp or reading ${threshold.readingKey}`);
    }
    const late = lateMinutes(signoff, deadlineFor(critical, beat.sopVersionUsed));
    if ((status === 'late') !== (late > 0)) {
      throw fail('map-heartbeats', 'HEARTBEAT_INVALID', `heartbeat ${beat.shiftId} status "${beat.status}" contradicts computed lateMinutes ${late}`);
    }
    return {
      dateIso: beat.date,
      shiftId: beat.shiftId,
      assetId: beat.assetId,
      lateMinutes: late,
      missingStepIds,
      maxSensorReading: reading,
      sensorUpperLimit: threshold.maxInclusive,
      activeWaiverCount: 0,
      auditStatus: 'OK',
    };
  });
}

/** complete_on_time -> on time; complete_with_late_check -> late. Both are complete shifts, so auditStatus is OK for both. */
function mapHeartbeatStatus(beat: RawHeartbeat): 'on_time' | 'late' {
  if (beat.status === 'complete_on_time') return 'on_time';
  if (beat.status === 'complete_with_late_check') return 'late';
  throw fail('map-heartbeats', 'HEARTBEAT_STATUS_UNMAPPED', `heartbeat ${beat.shiftId} has unmapped status "${beat.status}"`);
}

function mapActiveShift(seed: RawSeed): ShiftRecord {
  const { activeShift, sop } = seed;
  if (activeShift.date !== seed.evaluationDate) {
    throw fail('map-shift', 'SHIFT_INVALID', `activeShift.date ${activeShift.date} must equal evaluationDate ${seed.evaluationDate}`);
  }
  if (!seed.assets.some((asset) => asset.id === activeShift.linkedAssetId)) {
    throw fail('map-shift', 'SHIFT_INVALID', `linkedAssetId ${activeShift.linkedAssetId} is not an asset of the seed`);
  }
  const steps = [...sop.steps]
    .sort((a, b) => a.order - b.order)
    .map((step) => ({
      stepId: step.stepId,
      order: step.order,
      completedAtIso: null,
      operatorId: null,
      sensorValue: null,
      scheduledAtIso: `${activeShift.date}T${deadlineFor(step, activeShift.sopVersionUsed)}Z`,
    }));
  return {
    shiftId: activeShift.shiftId,
    batchName: activeShift.batchName,
    assetId: activeShift.linkedAssetId,
    sopId: sop.sopId,
    sopVersionUsed: activeShift.sopVersionUsed,
    stage: 'ACTIVE',
    steps,
  };
}

function mapTwgLinks(seed: RawSeed): TwgLink[] {
  const { sop, activeShift } = seed;
  const sopLink: TwgLink = {
    sourceAssetId: activeShift.linkedAssetId,
    targetType: 'CONFLUENCE_SOP',
    targetId: sop.sopId,
    title: `${sop.sopId} ${sop.title} (${sop.currentVersion})`,
    url: `${SEED_URL_BASE}/wiki/spaces/SAFERANGE/pages/${encodeURIComponent(sop.sopId)}`,
  };
  const ticketLinks = activeShift.maintenanceTickets.map(
    (ticket): TwgLink => ({
      sourceAssetId: ticket.assetId,
      targetType: 'JIRA_ISSUE',
      targetId: ticket.externalId,
      title: `${ticket.externalId} ${ticket.summary}`,
      url: `${SEED_URL_BASE}/browse/${encodeURIComponent(ticket.externalId)}`,
    }),
  );
  return [sopLink, ...ticketLinks];
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError(SEED_COMPONENT, step, code, message, cause === undefined ? {} : { cause });
}

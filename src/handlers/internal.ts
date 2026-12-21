/**
 * PURPOSE: C8 internal glue shared by every handler: payload parsing, Forge Storage reads/writes, upstream calls with storage fallback, and the heartbeat append-and-publish path.
 * INPUT: HandlerDeps (injected storage, Atlassian clients, clock, seeds), unknown payloads, ids, and ShiftRecords to audit.
 * OUTPUT: Zod-validated contract values loaded from storage or clients, and the AuditOutcome of an append-and-publish run.
 * CALLED BY: src/handlers/resolvers.ts, src/handlers/rovo.ts, src/handlers/trigger.ts, src/handlers/validator.ts.
 * CALLS: zod, src/contracts/*, src/components/heartbeat-auditor (C6), src/shared/atlassian-clients.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/handlers/forge-handlers.test.ts and the 'C8' log lines.
 */
import { z } from 'zod';
import { runHeartbeatAudit } from '../components/heartbeat-auditor/index';
import { AssetStatusSchema, type AssetStatus } from '../contracts/asset';
import { HeartbeatRecordSchema, type HeartbeatRecord } from '../contracts/heartbeat';
import { IndustryPresetSchema, type IndustryPreset } from '../contracts/sandbox';
import { ShiftRecordSchema, type ShiftRecord } from '../contracts/shift';
import { SopMetadataSchema, type SopMetadata } from '../contracts/sop';
import { TwgLinkSchema, type TwgLink } from '../contracts/twg';
import { WaiverRecordSchema, type WaiverRecord } from '../contracts/waiver';
import {
  assetFallbackKey,
  heartbeatsKey,
  presetActiveKey,
  shiftKey,
  sopFallbackKey,
  twgFallbackKey,
  waiversKey,
  type HandlerDeps,
  type StorageKey,
} from '../shared/atlassian-clients';
import { SafeRangeError } from '../shared/errors';
import { createLogger } from '../shared/logger';

const logger = createLogger('C8');

export const HeartbeatListSchema = z.array(HeartbeatRecordSchema);
const WaiverListSchema = z.array(WaiverRecordSchema);
const TwgLinkListSchema = z.array(TwgLinkSchema);

/** Result of one append-and-publish heartbeat audit run. */
export interface AuditOutcome {
  readonly auditDateIso: string;
  readonly assetId: string;
  readonly heartbeatCount: number;
  readonly exceptionCount: number;
  readonly publishedPageId: string;
  readonly publishedUrl: string;
}

/**
 * Build (and log) a C8 SafeRangeError.
 * IN: step: string; code: string; message: string; cause?: unknown.
 * OUT: SafeRangeError('C8', step, code, message) ready to throw.
 * FAILS-WITH: never throws.
 */
export function c8Error(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C8', step, code, message, cause === undefined ? {} : { cause });
}

/**
 * Parse a handler payload once at the trust boundary.
 * IN: schema: z.ZodType<T>; payload: unknown.
 * OUT: the parsed payload T.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID').
 */
export function parsePayload<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw c8Error('validate-payload', 'PAYLOAD_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  return parsed.data;
}

/**
 * Call an upstream dependency (Atlassian client or seed loader) and surface any rejection loudly. Never substitutes data.
 * IN: step: string; label: string (what was called, for the message); call: () => Promise<T>.
 * OUT: whatever the call resolves to.
 * FAILS-WITH: SafeRangeError('C8', step, 'UPSTREAM_FAILED') when the call rejects or throws.
 */
export async function callUpstream<T>(step: string, label: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    throw c8Error(step, 'UPSTREAM_FAILED', `${label} failed: ${describe(cause)}`, cause);
  }
}

/**
 * Read one Forge Storage key and validate it.
 * IN: deps: HandlerDeps; key: StorageKey; schema: z.ZodType<T>; step: string.
 * OUT: the parsed value, or undefined when the key is absent.
 * FAILS-WITH: SafeRangeError('C8', step, 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function readOptional<T>(deps: HandlerDeps, key: StorageKey, schema: z.ZodType<T>, step: string): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await deps.storage.get(key);
  } catch (cause) {
    throw c8Error(step, 'STORAGE_FAILED', `could not read ${key}: ${describe(cause)}`, cause);
  }
  if (raw === undefined) return undefined;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw c8Error(step, 'STORAGE_INVALID', `${key} ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

/**
 * Write one Forge Storage key.
 * IN: deps: HandlerDeps; key: StorageKey; value: unknown (already validated by the caller); step: string.
 * OUT: resolves when stored.
 * FAILS-WITH: SafeRangeError('C8', step, 'STORAGE_FAILED').
 */
export async function writeKey(deps: HandlerDeps, key: StorageKey, value: unknown, step: string): Promise<void> {
  try {
    await deps.storage.set(key, value);
  } catch (cause) {
    throw c8Error(step, 'STORAGE_FAILED', `could not write ${key}: ${describe(cause)}`, cause);
  }
}

/**
 * Load the active demo preset.
 * IN: deps: HandlerDeps.
 * OUT: validated IndustryPreset from 'preset:active'.
 * FAILS-WITH: SafeRangeError('C8', 'load-preset', 'PRESET_NOT_FOUND' | 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadActivePreset(deps: HandlerDeps): Promise<IndustryPreset> {
  const preset = await readOptional(deps, presetActiveKey(), IndustryPresetSchema, 'load-preset');
  if (preset === undefined) {
    throw c8Error('load-preset', 'PRESET_NOT_FOUND', 'no active demo preset in Forge Storage; load a preset first');
  }
  return preset;
}

/**
 * Load one shift record.
 * IN: deps: HandlerDeps; shiftId: string.
 * OUT: validated ShiftRecord from `shift:<shiftId>`.
 * FAILS-WITH: SafeRangeError('C8', 'load-shift', 'SHIFT_NOT_FOUND' | 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadShift(deps: HandlerDeps, shiftId: string): Promise<ShiftRecord> {
  const shift = await readOptional(deps, shiftKey(shiftId), ShiftRecordSchema, 'load-shift');
  if (shift === undefined) {
    throw c8Error('load-shift', 'SHIFT_NOT_FOUND', `shift ${shiftId} is not in Forge Storage`);
  }
  return shift;
}

/**
 * Load the append-only heartbeat history of one asset. An absent key is an empty history.
 * IN: deps: HandlerDeps; assetId: string.
 * OUT: validated HeartbeatRecord[] from `heartbeats:<assetId>` (possibly empty).
 * FAILS-WITH: SafeRangeError('C8', 'load-heartbeats', 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadHeartbeats(deps: HandlerDeps, assetId: string): Promise<HeartbeatRecord[]> {
  const history = await readOptional(deps, heartbeatsKey(assetId), HeartbeatListSchema, 'load-heartbeats');
  return history === undefined ? [] : history;
}

/**
 * Load the waivers recorded for one shift. An absent key means no waivers.
 * IN: deps: HandlerDeps; shiftId: string.
 * OUT: validated WaiverRecord[] from `waivers:<shiftId>` (possibly empty).
 * FAILS-WITH: SafeRangeError('C8', 'load-waivers', 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadWaivers(deps: HandlerDeps, shiftId: string): Promise<WaiverRecord[]> {
  const waivers = await readOptional(deps, waiversKey(shiftId), WaiverListSchema, 'load-waivers');
  return waivers === undefined ? [] : waivers;
}

/**
 * Asset status from JSM Assets, falling back to `asset:<assetId>` only when the client reports no record.
 * IN: deps: HandlerDeps; assetId: string.
 * OUT: validated AssetStatus.
 * FAILS-WITH: SafeRangeError('C8', 'load-asset', 'UPSTREAM_FAILED' | 'UPSTREAM_INVALID' | 'ASSET_NOT_FOUND' | 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadAsset(deps: HandlerDeps, assetId: string): Promise<AssetStatus> {
  return lookupWithFallback(deps, {
    step: 'load-asset',
    label: `asset ${assetId}`,
    notFoundCode: 'ASSET_NOT_FOUND',
    schema: AssetStatusSchema,
    fallbackKey: assetFallbackKey(assetId),
    fetch: () => deps.clients.getAssetStatus(assetId),
  });
}

/**
 * Latest SOP metadata from Confluence, falling back to `sop:<sopId>` only when the client reports no record.
 * IN: deps: HandlerDeps; sopId: string.
 * OUT: validated SopMetadata.
 * FAILS-WITH: SafeRangeError('C8', 'load-sop', 'UPSTREAM_FAILED' | 'UPSTREAM_INVALID' | 'SOP_NOT_FOUND' | 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadSop(deps: HandlerDeps, sopId: string): Promise<SopMetadata> {
  return lookupWithFallback(deps, {
    step: 'load-sop',
    label: `SOP ${sopId}`,
    notFoundCode: 'SOP_NOT_FOUND',
    schema: SopMetadataSchema,
    fallbackKey: sopFallbackKey(sopId),
    fetch: () => deps.clients.getSopMetadata(sopId),
  });
}

/**
 * Teamwork Graph links of one asset, falling back to `twg:<assetId>` only when the client reports no record.
 * IN: deps: HandlerDeps; assetId: string.
 * OUT: validated TwgLink[].
 * FAILS-WITH: SafeRangeError('C8', 'load-twg', 'UPSTREAM_FAILED' | 'UPSTREAM_INVALID' | 'TWG_NOT_FOUND' | 'STORAGE_FAILED' | 'STORAGE_INVALID').
 */
export async function loadTwgLinks(deps: HandlerDeps, assetId: string): Promise<TwgLink[]> {
  return lookupWithFallback(deps, {
    step: 'load-twg',
    label: `Teamwork Graph links for ${assetId}`,
    notFoundCode: 'TWG_NOT_FOUND',
    schema: TwgLinkListSchema,
    fallbackKey: twgFallbackKey(assetId),
    fetch: () => deps.clients.getTwgLinks(assetId),
  });
}

interface FallbackLookup<T> {
  readonly step: string;
  readonly label: string;
  readonly notFoundCode: string;
  readonly schema: z.ZodType<T>;
  readonly fallbackKey: StorageKey;
  readonly fetch: () => Promise<unknown>;
}

/** Client first. A rejection is UPSTREAM_FAILED (no fallback). Only a `null` result reads the storage fallback registry. */
async function lookupWithFallback<T>(deps: HandlerDeps, lookup: FallbackLookup<T>): Promise<T> {
  const live = await callUpstream(lookup.step, lookup.label, lookup.fetch);
  if (live !== null) {
    const parsed = lookup.schema.safeParse(live);
    if (!parsed.success) {
      throw c8Error(lookup.step, 'UPSTREAM_INVALID', `${lookup.label} response ${z.prettifyError(parsed.error)}`, parsed.error);
    }
    return parsed.data;
  }
  logger.warn(lookup.step, `${lookup.label} has no upstream record; reading Forge Storage fallback`, { key: lookup.fallbackKey });
  const stored = await readOptional(deps, lookup.fallbackKey, lookup.schema, lookup.step);
  if (stored === undefined) {
    throw c8Error(lookup.step, lookup.notFoundCode, `${lookup.label} not found upstream or in ${lookup.fallbackKey}`);
  }
  return stored;
}

/**
 * Run C6 over the given shifts of one asset, append the new heartbeats to `heartbeats:<assetId>` (never removing a stored record),
 * then publish the Confluence Daily Report rendered by C6. The append is persisted before publishing, so a failed publish keeps it.
 * IN: deps: HandlerDeps; assetId: string; shifts: ShiftRecord[] (all for assetId; may be empty).
 * OUT: AuditOutcome with the audit date (UTC date of the injected clock) and the published page.
 * FAILS-WITH: SafeRangeError('C8', 'load-heartbeats' | 'load-waivers' | 'append-heartbeats', 'STORAGE_FAILED' | 'STORAGE_INVALID');
 *             SafeRangeError('C8', 'publish-report', 'UPSTREAM_FAILED'); C6 SafeRangeErrors propagate unchanged.
 */
export async function auditAndPublish(deps: HandlerDeps, assetId: string, shifts: readonly ShiftRecord[]): Promise<AuditOutcome> {
  const auditDateIso = deps.clock.nowIso().slice(0, 10);
  logger.info('audit', 'heartbeat audit started', { assetId, auditDateIso, shiftCount: shifts.length });
  const history = await loadHeartbeats(deps, assetId);
  const waiversByShift: Record<string, WaiverRecord[]> = {};
  for (const shift of shifts) {
    waiversByShift[shift.shiftId] = await loadWaivers(deps, shift.shiftId);
  }
  const result = runHeartbeatAudit({
    shifts: [...shifts],
    waiversByShift,
    sensorUpperLimits: { [assetId]: latestSensorUpperLimit(history, assetId) },
    auditDateIso,
  });
  if (result.heartbeats.length > 0) {
    await writeKey(deps, heartbeatsKey(assetId), upsertHeartbeats(history, result.heartbeats), 'append-heartbeats');
  }
  const published = await callUpstream('publish-report', `Confluence Daily Report ${auditDateIso}`, () =>
    deps.clients.publishDailyReport({ auditDateIso, reportMarkdown: result.reportMarkdown }),
  );
  const outcome: AuditOutcome = {
    auditDateIso,
    assetId,
    heartbeatCount: result.heartbeats.length,
    exceptionCount: result.carryovers.length,
    publishedPageId: published.pageId,
    publishedUrl: published.url,
  };
  logger.info('audit', 'heartbeat audit finished', { ...outcome });
  return outcome;
}

/** Upsert by (dateIso, shiftId): replace a matching record in place, else append. Never drops a stored record, so C1 never sees a duplicate key. */
function upsertHeartbeats(history: readonly HeartbeatRecord[], fresh: readonly HeartbeatRecord[]): HeartbeatRecord[] {
  const merged = [...history];
  for (const record of fresh) {
    const index = merged.findIndex((stored) => stored.dateIso === record.dateIso && stored.shiftId === record.shiftId);
    if (index >= 0) merged[index] = record;
    else merged.push(record);
  }
  return merged;
}
/** sensorUpperLimit of the asset's most recent stored heartbeat (later array position wins a date tie), or null with no history. */
function latestSensorUpperLimit(history: readonly HeartbeatRecord[], assetId: string): number | null {
  let latest: HeartbeatRecord | null = null;
  for (const record of history) {
    if (record.assetId === assetId && (latest === null || record.dateIso >= latest.dateIso)) latest = record;
  }
  return latest === null ? null : latest.sensorUpperLimit;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

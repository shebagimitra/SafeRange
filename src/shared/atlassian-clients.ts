/**
 * PURPOSE: Injectable interfaces (storage, Atlassian API clients, clock, id generator, seed loader) that C8 handlers depend on, plus storage key builders.
 * INPUT: none at import time; implementations are supplied by Forge wiring (P5) or by in-memory test doubles.
 * OUTPUT: TypeScript interfaces, the HandlerDeps bundle, and pure storage-key builder functions.
 * CALLED BY: src/handlers/*, tests/handlers/forge-handlers.test.ts, and the Forge wiring module added in P5.
 * CALLS: src/contracts/* (type-only imports). Never imports src/components/*.
 * IF IT BREAKS CHECK: tests/handlers/forge-handlers.test.ts
 */
import type { AssetStatus } from '../contracts/asset';
import type { SopMetadata } from '../contracts/sop';
import type { TwgLink } from '../contracts/twg';

/** Forge Storage key shapes. Storage is the structured source of truth; heartbeats keys are append-only. */
export type PresetActiveKey = 'preset:active';
export type ShiftKey = `shift:${string}`;
export type HeartbeatsKey = `heartbeats:${string}`;
export type WaiversKey = `waivers:${string}`;
export type ReadinessKey = `readiness:${string}`;
/** Storage fallback registry keys, used only when a live Atlassian client reports "no record" (never on API failure). */
export type AssetFallbackKey = `asset:${string}`;
export type SopFallbackKey = `sop:${string}`;
export type TwgFallbackKey = `twg:${string}`;
export type DriftReviewKey = `drift-review:${string}`;
/** The user's saved custom plant (never overwritten by demo presets) and its metadata (display names, custom-active flag, original input). */
export type CustomPresetKey = 'preset:custom';
export type CustomMetaKey = 'custom:meta';
/** A custom plant staged by the Rovo action stage-custom-draft; it only becomes active after a human approves it on the dashboard. */
export type CustomDraftKey = 'custom:draft';
export type StorageKey =
  | PresetActiveKey
  | ShiftKey
  | HeartbeatsKey
  | WaiversKey
  | ReadinessKey
  | AssetFallbackKey
  | SopFallbackKey
  | TwgFallbackKey
  | DriftReviewKey
  | CustomPresetKey
  | CustomMetaKey
  | CustomDraftKey;

/** Minimal Forge Storage surface. `get` resolves undefined for an absent key; values are validated by the caller. */
export interface StorageAdapter {
  get(key: StorageKey): Promise<unknown>;
  /** `value` must never be null or undefined: live KVS rejects it (use delete). Test doubles throw on it. */
  set(key: StorageKey, value: unknown): Promise<void>;
  /** Remove a key. Never emulate deletion by writing null/undefined: live KVS rejects it. */
  delete(key: StorageKey): Promise<void>;
}

/** Result of publishing the Confluence Daily Safety Report. */
export interface PublishedReport {
  readonly pageId: string;
  readonly url: string;
}

/**
 * Atlassian API surface. Each lookup resolves `null` when the upstream has no record (handler may use the storage fallback)
 * and REJECTS on any transport/HTTP failure (handler surfaces SafeRangeError('C8'); it never substitutes fake data).
 * Live request/response shapes are VERIFY items deferred to P5.
 */
export interface AtlassianClients {
  /** JSM Assets lookup. [VERIFY #1] */
  getAssetStatus(assetId: string): Promise<AssetStatus | null>;
  /** Confluence SOP metadata fetch. */
  getSopMetadata(sopId: string): Promise<SopMetadata | null>;
  /** Teamwork Graph link lookup. [VERIFY #2] */
  getTwgLinks(assetId: string): Promise<TwgLink[] | null>;
  /** Confluence Daily Report publish; the report is rendered from Forge Storage data. [VERIFY #3] */
  publishDailyReport(input: { readonly auditDateIso: string; readonly reportMarkdown: string }): Promise<PublishedReport>;
}

/** Time source so handlers never call Date.now() themselves. */
export interface Clock {
  nowIso(): string;
}

/** Id source so handlers never generate random ids themselves. */
export interface IdGenerator {
  nextId(prefix: string): string;
}

/** Loads raw (unvalidated) demo preset JSON by id. Seed files are [VERIFY #5]; handlers validate via C7. */
export interface SeedLoader {
  loadPreset(presetId: string): Promise<unknown>;
  /** Optional: sign-off time of day (HH:MM:SS, UTC) of every SOP step for one SOP version, e.g. { C2: '08:20:00' } for v2.1. Used when a supervisor adopts a revised SOP. */
  loadStepDeadlines?(presetId: string, sopVersion: string): Promise<Readonly<Record<string, string>> | undefined>;
}

/** Everything a C8 handler needs, injected so handlers run offline. */
export interface HandlerDeps {
  readonly storage: StorageAdapter;
  readonly clients: AtlassianClients;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly seeds: SeedLoader;
}

/**
 * Key of the active demo preset.
 * IN: none.
 * OUT: 'preset:active'.
 * FAILS-WITH: never throws.
 */
export function presetActiveKey(): PresetActiveKey {
  return 'preset:active';
}

/**
 * Key of one shift record.
 * IN: shiftId: string.
 * OUT: `shift:<shiftId>`.
 * FAILS-WITH: never throws.
 */
export function shiftKey(shiftId: string): ShiftKey {
  return `shift:${shiftId}`;
}

/**
 * Key of the append-only heartbeat history for one asset.
 * IN: assetId: string.
 * OUT: `heartbeats:<assetId>`.
 * FAILS-WITH: never throws.
 */
export function heartbeatsKey(assetId: string): HeartbeatsKey {
  return `heartbeats:${assetId}`;
}

/**
 * Key of the waivers recorded for one shift.
 * IN: shiftId: string.
 * OUT: `waivers:<shiftId>`.
 * FAILS-WITH: never throws.
 */
export function waiversKey(shiftId: string): WaiversKey {
  return `waivers:${shiftId}`;
}

/**
 * Key of the last readiness report for one shift (feeds DashboardState.lastReadiness).
 * IN: shiftId: string.
 * OUT: `readiness:<shiftId>`.
 * FAILS-WITH: never throws.
 */
export function readinessKey(shiftId: string): ReadinessKey {
  return `readiness:${shiftId}`;
}

/**
 * Key of the asset fallback registry entry.
 * IN: assetId: string.
 * OUT: `asset:<assetId>`.
 * FAILS-WITH: never throws.
 */
export function assetFallbackKey(assetId: string): AssetFallbackKey {
  return `asset:${assetId}`;
}

/**
 * Key of the SOP metadata fallback registry entry.
 * IN: sopId: string.
 * OUT: `sop:<sopId>`.
 * FAILS-WITH: never throws.
 */
export function sopFallbackKey(sopId: string): SopFallbackKey {
  return `sop:${sopId}`;
}

/**
 * Key of the Teamwork Graph link fallback registry entry.
 * IN: assetId: string.
 * OUT: `twg:<assetId>`.
 * FAILS-WITH: never throws.
 */
export function twgFallbackKey(assetId: string): TwgFallbackKey {
  return `twg:${assetId}`;
}

/**
 * Key of the saved custom plant preset.
 * IN: none.
 * OUT: 'preset:custom'.
 * FAILS-WITH: never throws.
 */
export function customPresetKey(): CustomPresetKey {
  return 'preset:custom';
}

/**
 * Key of the custom plant metadata.
 * IN: none.
 * OUT: 'custom:meta'.
 * FAILS-WITH: never throws.
 */
export function customMetaKey(): CustomMetaKey {
  return 'custom:meta';
}

/**
 * Key of the Rovo-staged custom plant draft.
 * IN: none.
 * OUT: 'custom:draft'.
 * FAILS-WITH: never throws.
 */
export function customDraftKey(): CustomDraftKey {
  return 'custom:draft';
}

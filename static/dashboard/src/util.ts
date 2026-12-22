import type { StagedDraft } from './types';
/** Small pure helpers shared by the dashboard components. */

export const DEMO_HOST = 'saferange-demo.atlassian.net';

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** True when the bridge error means Forge Storage has no preset yet (first run on a fresh site). */
export const isPresetNotFound = (err: unknown): boolean => errorMessage(err).includes('PRESET_NOT_FOUND');

/** "v2.0", "V2.0", "vv2.0" and "2.0" all become "v2.0" (exactly one leading v). */
export function formatVersion(raw: string): string {
  return `v${raw.trim().replace(/^v+/i, '')}`;
}

export const sameVersion = (a: string, b: string): boolean => formatVersion(a) === formatVersion(b);

/** Fixture URLs carry an upper-case marker before the scheme (e.g. LABEL:https://...); the UI never shows or follows it. */
export const stripUrlMarker = (url: string): string => url.replace(/^[A-Z]+:(?=https?:\/\/)/, '').trim();

export function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(stripUrlMarker(raw));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

export function isDemoUrl(raw: string): boolean {
  return parseHttpUrl(raw)?.hostname === DEMO_HOST;
}

/** "2026-12-21T08:10:00Z" -> "08:10 UTC". */
export function clockTime(iso: string): string {
  return /T(\d\d:\d\d)/.test(iso) ? `${iso.slice(11, 16)} UTC` : iso;
}

export const dateOnly = (iso: string): string => iso.slice(0, 10);

export const timeStamp = (d: Date = new Date()): string => d.toTimeString().slice(0, 8);

/** Next minor version in the same style as `latest` (v2.1 -> v2.2). */
export function nextVersion(latest: string): string {
  const match = /^(v*)(\d+)\.(\d+)/i.exec(latest.trim());
  if (!match) return `${latest}.1`;
  return `${match[1] ?? ''}${match[2] ?? '0'}.${Number(match[3]) + 1}`;
}

/** Short plain-language meaning of each checklist step id in the three demo presets. Display only; never used for pass/fail. */
const STEP_LABELS: Record<string, string> = {
  C1: 'Confirm skid ID',
  C2: 'Record jacket-water temperature',
  C3: 'Record differential pressure',
  C4: 'Review open exceptions & handover owner',
  N1: 'Confirm bench ID & session',
  N2: 'Record bench transmitter zero',
  N3: 'Record room-temperature probe',
  N4: 'Record owner of open exceptions',
  E1: 'Match sample IDs to manifest',
  E2: 'Record humidity logger reading',
  E3: 'Record ambient temperature',
  E4: 'Reconcile manifest & exception owner',
};
/** Readable name for a step id (custom plant titles first, then the demo labels), or '' when unknown. */
export const stepLabel = (stepId: string, custom?: Record<string, string>): string =>
  (custom !== undefined && Object.hasOwn(custom, stepId) ? custom[stepId] : undefined) ?? STEP_LABELS[stepId] ?? '';
/** "C2" -> "C2 (middle dot) Record jacket-water temperature"; unknown ids stay as they are. */
export const stepText = (stepId: string, custom?: Record<string, string>): string => {
  const label = stepLabel(stepId, custom);
  return label === '' ? stepId : `${stepId} \u00b7 ${label}`;
};
const RPC_PREFIX = /^\s*There was an error invoking the function\s*-\s*/i;
const FRIENDLY_CODES: Record<string, string> = {
  SELF_APPROVAL: 'Self-approval blocked: You cannot approve your own waiver request.',
  ROLE_REQUIRED: 'Safety Officer required: Switch to Safety Officer (or a Jira safety-officers member) to approve.',
  WAIVER_NOT_PENDING: 'Already decided: Only a PENDING waiver can be approved.',
  CUSTOM_NOT_FOUND: 'No custom plant yet: use + Add Your Data to create one.',
  CUSTOM_ID_RESERVED: 'Asset ID is reserved: that ID belongs to a demo preset, choose a different Asset ID.',
  DURATION_INVALID: 'Invalid duration: Pick one of the offered durations.',
};
export interface FriendlyError {
  text: string;
  /** Machine code kept as a subtle tag so tests and auditors can still inspect it; null when none is present. */
  code: string | null;
}
/** Strips the Forge RPC transport prefix and turns known C5 rejections into plain sentences. Other messages are kept as is. */
export function friendlyError(raw: string): FriendlyError {
  const stripped = raw.replace(RPC_PREFIX, '').trim();
  const code = /\[C\d+:[\w-]+\]\s+([A-Z][A-Z0-9_]+)\b/.exec(stripped)?.[1] ?? Object.keys(FRIENDLY_CODES).find((c) => stripped.includes(c)) ?? null;
  const known = code === null ? undefined : FRIENDLY_CODES[code];
  return { text: known ?? stripped, code };
}
/** True for an APPROVED waiver whose expiry time has passed (same rule C4 enforces). */
export const isExpiredApproval = (w: { status: string; expiresAtIso: string | null }, nowMs: number): boolean =>
  w.status === 'APPROVED' && w.expiresAtIso !== null && Date.parse(w.expiresAtIso) <= nowMs;

/** Runtime guard for a bridge response: a usable staged draft, or null for null/undefined/malformed values. */
export function validStagedDraft(value: unknown): StagedDraft | null {
  if (typeof value !== 'object' || value === null) return null;
  const draft = (value as { draft?: unknown }).draft;
  if (typeof draft !== 'object' || draft === null) return null;
  if (!Array.isArray((draft as { steps?: unknown }).steps)) return null;
  return value as StagedDraft;
}

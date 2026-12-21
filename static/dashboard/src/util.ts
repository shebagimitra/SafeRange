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

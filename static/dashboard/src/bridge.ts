/**
 * The only backend entry point for the UI. Calls @forge/bridge invoke(...), or the fixture
 * mock when VITE_MOCK_MODE=true. Errors propagate to the caller; nothing is swallowed here.
 */
import type { ResolverMap, ResolverName } from './types';

export const MOCK_MODE = import.meta.env.VITE_MOCK_MODE === 'true';

/** Same fixed demo clock as mockBridge.ts (kept here so the real handlers are not pulled into this module). */
const MOCK_NOW_MS = Date.parse('2026-12-21T09:00:00Z');
/** Current time as the backend sees it: the fixed demo clock offline, the real clock in Forge. Used only to label waivers, never to decide safety. */
export const uiNowMs = (): number => (MOCK_MODE ? MOCK_NOW_MS : Date.now());
export async function invoke<N extends ResolverName>(
  name: N,
  payload?: ResolverMap[N]['req'],
): Promise<ResolverMap[N]['res']> {
  if (MOCK_MODE) {
    const { mockInvoke } = await import('./mockBridge');
    return mockInvoke(name, payload);
  }
  const bridge = await import('@forge/bridge');
  const result = await bridge.invoke(name, payload as Record<string, unknown> | undefined);
  return result as ResolverMap[N]['res'];
}

/** Cloud URL to pass to router.open: relative path for /browse/ links on any host (Forge-built links may carry api.atlassian.com) and for *.atlassian.net /wiki/ links, else the full https URL. */
export function routerTarget(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const isCloud = parsed.hostname.endsWith('.atlassian.net');
  if (parsed.pathname.startsWith('/browse/') || (isCloud && parsed.pathname.startsWith('/wiki/'))) {
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return parsed.href;
}

/** Opens a link in a new tab. Forge Custom UI iframes are sandboxed, so this uses router.open; local mock mode or a missing router falls back to window.open. */
export async function openLink(url: string): Promise<void> {
  const target = MOCK_MODE ? null : routerTarget(url);
  if (target !== null) {
    try {
      const bridge = await import('@forge/bridge');
      if (typeof bridge.router?.open === 'function') {
        await bridge.router.open(target);
        return;
      }
    } catch {
      // fall through to window.open
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * Opens the Rovo chat on the SafeRange agent with an empty input, so the user types freely (no prompt is sent; Forge only).
 * Resolves true when Rovo opened; false in mock mode, outside Forge, or when Rovo is disabled or throws, so the UI can show a manual fallback.
 */
export async function openRovoAgent(): Promise<boolean> {
  if (MOCK_MODE) return false;
  try {
    const { rovo } = await import('@forge/bridge');
    if (typeof rovo?.isEnabled !== 'function' || typeof rovo.open !== 'function') return false;
    if (!(await rovo.isEnabled())) return false;
    await rovo.open({ type: 'forge', agentName: 'SafeRange Shift Reporter', agentKey: 'saferange-safety-advisor' });
    return true;
  } catch {
    return false;
  }
}
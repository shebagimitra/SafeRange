/**
 * The only backend entry point for the UI. Calls @forge/bridge invoke(...), or the fixture
 * mock when VITE_MOCK_MODE=true. Errors propagate to the caller; nothing is swallowed here.
 */
import type { ResolverMap, ResolverName } from './types';

export const MOCK_MODE = import.meta.env.VITE_MOCK_MODE === 'true';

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

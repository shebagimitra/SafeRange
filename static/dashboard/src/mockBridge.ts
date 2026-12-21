/**
 * Fixture-backed stand-in for the Forge resolvers. Loaded only when VITE_MOCK_MODE=true.
 * It records simulated events but does no safety math: pass/fail results come from the fixture.
 */
import presetFixture from '../../../tests/fixtures/preset.fixture.json';
import readinessFixture from '../../../tests/fixtures/readiness.fixture.json';
import type { DashboardState, IndustryPreset, ReadinessReport, ResolverMap, ResolverName } from './types';

const clone = <T,>(value: T): T => structuredClone(value);

let state: DashboardState = { preset: clone(presetFixture) as IndustryPreset, lastReadiness: null };

export function resetMock(): void {
  state = { preset: clone(presetFixture) as IndustryPreset, lastReadiness: null };
}

const delay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

export async function mockInvoke<N extends ResolverName>(
  name: N,
  payload?: ResolverMap[N]['req'],
): Promise<ResolverMap[N]['res']> {
  await delay();
  const result: unknown = handle(name, payload);
  return clone(result) as ResolverMap[N]['res'];
}

function handle(name: ResolverName, payload: unknown): unknown {
  switch (name) {
    case 'getDashboardState':
      return state;
    case 'runReadinessCheck':
      state = { ...state, lastReadiness: clone(readinessFixture) as ReadinessReport };
      return state.lastReadiness;
    case 'loadDemoPreset': {
      const { presetId } = payload as ResolverMap['loadDemoPreset']['req'];
      if (presetId !== presetFixture.presetId) {
        throw new Error(`FIXTURE: mock mode only ships the "${presetFixture.presetId}" preset, not "${presetId}"`);
      }
      resetMock();
      return state;
    }
    case 'injectSimulatedEvent': {
      const { event } = payload as ResolverMap['injectSimulatedEvent']['req'];
      // Mock mode cannot recompute readiness; it only acknowledges the event.
      state = { ...state, lastReadiness: null };
      void event;
      return state;
    }
    case 'triggerHeartbeatAudit':
      return { message: 'FIXTURE: heartbeat audit recorded for the mock asset' };
  }
}

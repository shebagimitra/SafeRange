/**
 * Offline stand-in for the Forge resolvers. Loaded only when VITE_MOCK_MODE=true (bridge.ts imports it dynamically behind that flag,
 * so production builds drop it together with the seed data).
 * It runs the real C8 resolvers on in-memory storage over the three raw seeds (chemical, nuclear, explosives) normalized by src/seed/normalize.ts,
 * so mock results come from the same deterministic code as production. No pass/fail logic is written here.
 */
import chemicalSeed from '../../../seed/chemical.json';
import explosivesSeed from '../../../seed/explosives.json';
import nuclearSeed from '../../../seed/nuclear.json';
import {
  approveWaiver,
  checkWorkflowGate,
  getDashboardState,
  injectSimulatedEvent,
  loadDemoPreset,
  logStepCheck,
  requestWaiver,
  runReadinessCheck,
  triggerHeartbeatAudit,
} from '../../../src/handlers/resolvers';
import type { AssetStatus } from '../../../src/contracts/asset';
import type { SopMetadata } from '../../../src/contracts/sop';
import type { TwgLink } from '../../../src/contracts/twg';
import { createSeedLoader } from '../../../src/seed/normalize';
import {
  assetFallbackKey,
  sopFallbackKey,
  twgFallbackKey,
  type HandlerDeps,
  type StorageKey,
} from '../../../src/shared/atlassian-clients';
import type { ResolverMap, ResolverName } from './types';

/** Fixed demo clock: the seeds' evaluationDate, so calibration and deadlines behave the same on every run. */
const MOCK_NOW_ISO = '2026-12-21T09:00:00Z';
const clone = <T,>(value: T): T => structuredClone(value);
const delay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

let pending: Promise<HandlerDeps> | null = null;

/** Drops all mock state; the next call starts again on the chemical preset. */
export function resetMock(): void {
  pending = null;
}

function createDeps(): HandlerDeps {
  const store = new Map<StorageKey, unknown>();
  // Clients serve what loadDemoPreset registered in storage, as the live JSM / Confluence / Teamwork Graph lookups would.
  const registered = <T,>(key: StorageKey): Promise<T | null> => {
    const value = store.get(key);
    return Promise.resolve(value === undefined ? null : (clone(value) as T));
  };
  let published = 0;
  const counters = new Map<string, number>();
  return {
    storage: {
      get: (key) => Promise.resolve(clone(store.get(key))),
      set: (key, value) => {
        store.set(key, clone(value));
        return Promise.resolve();
      },
    },
    clients: {
      getAssetStatus: (assetId) => registered<AssetStatus>(assetFallbackKey(assetId)),
      getSopMetadata: (sopId) => registered<SopMetadata>(sopFallbackKey(sopId)),
      getTwgLinks: (assetId) => registered<TwgLink[]>(twgFallbackKey(assetId)),
      publishDailyReport: ({ auditDateIso }) => {
        published += 1;
        return Promise.resolve({ pageId: `mock-page-${published}`, url: `https://saferange-demo.atlassian.net/wiki/reports/${auditDateIso}` });
      },
    },
    clock: { nowIso: () => MOCK_NOW_ISO },
    ids: {
      nextId: (prefix) => {
        const next = (counters.get(prefix) ?? 0) + 1;
        counters.set(prefix, next);
        return `${prefix}-mock-${next}`;
      },
    },
    seeds: createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed }),
  };
}

function ensureDeps(): Promise<HandlerDeps> {
  pending ??= (async () => {
    const deps = createDeps();
    await loadDemoPreset(deps, { presetId: 'chemical' });
    return deps;
  })();
  return pending;
}

export async function mockInvoke<N extends ResolverName>(
  name: N,
  payload?: ResolverMap[N]['req'],
): Promise<ResolverMap[N]['res']> {
  await delay();
  const deps = await ensureDeps();
  const result: unknown = await handle(deps, name, payload);
  return clone(result) as ResolverMap[N]['res'];
}

function handle(deps: HandlerDeps, name: ResolverName, payload: unknown): Promise<unknown> {
  switch (name) {
    case 'getDashboardState':
      return getDashboardState(deps);
    case 'runReadinessCheck':
      return runReadinessCheck(deps, payload);
    case 'loadDemoPreset':
      return loadDemoPreset(deps, payload);
    case 'logStepCheck':
      return logStepCheck(deps, payload);
    case 'injectSimulatedEvent':
      return injectSimulatedEvent(deps, payload);
    case 'triggerHeartbeatAudit':
      return triggerHeartbeatAudit(deps, payload);
    case 'requestWaiver':
      return requestWaiver(deps, payload);
    case 'approveWaiver':
      return approveWaiver(deps, payload);
    case 'checkWorkflowGate':
      return checkWorkflowGate(deps, payload);
  }
}

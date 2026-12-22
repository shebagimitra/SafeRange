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
  acknowledgeDriftHold,
  acknowledgeLatestSop,
  approveWaiver,
  checkWorkflowGate,
  clearEquipmentHold,
  dismissStagedDraft,
  getDashboardState,
  getStagedDraft,
  injectSimulatedEvent,
  loadCleanBaseline,
  loadCustomScenario,
  loadDemoPreset,
  logShiftObservation,
  logStepCheck,
  requestWaiver,
  runReadinessCheck,
  saveCustomScenario,
  stageCustomDraft,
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
import type { CurrentActor, ResolverMap, ResolverName, SopSyncResult } from './types';

/** Fixed demo clock: the seeds' evaluationDate, so calibration and deadlines behave the same on every run. */
const MOCK_NOW_ISO = '2026-12-21T09:00:00Z';
const clone = <T,>(value: T): T => structuredClone(value);
const delay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

let pending: Promise<HandlerDeps> | null = null;
let lastPublishedUrl: string | undefined;
/** Clearly labeled stand-in for the live Jira identity (the real one comes from the getCurrentActor resolver). */
export const MOCK_JIRA_ACTOR: CurrentActor = {
  accountId: 'mock-account-0001',
  displayName: 'MOCK Jira User (offline demo)',
  groups: ['safety-officers'],
  isSafetyOfficer: true,
};

/** Drops all mock state; the next call starts again on the chemical preset. */
export function resetMock(): void {
  pending = null;
  lastPublishedUrl = undefined;
}

/** Test and demo helper standing in for the Rovo action stage-custom-draft: stages a draft in the mock storage (never activates it). */
export async function mockStageDraft(payload: unknown): Promise<unknown> {
  return stageCustomDraft(await ensureDeps(), payload);
}

/** Test and demo helper standing in for the Rovo action log-shift-observation: records a field observation in the mock storage (never resolves anything). */
export async function mockLogObservation(payload: unknown): Promise<unknown> {
  return logShiftObservation(await ensureDeps(), payload);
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
        if (value === null || value === undefined) return Promise.reject(new TypeError(`refusing to store ${String(value)} at ${key}; use delete`));
        store.set(key, clone(value));
        return Promise.resolve();
      },
      delete: (key) => {
        store.delete(key);
        return Promise.resolve();
      },
    },
    clients: {
      getAssetStatus: (assetId) => registered<AssetStatus>(assetFallbackKey(assetId)),
      getSopMetadata: (sopId) => registered<SopMetadata>(sopFallbackKey(sopId)),
      getTwgLinks: (assetId) => registered<TwgLink[]>(twgFallbackKey(assetId)),
      publishDailyReport: ({ auditDateIso }) => {
        published += 1;
        lastPublishedUrl = `https://saferange-demo.atlassian.net/wiki/reports/${auditDateIso}`;
        return Promise.resolve({ pageId: `mock-page-${published}`, url: lastPublishedUrl });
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

/** Mirrors src/index.ts applyActorMode: LIVE_JIRA replaces client identity with the (mock) Jira actor; the flag itself never reaches the strict C8 schema. */
function withActor(payload: unknown, live: Record<string, unknown>): unknown {
  if (typeof payload !== 'object' || payload === null) return payload;
  const { actorMode, ...rest } = payload as Record<string, unknown>;
  return actorMode === 'LIVE_JIRA' ? { ...rest, ...live } : rest;
}
/** Mirrors the live syncSopToConfluence resolver: the active SOP gets a (mock) Confluence page and its CONFLUENCE_SOP link in storage points at it. */
async function syncSop(deps: HandlerDeps): Promise<SopSyncResult> {
  const { preset } = await getDashboardState(deps);
  const { sop } = preset;
  const assetId = preset.activeShift.assetId;
  const title = `${sop.sopId} - ${sop.title} (${sop.latestApprovedVersion})`;
  const url = `https://saferange-mock.atlassian.net/wiki/spaces/SAFERANGE/pages/mock-sop-${sop.sopId}`;
  const links = ((await deps.storage.get(twgFallbackKey(assetId))) as TwgLink[] | undefined) ?? [];
  const isSop = (link: TwgLink): boolean => link.targetType === 'CONFLUENCE_SOP' && link.targetId === sop.sopId;
  const next = links.some(isSop)
    ? links.map((link) => (isSop(link) ? { ...link, url } : link))
    : [...links, { sourceAssetId: assetId, targetType: 'CONFLUENCE_SOP' as const, targetId: sop.sopId, title, url }];
  await deps.storage.set(twgFallbackKey(assetId), next);
  return { pageId: `mock-sop-${sop.sopId}`, url, title };
}
function handle(deps: HandlerDeps, name: ResolverName, payload: unknown): Promise<unknown> {
  switch (name) {
    case 'getDashboardState':
      return getDashboardState(deps);
    case 'getCurrentActor':
      return Promise.resolve(MOCK_JIRA_ACTOR);
    case 'runReadinessCheck':
      return runReadinessCheck(deps, payload);
    case 'loadDemoPreset':
      return loadDemoPreset(deps, payload);
    case 'loadCleanBaseline':
      return loadCleanBaseline(deps, payload);
    case 'logStepCheck':
      return logStepCheck(deps, payload);
    case 'injectSimulatedEvent':
      return injectSimulatedEvent(deps, payload);
    case 'triggerHeartbeatAudit':
      return triggerHeartbeatAudit(deps, payload).then((summary) => (lastPublishedUrl === undefined ? summary : { ...summary, publishedUrl: lastPublishedUrl }));
    case 'requestWaiver':
      return requestWaiver(deps, withActor(payload, { requestedBy: MOCK_JIRA_ACTOR.accountId }));
    case 'approveWaiver':
      return approveWaiver(deps, withActor(payload, { approverId: MOCK_JIRA_ACTOR.accountId, approverRoles: ['SAFETY_OFFICER'] }));
    case 'checkWorkflowGate':
      return checkWorkflowGate(deps, payload);
    case 'acknowledgeLatestSop':
      return acknowledgeLatestSop(deps, payload);
    case 'acknowledgeDriftHold':
      return acknowledgeDriftHold(deps, withActor(payload, { reviewerId: MOCK_JIRA_ACTOR.accountId, reviewerRoles: ['SAFETY_OFFICER'] }));
    case 'clearEquipmentHold':
      return clearEquipmentHold(deps, withActor(payload, { reviewerId: MOCK_JIRA_ACTOR.accountId, reviewerRoles: ['SAFETY_OFFICER'] }));
    case 'saveCustomScenario':
      return saveCustomScenario(deps, payload);
    case 'loadCustomScenario':
      return loadCustomScenario(deps);
    case 'getStagedDraft':
      return getStagedDraft(deps);
    case 'dismissStagedDraft':
      return dismissStagedDraft(deps);
    case 'syncSopToConfluence':
      return syncSop(deps);
  }
}

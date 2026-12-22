/**
 * PURPOSE: Forge runtime entrypoint. Registers the dashboard resolver and exports the validator, trigger and Rovo action functions named in manifest.yml.
 * INPUT: Forge invocation payloads and events (resolver { payload }, Rovo action inputs, Jira validator event, scheduled trigger).
 * OUTPUT: Resolver definitions and thin wrappers that return exactly what the matching src/handlers/* function returns.
 * CALLED BY: Forge runtime via manifest.yml function handlers (index.handler, index.shiftWorkflowValidator, index.heartbeatTrigger, index.rovoRunReadinessCheck, index.rovoGetDriftHistory, index.rovoLogShiftObservation).
 * CALLS: @forge/resolver, src/handlers/{resolvers,rovo,trigger}.ts, src/forge/{runtime,jiraClient}.ts. No business logic here.
 * IF IT BREAKS CHECK: tests/handlers/forge-entry.test.ts and manifest.yml function names.
 */
import Resolver from '@forge/resolver';
import {
  createHandlerDeps,
  runWorkflowValidator,
  syncActiveSopToConfluence,
  withActiveDefaults,
  type ValidatorResponse,
} from './forge/runtime';
import { fetchCurrentJiraActor, type CurrentJiraActor } from './forge/jiraClient';
import type { HandlerDeps } from './shared/atlassian-clients';
import type { DriftAssessment } from './contracts/drift';
import type { ReadinessReport } from './contracts/readiness';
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
  saveCustomScenario,
  stageCustomDraft,
  triggerHeartbeatAudit,
} from './handlers/resolvers';
import { getDriftHistory, runReadinessCheck } from './handlers/rovo';
import { scheduledHeartbeatAudit, type AuditOutcome } from './handlers/trigger';

interface ResolverRequest {
  readonly payload?: unknown;
}

type IdKey = 'shiftId' | 'assetId';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim().length === 0);
}

function nameMatches(query: string, candidate: string): boolean {
  const q = query.trim().toLowerCase();
  const c = candidate.trim().toLowerCase();
  return q.length > 0 && (c === q || c.includes(q));
}

/**
 * Deterministic name-to-ID resolver for Rovo actions only. Rovo may pass display names ("Run 107", "Water Distillation Trainer").
 * Blank ids default to the active preset; names resolve to ids only on an exact/substring match (assets: exactly one); anything else is passed through unchanged so C8 still fails loudly.
 * IN: deps, payload: unknown, keys to resolve. OUT: payload restricted to the keys with ids resolved; non-object payloads and a missing preset:active pass through untouched.
 * FAILS-WITH: never throws itself (storage errors propagate from deps.storage.get).
 */
async function resolveRovoIds(deps: HandlerDeps, payload: unknown, keys: readonly IdKey[]): Promise<unknown> {
  if (!isRecord(payload)) {
    return payload;
  }
  const preset: unknown = await deps.storage.get('preset:active');
  const active = isRecord(preset) && isRecord(preset['activeShift']) ? preset['activeShift'] : undefined;
  if (active === undefined) {
    return withActiveDefaults(deps, payload, keys);
  }
  const assets = isRecord(preset) && Array.isArray(preset['assets']) ? preset['assets'].filter(isRecord) : [];
  const resolved: Record<string, unknown> = {};
  for (const key of keys) {
    const raw = payload[key];
    if (isBlank(raw)) {
      resolved[key] = active[key];
    } else if (typeof raw !== 'string') {
      resolved[key] = raw;
    } else if (key === 'shiftId') {
      const matchesActive = raw === active['shiftId'] || (typeof active['batchName'] === 'string' && nameMatches(raw, active['batchName']));
      resolved[key] = matchesActive ? active['shiftId'] : raw;
    } else if (assets.some((asset) => asset['assetId'] === raw)) {
      resolved[key] = raw;
    } else {
      const matches = assets.filter((asset) => typeof asset['name'] === 'string' && nameMatches(raw, asset['name']));
      resolved[key] = matches.length === 1 ? matches[0]?.['assetId'] : raw;
    }
  }
  return resolved;
}
/**
 * Actor resolution for waiver and drift-hold resolvers. LIVE_JIRA: the actor comes from Jira server-side and any client-supplied identity/role keys are discarded.
 * DEMO_ACTOR or omitted: the payload passes through unchanged apart from the actorMode flag itself. Any other actorMode value is left in the payload so C8's strict schema rejects it.
 * IN: payload: unknown; identity: maps the Jira actor to the payload keys it owns. OUT: payload for the C8 handler.
 * FAILS-WITH: SafeRangeError('C8', 'jira-identity', 'JIRA_IDENTITY_FAILED') in LIVE_JIRA mode when the lookup fails.
 */
async function applyActorMode(payload: unknown, identity: (actor: CurrentJiraActor) => Record<string, unknown>): Promise<unknown> {
  if (!isRecord(payload) || !('actorMode' in payload)) {
    return payload;
  }
  const { actorMode, ...rest } = payload;
  if (actorMode === 'DEMO_ACTOR' || actorMode === undefined) {
    return rest;
  }
  if (actorMode !== 'LIVE_JIRA') {
    return payload;
  }
  const clean = Object.fromEntries(Object.entries(rest).filter(([key]) => !['requestedBy', 'approverId', 'approverRoles', 'reviewerId', 'reviewerRoles'].includes(key)));
  return { ...clean, ...identity(await fetchCurrentJiraActor()) };
}

/** Readable names of the demo preset steps (same wording as static/dashboard/src/util.ts). Display only; never used for pass/fail. */
const DEFAULT_STEP_TITLES: Readonly<Record<string, string>> = {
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

/**
 * Step titles shown next to the step IDs on the published SOP page: the demo preset titles, overridden by the stored custom plant titles (custom:meta) while the custom scenario is active.
 * IN: deps: HandlerDeps. OUT: Record of stepId to non-empty title.
 * FAILS-WITH: never throws for malformed custom:meta (ignored); storage errors propagate from deps.storage.get.
 */
async function buildStepTitles(deps: HandlerDeps): Promise<Record<string, string>> {
  const titles: Record<string, string> = { ...DEFAULT_STEP_TITLES };
  const meta: unknown = await deps.storage.get('custom:meta');
  if (isRecord(meta) && meta['isCustomActive'] === true && isRecord(meta['stepTitles'])) {
    for (const [stepId, title] of Object.entries(meta['stepTitles'])) {
      if (typeof title === 'string' && title.trim() !== '') titles[stepId] = title;
    }
  }
  return titles;
}

const resolver = new Resolver();
resolver.define('getDashboardState', () => getDashboardState(createHandlerDeps()));
resolver.define('runReadinessCheck', ({ payload }: ResolverRequest) => runReadinessCheck(createHandlerDeps(), payload));
resolver.define('logStepCheck', ({ payload }: ResolverRequest) => logStepCheck(createHandlerDeps(), payload));
resolver.define('triggerHeartbeatAudit', async ({ payload }: ResolverRequest) => {
  const deps = createHandlerDeps();
  let publishedUrl: string | undefined;
  const publish = deps.clients.publishDailyReport.bind(deps.clients);
  deps.clients.publishDailyReport = async (input) => {
    const published = await publish(input);
    publishedUrl = published.url;
    return published;
  };
  const summary = await triggerHeartbeatAudit(deps, payload);
  return publishedUrl === undefined ? summary : { ...summary, publishedUrl };
});
resolver.define('loadDemoPreset', ({ payload }: ResolverRequest) => loadDemoPreset(createHandlerDeps(), payload));
resolver.define('loadCleanBaseline', ({ payload }: ResolverRequest) => loadCleanBaseline(createHandlerDeps(), payload));
resolver.define('injectSimulatedEvent', ({ payload }: ResolverRequest) => injectSimulatedEvent(createHandlerDeps(), payload));
resolver.define('getCurrentActor', () => fetchCurrentJiraActor());
resolver.define('requestWaiver', async ({ payload }: ResolverRequest) =>
  requestWaiver(createHandlerDeps(), await applyActorMode(payload, (actor) => ({ requestedBy: actor.accountId }))),
);
resolver.define('approveWaiver', async ({ payload }: ResolverRequest) =>
  approveWaiver(
    createHandlerDeps(),
    await applyActorMode(payload, (actor) => ({ approverId: actor.accountId, approverRoles: actor.isSafetyOfficer ? ['SAFETY_OFFICER'] : [] })),
  ),
);
resolver.define('acknowledgeLatestSop', ({ payload }: ResolverRequest) => acknowledgeLatestSop(createHandlerDeps(), payload));
resolver.define('acknowledgeDriftHold', async ({ payload }: ResolverRequest) =>
  acknowledgeDriftHold(createHandlerDeps(), await applyActorMode(payload, (actor) => ({ reviewerId: actor.accountId, reviewerRoles: actor.isSafetyOfficer ? ['SAFETY_OFFICER'] : [] }))),
);
resolver.define('clearEquipmentHold', async ({ payload }: ResolverRequest) =>
  clearEquipmentHold(createHandlerDeps(), await applyActorMode(payload, (actor) => ({ reviewerId: actor.accountId, reviewerRoles: actor.isSafetyOfficer ? ['SAFETY_OFFICER'] : [] }))),
);
resolver.define('saveCustomScenario', ({ payload }: ResolverRequest) => saveCustomScenario(createHandlerDeps(), payload));
resolver.define('getStagedDraft', () => getStagedDraft(createHandlerDeps()));
resolver.define('dismissStagedDraft', () => dismissStagedDraft(createHandlerDeps()));
resolver.define('loadCustomScenario', () => loadCustomScenario(createHandlerDeps()));
resolver.define('syncSopToConfluence', async () => {
  const deps = createHandlerDeps();
  return syncActiveSopToConfluence(deps, await buildStepTitles(deps));
});
resolver.define('checkWorkflowGate', ({ payload }: ResolverRequest) => checkWorkflowGate(createHandlerDeps(), payload));

/** Dashboard resolver entrypoint (manifest function `resolver`). */
export const handler = resolver.getDefinitions();

/**
 * Rovo action run-readiness-check: advice for a human supervisor, never a clearance.
 * IN: payload: unknown ({ shiftId?, assetId? }; absent ids default to the active preset's shift).
 * OUT: ReadinessReport from src/handlers/rovo.ts runReadinessCheck.
 * FAILS-WITH: SafeRangeError from the C8 handler (e.g. PAYLOAD_INVALID, SHIFT_NOT_FOUND, PRESET_NOT_FOUND).
 */
export async function rovoRunReadinessCheck(payload?: unknown): Promise<ReadinessReport> {
  const deps = createHandlerDeps();
  return runReadinessCheck(deps, await resolveRovoIds(deps, payload, ['shiftId', 'assetId']));
}

/**
 * Rovo action stage-custom-draft: stages a custom plant draft in Forge Storage for human approval on the dashboard. Never changes the active scenario.
 * IN: payload: unknown (flat primitives, see stageCustomDraft).
 * OUT: { staged: true, summary, draft }.
 * FAILS-WITH: SafeRangeError from the C8 handler (PAYLOAD_INVALID, CUSTOM_ID_RESERVED, STORAGE_FAILED).
 */
export async function rovoStageCustomDraft(payload?: unknown): ReturnType<typeof stageCustomDraft> {
  return stageCustomDraft(createHandlerDeps(), payload);
}

/**
 * Rovo action log-shift-observation: records a field observation (sensor reading, late check, SOP revision, equipment hold) on the active shift. Resolution stays with humans in the Control Room.
 * IN: payload: unknown (flat primitives, see logShiftObservation).
 * OUT: { recorded: true, observationType, assetId, shiftId, readinessStatus, summary }.
 * FAILS-WITH: SafeRangeError from the C8 handler (PAYLOAD_INVALID, PRESET_NOT_FOUND, STEP_NOT_FOUND, STORAGE_FAILED).
 */
export async function rovoLogShiftObservation(payload?: unknown): ReturnType<typeof logShiftObservation> {
  return logShiftObservation(createHandlerDeps(), payload);
}
/**
 * Rovo action get-drift-history.
 * IN: payload: unknown ({ assetId? }; an absent assetId defaults to the active preset's asset).
 * OUT: DriftAssessment from src/handlers/rovo.ts getDriftHistory.
 * FAILS-WITH: SafeRangeError from the C8 handler (e.g. PAYLOAD_INVALID, PRESET_NOT_FOUND).
 */
export async function rovoGetDriftHistory(payload?: unknown): Promise<DriftAssessment> {
  const deps = createHandlerDeps();
  return getDriftHistory(deps, await resolveRovoIds(deps, payload, ['assetId']));
}

/**
 * Daily scheduled trigger entrypoint (manifest function `heartbeat-trigger`).
 * IN: none.
 * OUT: AuditOutcome from src/handlers/trigger.ts scheduledHeartbeatAudit.
 * FAILS-WITH: SafeRangeError from the C8 handler (e.g. PRESET_NOT_FOUND, UPSTREAM_FAILED).
 */
export async function heartbeatTrigger(): Promise<AuditOutcome> {
  return scheduledHeartbeatAudit(createHandlerDeps());
}

/**
 * Jira workflow validator entrypoint. Fails closed: any error blocks the transition.
 * IN: event: unknown Jira validator event (shift id from event.shiftId or event.issue.key).
 * OUT: { result: decision.allowed, errorMessage: blocking reasons joined by '; ' }, or { result: false, errorMessage } on any error.
 * FAILS-WITH: never throws.
 */
export async function shiftWorkflowValidator(event: unknown): Promise<ValidatorResponse> {
  return runWorkflowValidator(createHandlerDeps(), event);
}

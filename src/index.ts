/**
 * PURPOSE: Forge runtime entrypoint. Registers the dashboard resolver and exports the validator, trigger and Rovo action functions named in manifest.yml.
 * INPUT: Forge invocation payloads and events (resolver { payload }, Rovo action inputs, Jira validator event, scheduled trigger).
 * OUTPUT: Resolver definitions and thin wrappers that return exactly what the matching src/handlers/* function returns.
 * CALLED BY: Forge runtime via manifest.yml function handlers (index.handler, index.shiftWorkflowValidator, index.heartbeatTrigger, index.rovoRunReadinessCheck, index.rovoGetDriftHistory).
 * CALLS: @forge/resolver, src/handlers/{resolvers,rovo,trigger}.ts, src/forge/runtime.ts. No business logic here.
 * IF IT BREAKS CHECK: tests/handlers/forge-entry.test.ts and manifest.yml function names.
 */
import Resolver from '@forge/resolver';
import {
  createHandlerDeps,
  runWorkflowValidator,
  withActiveDefaults,
  type ValidatorResponse,
} from './forge/runtime';
import type { DriftAssessment } from './contracts/drift';
import type { ReadinessReport } from './contracts/readiness';
import {
  getDashboardState,
  injectSimulatedEvent,
  loadDemoPreset,
  logStepCheck,
  triggerHeartbeatAudit,
} from './handlers/resolvers';
import { getDriftHistory, runReadinessCheck } from './handlers/rovo';
import { scheduledHeartbeatAudit, type AuditOutcome } from './handlers/trigger';

interface ResolverRequest {
  readonly payload?: unknown;
}

const resolver = new Resolver();
resolver.define('getDashboardState', () => getDashboardState(createHandlerDeps()));
resolver.define('runReadinessCheck', ({ payload }: ResolverRequest) => runReadinessCheck(createHandlerDeps(), payload));
resolver.define('logStepCheck', ({ payload }: ResolverRequest) => logStepCheck(createHandlerDeps(), payload));
resolver.define('triggerHeartbeatAudit', ({ payload }: ResolverRequest) => triggerHeartbeatAudit(createHandlerDeps(), payload));
resolver.define('loadDemoPreset', ({ payload }: ResolverRequest) => loadDemoPreset(createHandlerDeps(), payload));
resolver.define('injectSimulatedEvent', ({ payload }: ResolverRequest) => injectSimulatedEvent(createHandlerDeps(), payload));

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
  return runReadinessCheck(deps, await withActiveDefaults(deps, payload, ['shiftId', 'assetId']));
}

/**
 * Rovo action get-drift-history.
 * IN: payload: unknown ({ assetId? }; an absent assetId defaults to the active preset's asset).
 * OUT: DriftAssessment from src/handlers/rovo.ts getDriftHistory.
 * FAILS-WITH: SafeRangeError from the C8 handler (e.g. PAYLOAD_INVALID, PRESET_NOT_FOUND).
 */
export async function rovoGetDriftHistory(payload?: unknown): Promise<DriftAssessment> {
  const deps = createHandlerDeps();
  return getDriftHistory(deps, await withActiveDefaults(deps, payload, ['assetId']));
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

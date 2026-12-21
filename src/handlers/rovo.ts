/**
 * PURPOSE: C8 Rovo action handlers. runReadinessCheck is the dashboard resolver function itself (one execution path); getDriftHistory delegates to C1.
 * INPUT: HandlerDeps and unknown Rovo action payloads ({ shiftId, assetId } or { assetId }); live rovo:action limits are VERIFY #4.
 * OUTPUT: ReadinessReport (C3) or DriftAssessment (C1) for the Rovo Agent to explain. Advice only: a human supervisor decides.
 * CALLED BY: Forge rovo:action wiring (P5) and tests/handlers/forge-handlers.test.ts.
 * CALLS: zod, src/components/drift-detector (C1), src/contracts/common.ts, src/handlers/resolvers.ts, src/handlers/internal.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/handlers/forge-handlers.test.ts ('rovo.*') and the 'C8' log lines.
 */
import { z } from 'zod';
import { assessDrift } from '../components/drift-detector/index';
import { NonEmptyString } from '../contracts/common';
import type { DriftAssessment } from '../contracts/drift';
import type { HandlerDeps } from '../shared/atlassian-clients';
import { createLogger } from '../shared/logger';
import { loadHeartbeats, parsePayload } from './internal';

/** Same function object as the dashboard resolver, so Rovo and the dashboard can never diverge. */
export { runReadinessCheck } from './resolvers';

const logger = createLogger('C8');

const DriftHistoryPayloadSchema = z.strictObject({ assetId: NonEmptyString });

/**
 * C1 drift assessment of the stored `heartbeats:<assetId>` history (absent history is empty).
 * IN: deps: HandlerDeps; payload: unknown ({ assetId: non-empty string }, no extra keys).
 * OUT: DriftAssessment exactly as computed by C1 assessDrift.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-heartbeats', 'STORAGE_FAILED' | 'STORAGE_INVALID');
 *             C1 SafeRangeErrors (e.g. HEARTBEATS_DUPLICATE) propagate unchanged.
 */
export async function getDriftHistory(deps: HandlerDeps, payload?: unknown): Promise<DriftAssessment> {
  const { assetId } = parsePayload(DriftHistoryPayloadSchema, payload);
  const heartbeats = await loadHeartbeats(deps, assetId);
  logger.info('drift-history', 'drift history requested', { assetId, recordCount: heartbeats.length });
  return assessDrift(assetId, heartbeats);
}

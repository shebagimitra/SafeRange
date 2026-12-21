/**
 * PURPOSE: C8 Forge scheduledTrigger handler. Runs the nightly Heartbeat Audit for the active shift and publishes the Confluence Daily Report.
 * INPUT: HandlerDeps (Forge Storage 'preset:active', `shift:<id>`, `heartbeats:<assetId>`, `waivers:<shiftId>`, clients, clock). No payload.
 * OUTPUT: AuditOutcome (audit date, asset, heartbeat and exception counts, published Confluence page).
 * CALLED BY: Forge scheduledTrigger wiring (P5) and tests/handlers/forge-handlers.test.ts.
 * CALLS: src/handlers/internal.ts (append-and-publish path, which delegates to C6), src/shared/atlassian-clients.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/handlers/forge-handlers.test.ts ('trigger.scheduledHeartbeatAudit') and the 'C8' log lines.
 */
import type { HandlerDeps } from '../shared/atlassian-clients';
import { createLogger } from '../shared/logger';
import { auditAndPublish, loadActivePreset, loadShift, type AuditOutcome } from './internal';

export type { AuditOutcome } from './internal';

const logger = createLogger('C8');

/**
 * Nightly heartbeat audit. Appends one C6 heartbeat for the active shift to `heartbeats:<assetId>` (never wipes history), then publishes.
 * IN: deps: HandlerDeps.
 * OUT: AuditOutcome.
 * FAILS-WITH: SafeRangeError('C8', 'load-preset', 'PRESET_NOT_FOUND'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'publish-report', 'UPSTREAM_FAILED') after the heartbeat is already appended; storage errors from src/handlers/internal.ts.
 */
export async function scheduledHeartbeatAudit(deps: HandlerDeps): Promise<AuditOutcome> {
  logger.info('scheduled-audit', 'scheduled heartbeat audit triggered');
  const preset = await loadActivePreset(deps);
  const shift = await loadShift(deps, preset.activeShift.shiftId);
  return auditAndPublish(deps, shift.assetId, [shift]);
}

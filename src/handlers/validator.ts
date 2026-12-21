/**
 * PURPOSE: C8 Forge jira:workflowValidator handler. Loads the shift, latest SOP and waivers, and returns the C4 decision unchanged.
 * INPUT: HandlerDeps and an unknown payload { shiftId } (the live Jira validator event shape is a P5 VERIFY item).
 * OUTPUT: ValidationDecision exactly as computed by C4 Workflow Validator. The supervisor still makes the final call.
 * CALLED BY: Forge jira:workflowValidator wiring (P5) and tests/handlers/forge-handlers.test.ts.
 * CALLS: zod, src/components/workflow-validator (C4), src/contracts/common.ts, src/handlers/internal.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/handlers/forge-handlers.test.ts ('validator.workflowValidator') and the 'C8' log lines.
 */
import { z } from 'zod';
import { validateShiftTransition } from '../components/workflow-validator/index';
import { NonEmptyString } from '../contracts/common';
import type { ValidationDecision } from '../contracts/validation';
import type { HandlerDeps } from '../shared/atlassian-clients';
import { createLogger } from '../shared/logger';
import { loadShift, loadSop, loadWaivers, parsePayload } from './internal';

const logger = createLogger('C8');

const WorkflowValidatorPayloadSchema = z.strictObject({ shiftId: NonEmptyString });

/**
 * Decide whether a Jira shift transition may proceed, by delegating to C4.
 * IN: deps: HandlerDeps; payload: unknown ({ shiftId: non-empty string }, no extra keys).
 * OUT: ValidationDecision from C4 for the stored shift, latest SOP, stored waivers (absent key = none) and the injected clock.
 * FAILS-WITH: SafeRangeError('C8', 'validate-payload', 'PAYLOAD_INVALID'); ('C8', 'load-shift', 'SHIFT_NOT_FOUND');
 *             ('C8', 'load-sop', 'UPSTREAM_FAILED' | 'SOP_NOT_FOUND'); storage errors from src/handlers/internal.ts; C4 errors propagate.
 *             Every failure throws, so the transition is never allowed by default.
 */
export async function workflowValidator(deps: HandlerDeps, payload?: unknown): Promise<ValidationDecision> {
  const { shiftId } = parsePayload(WorkflowValidatorPayloadSchema, payload);
  logger.info('workflow-validator', 'workflow validation started', { shiftId });
  const shift = await loadShift(deps, shiftId);
  const latestSop = await loadSop(deps, shift.sopId);
  const waivers = await loadWaivers(deps, shiftId);
  const decision = validateShiftTransition({ shift, latestSop, waivers, nowIso: deps.clock.nowIso() });
  logger.info('workflow-validator', 'workflow validation finished', { shiftId, allowed: decision.allowed });
  return decision;
}

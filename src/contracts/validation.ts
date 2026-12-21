/**
 * PURPOSE: Contract 10 ValidationDecision: allow/block verdict for a Jira shift transition.
 * INPUT: unknown data produced by the Workflow Validator (C4).
 * OUTPUT: ValidationDecisionSchema and inferred ValidationDecision type.
 * CALLED BY: C4, C8 (jira:workflowValidator handler).
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { NonEmptyString } from './common';

export const ValidationDecisionSchema = z
  .strictObject({
    allowed: z.boolean(),
    blockingReasons: z.array(NonEmptyString),
    appliedWaiverIds: z.array(NonEmptyString),
  })
  .superRefine((decision, ctx) => {
    if (decision.allowed !== (decision.blockingReasons.length === 0)) {
      ctx.addIssue({ code: 'custom', path: ['allowed'], message: 'allowed must be false if and only if blockingReasons is non-empty' });
    }
  });
export type ValidationDecision = z.infer<typeof ValidationDecisionSchema>;

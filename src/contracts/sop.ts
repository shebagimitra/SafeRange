/**
 * PURPOSE: Contract 2 SopMetadata: latest approved SOP version and its required/changed steps.
 * INPUT: unknown data from the Confluence wrapper (C8) or seed loader (C7).
 * OUTPUT: SopMetadataSchema and inferred SopMetadata type.
 * CALLED BY: C2 SOP Verifier, C4 Workflow Validator, C7, C8, src/contracts/sandbox.ts.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { hasDuplicates, NonEmptyString } from './common';

export const SopMetadataSchema = z
  .strictObject({
    sopId: NonEmptyString,
    title: z.string(),
    latestApprovedVersion: NonEmptyString,
    requiredStepIds: z.array(NonEmptyString).min(1),
    changedStepIds: z.array(NonEmptyString),
  })
  .superRefine((sop, ctx) => {
    if (hasDuplicates(sop.requiredStepIds)) {
      ctx.addIssue({ code: 'custom', path: ['requiredStepIds'], message: 'requiredStepIds must not contain duplicates' });
    }
    const required = new Set(sop.requiredStepIds);
    sop.changedStepIds.forEach((stepId, index) => {
      if (!required.has(stepId)) {
        ctx.addIssue({ code: 'custom', path: ['changedStepIds', index], message: `changedStepIds entry "${stepId}" is not in requiredStepIds` });
      }
    });
  });
export type SopMetadata = z.infer<typeof SopMetadataSchema>;

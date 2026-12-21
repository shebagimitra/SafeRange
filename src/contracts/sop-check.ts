/**
 * PURPOSE: Contract 6 SopCheckResult: whether a shift used an outdated SOP revision.
 * INPUT: unknown data produced by the SOP Verifier (C2).
 * OUTPUT: SopCheckResultSchema and inferred SopCheckResult type.
 * CALLED BY: C2, C3 Readiness Engine, C8.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { NonEmptyString } from './common';

export const SopCheckResultSchema = z
  .strictObject({
    sopId: NonEmptyString,
    usedVersion: NonEmptyString,
    latestApprovedVersion: NonEmptyString,
    revisionGapDetected: z.boolean(),
    affectedStepIds: z.array(NonEmptyString),
  })
  .superRefine((result, ctx) => {
    const versionsDiffer = result.usedVersion !== result.latestApprovedVersion;
    if (result.revisionGapDetected !== versionsDiffer) {
      ctx.addIssue({
        code: 'custom',
        path: ['revisionGapDetected'],
        message: 'revisionGapDetected must be true if and only if usedVersion !== latestApprovedVersion',
      });
    }
  });
export type SopCheckResult = z.infer<typeof SopCheckResultSchema>;

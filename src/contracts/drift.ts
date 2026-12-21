/**
 * PURPOSE: Contract 5 DriftAssessment: progressive lateness / sensor creep verdict for one asset.
 * INPUT: unknown data produced by the Drift Detector (C1).
 * OUTPUT: DriftAssessmentSchema and inferred DriftAssessment type.
 * CALLED BY: C1, C3 Readiness Engine, C8, C9.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { FiniteNumber, NonEmptyString, NonNegativeInt } from './common';

export const DriftStatusSchema = z.enum(['NONE', 'DRIFT_WARNING', 'DRIFT_CRITICAL']);
export type DriftStatus = z.infer<typeof DriftStatusSchema>;

export const DriftAssessmentSchema = z
  .strictObject({
    assetId: NonEmptyString,
    windowDays: NonNegativeInt,
    status: DriftStatusSchema,
    latenessTrendMinutes: z.array(FiniteNumber.nonnegative()),
    sensorCreepDetected: z.boolean(),
    reasons: z.array(NonEmptyString),
  })
  .superRefine((drift, ctx) => {
    if (drift.status !== 'NONE' && drift.reasons.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['reasons'], message: 'a drift status other than NONE requires at least one reason' });
    }
    if (drift.windowDays === 0) {
      if (drift.status !== 'NONE') {
        ctx.addIssue({ code: 'custom', path: ['status'], message: 'windowDays 0 (no history) must report status NONE' });
      }
      if (drift.reasons.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['reasons'], message: 'windowDays 0 must include a reason noting insufficient history' });
      }
    }
  });
export type DriftAssessment = z.infer<typeof DriftAssessmentSchema>;

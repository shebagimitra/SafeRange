/**
 * PURPOSE: Contract 3 ShiftRecord: one batch shift, its SOP binding, and ordered step sign-offs.
 * INPUT: unknown data from Seed/Sandbox (C7) or Jira/Storage resolver (C8).
 * OUTPUT: ShiftStepSchema, ShiftRecordSchema and inferred types.
 * CALLED BY: C2, C4, C6, C7, C8, C9, src/contracts/sandbox.ts.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { FiniteNumber, hasDuplicates, IsoDateTimeUtc, NonEmptyString } from './common';

export const ShiftStageSchema = z.enum(['PRE_SHIFT', 'ACTIVE', 'SHUTDOWN', 'CLOSED']);
export type ShiftStage = z.infer<typeof ShiftStageSchema>;

export const ShiftStepSchema = z
  .strictObject({
    stepId: NonEmptyString,
    order: z.number().int().positive(),
    completedAtIso: IsoDateTimeUtc.nullable(),
    operatorId: z.string().nullable(),
    sensorValue: FiniteNumber.nullable(),
    scheduledAtIso: IsoDateTimeUtc,
  })
  .superRefine((step, ctx) => {
    if (step.completedAtIso !== null && (step.operatorId === null || step.operatorId.trim().length === 0)) {
      ctx.addIssue({ code: 'custom', path: ['operatorId'], message: 'a completed step must name a non-empty operatorId' });
    }
  });
export type ShiftStep = z.infer<typeof ShiftStepSchema>;

export const ShiftRecordSchema = z
  .strictObject({
    shiftId: NonEmptyString,
    batchName: z.string(),
    assetId: NonEmptyString,
    sopId: NonEmptyString,
    sopVersionUsed: NonEmptyString,
    stage: ShiftStageSchema,
    steps: z.array(ShiftStepSchema),
  })
  .superRefine((shift, ctx) => {
    if (hasDuplicates(shift.steps.map((step) => step.stepId))) {
      ctx.addIssue({ code: 'custom', path: ['steps'], message: 'steps must have unique stepId values' });
    }
    shift.steps.forEach((step, index) => {
      const previous = shift.steps[index - 1];
      if (previous === undefined) {
        if (step.order !== 1) {
          ctx.addIssue({ code: 'custom', path: ['steps', index, 'order'], message: 'first step order must be 1' });
        }
      } else if (step.order <= previous.order) {
        ctx.addIssue({ code: 'custom', path: ['steps', index, 'order'], message: 'step order must be strictly increasing' });
      }
    });
  });
export type ShiftRecord = z.infer<typeof ShiftRecordSchema>;

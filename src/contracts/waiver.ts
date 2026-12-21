/**
 * PURPOSE: Contract 9 WaiverRecord: time-limited, second-person-approved exemption for one shift step.
 * INPUT: unknown data produced by the Waiver Manager (C5) or read from Forge Storage (C8).
 * OUTPUT: WaiverRecordSchema and inferred WaiverRecord type.
 * CALLED BY: C4 Workflow Validator, C5, C6, C8, C9.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { IsoDateTimeUtc, NonEmptyString } from './common';

export const WaiverStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED']);
export type WaiverStatus = z.infer<typeof WaiverStatusSchema>;

export const WaiverRecordSchema = z
  .strictObject({
    waiverId: NonEmptyString,
    shiftId: NonEmptyString,
    stepId: NonEmptyString,
    requestedBy: NonEmptyString,
    approvedBy: NonEmptyString.nullable(),
    reason: z.string().min(10),
    createdAtIso: IsoDateTimeUtc,
    expiresAtIso: IsoDateTimeUtc.nullable(),
    status: WaiverStatusSchema,
  })
  .superRefine((waiver, ctx) => {
    if (waiver.approvedBy !== null && waiver.approvedBy === waiver.requestedBy) {
      ctx.addIssue({ code: 'custom', path: ['approvedBy'], message: 'approvedBy must never equal requestedBy (no self-approval)' });
    }
    if (waiver.status === 'APPROVED') {
      if (waiver.approvedBy === null) {
        ctx.addIssue({ code: 'custom', path: ['approvedBy'], message: 'an APPROVED waiver must name approvedBy' });
      }
      if (waiver.expiresAtIso === null) {
        ctx.addIssue({ code: 'custom', path: ['expiresAtIso'], message: 'an APPROVED waiver must have expiresAtIso' });
      } else if (Date.parse(waiver.expiresAtIso) <= Date.parse(waiver.createdAtIso)) {
        ctx.addIssue({ code: 'custom', path: ['expiresAtIso'], message: 'expiresAtIso must be later than createdAtIso' });
      }
    }
  });
export type WaiverRecord = z.infer<typeof WaiverRecordSchema>;

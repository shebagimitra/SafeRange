/**
 * PURPOSE: Contract 4 HeartbeatRecord: one daily audit result per shift, persisted in Forge Storage.
 * INPUT: unknown data from Heartbeat Auditor (C6), seed loader (C7), or Forge Storage reads (C8).
 * OUTPUT: HeartbeatRecordSchema and inferred HeartbeatRecord type.
 * CALLED BY: C1 Drift Detector, C6, C7, C8, C9, src/contracts/sandbox.ts.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { FiniteNumber, IsoDate, NonEmptyString, NonNegativeInt } from './common';

export const AuditStatusSchema = z.enum(['OK', 'EXCEPTION']);
export type AuditStatus = z.infer<typeof AuditStatusSchema>;

export const HeartbeatRecordSchema = z
  .strictObject({
    dateIso: IsoDate,
    shiftId: NonEmptyString,
    assetId: NonEmptyString,
    lateMinutes: FiniteNumber.nonnegative(),
    missingStepIds: z.array(NonEmptyString),
    maxSensorReading: FiniteNumber.nullable(),
    sensorUpperLimit: FiniteNumber.nullable(),
    activeWaiverCount: NonNegativeInt,
    auditStatus: AuditStatusSchema,
  })
  .superRefine((record, ctx) => {
    if (record.missingStepIds.length > 0 && record.auditStatus !== 'EXCEPTION') {
      ctx.addIssue({ code: 'custom', path: ['auditStatus'], message: 'auditStatus must be EXCEPTION when missingStepIds is non-empty' });
    }
  });
export type HeartbeatRecord = z.infer<typeof HeartbeatRecordSchema>;

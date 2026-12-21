/**
 * PURPOSE: Contract 1 AssetStatus: operational and calibration state of one plant asset.
 * INPUT: unknown data from JSM Assets / Storage fallback (C8) or seed loader (C7).
 * OUTPUT: AssetStatusSchema and inferred AssetStatus type.
 * CALLED BY: C3 Readiness Engine, C7, C8, C9, src/contracts/sandbox.ts.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { IsoDateTimeUtc, NonEmptyString } from './common';

export const OperationalStateSchema = z.enum(['OPERATIONAL', 'DEGRADED', 'MAINTENANCE_OPEN', 'OUT_OF_SERVICE']);
export type OperationalState = z.infer<typeof OperationalStateSchema>;

/** Invariant: OUT_OF_SERVICE must always force HOLD in C3 (enforced by C3, not here). */
export const AssetStatusSchema = z.strictObject({
  assetId: NonEmptyString,
  name: NonEmptyString,
  operationalState: OperationalStateSchema,
  calibrationDueIso: IsoDateTimeUtc,
  openMaintenanceIssueKeys: z.array(NonEmptyString),
});
export type AssetStatus = z.infer<typeof AssetStatusSchema>;

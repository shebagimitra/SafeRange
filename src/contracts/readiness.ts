/**
 * PURPOSE: Contract 8 ReadinessReport: deterministic PASS / REVIEW_REQUIRED / HOLD advice; a human always decides.
 * INPUT: unknown data produced by the Readiness Engine (C3).
 * OUTPUT: ReadinessCheckSchema, ReadinessReportSchema and inferred types.
 * CALLED BY: C3, C8 (dashboard resolver, Rovo runReadinessCheck), C9.
 * CALLS: zod, src/contracts/common.ts, src/contracts/twg.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { hasDuplicates, IsoDateTimeUtc, NonEmptyString } from './common';
import { TwgLinkSchema } from './twg';

export const ReadinessStatusSchema = z.enum(['PASS', 'REVIEW_REQUIRED', 'HOLD']);
export type ReadinessStatus = z.infer<typeof ReadinessStatusSchema>;

export const CheckCodeSchema = z.enum(['ASSET', 'SOP', 'DRIFT', 'TWG']);
export const CheckStatusSchema = z.enum(['PASS', 'WARN', 'FAIL']);

export const ReadinessCheckSchema = z.strictObject({
  code: CheckCodeSchema,
  status: CheckStatusSchema,
  summary: NonEmptyString,
});
export type ReadinessCheck = z.infer<typeof ReadinessCheckSchema>;

export const ReadinessReportSchema = z
  .strictObject({
    shiftId: NonEmptyString,
    assetId: NonEmptyString,
    evaluatedAtIso: IsoDateTimeUtc,
    status: ReadinessStatusSchema,
    checks: z.array(ReadinessCheckSchema).min(1),
    twgLinks: z.array(TwgLinkSchema),
    humanActionRequired: z.literal(true),
  })
  .superRefine((report, ctx) => {
    if (hasDuplicates(report.checks.map((check) => check.code))) {
      ctx.addIssue({ code: 'custom', path: ['checks'], message: 'each check code may appear at most once' });
    }
    const statuses = new Set(report.checks.map((check) => check.status));
    const expected: ReadinessStatus = statuses.has('FAIL') ? 'HOLD' : statuses.has('WARN') ? 'REVIEW_REQUIRED' : 'PASS';
    if (report.status !== expected) {
      ctx.addIssue({ code: 'custom', path: ['status'], message: `status must be ${expected} given the check results (any FAIL => HOLD, else any WARN => REVIEW_REQUIRED, else PASS)` });
    }
  });
export type ReadinessReport = z.infer<typeof ReadinessReportSchema>;

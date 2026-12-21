/**
 * PURPOSE: Contract 7 TwgLink: a Teamwork Graph relation from an asset to a Jira issue, JSM incident, or SOP page.
 * INPUT: unknown data from the Teamwork Graph wrapper (C8) or seed loader (C7).
 * OUTPUT: TwgLinkSchema and inferred TwgLink type.
 * CALLED BY: C3 Readiness Engine, C7, C8, C9, src/contracts/readiness.ts, src/contracts/sandbox.ts.
 * CALLS: zod, src/contracts/common.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { NonEmptyString } from './common';

export const TwgTargetTypeSchema = z.enum(['JIRA_ISSUE', 'JSM_INCIDENT', 'CONFLUENCE_SOP']);
export type TwgTargetType = z.infer<typeof TwgTargetTypeSchema>;

/** https:// only; the FIXTURE: prefix is allowed so fixture links are never mistaken for real ones. */
const TWG_URL_PATTERN = /^(FIXTURE:)?https:\/\/\S+$/;

export const TwgLinkSchema = z.strictObject({
  sourceAssetId: NonEmptyString,
  targetType: TwgTargetTypeSchema,
  targetId: NonEmptyString,
  title: z.string(),
  url: z.string().regex(TWG_URL_PATTERN, { message: 'url must start with https:// (or FIXTURE:https:// in fixtures)' }),
});
export type TwgLink = z.infer<typeof TwgLinkSchema>;

/**
 * PURPOSE: Live Jira identity lookup for the current Forge user (accountId, displayName, group names, safety-officers membership).
 * INPUT: the invoking user's Jira session via asUser().requestJira (GET /rest/api/3/myself?expand=groups).
 * OUTPUT: CurrentJiraActor { accountId, displayName, groups, isSafetyOfficer }.
 * CALLED BY: src/index.ts (getCurrentActor, requestWaiver, approveWaiver resolvers) and tests/handlers/forge-clients.test.ts.
 * CALLS: @forge/api, zod, src/shared/errors.ts. No business logic and no fallback identity.
 * IF IT BREAKS CHECK: tests/handlers/forge-clients.test.ts and the read:jira-user scope in manifest.yml.
 */
import { asUser, route } from '@forge/api';
import { z } from 'zod';
import { SafeRangeError } from '../shared/errors';

/** Jira group whose members may approve waivers. */
export const SAFETY_OFFICERS_GROUP = 'safety-officers';

export interface CurrentJiraActor {
  readonly accountId: string;
  readonly displayName: string;
  readonly groups: string[];
  readonly isSafetyOfficer: boolean;
}

const MyselfSchema = z.object({
  accountId: z.string().min(1),
  displayName: z.string().min(1),
  groups: z.object({ items: z.array(z.object({ name: z.string().min(1) })) }),
});

function identityFailed(message: string, cause?: unknown): SafeRangeError {
  return new SafeRangeError('C8', 'jira-identity', 'JIRA_IDENTITY_FAILED', message, cause === undefined ? {} : { cause });
}

/**
 * Fetch the Jira identity of the user who invoked the resolver.
 * IN: none (uses the invoking user's context).
 * OUT: { accountId, displayName, groups, isSafetyOfficer } where isSafetyOfficer is groups.includes('safety-officers').
 * FAILS-WITH: SafeRangeError('C8', 'jira-identity', 'JIRA_IDENTITY_FAILED') on a transport error, non-2xx status, or malformed JSON/shape.
 */
export async function fetchCurrentJiraActor(): Promise<CurrentJiraActor> {
  let status: number;
  let ok: boolean;
  let body: unknown;
  try {
    const response = await asUser().requestJira(route`/rest/api/3/myself?expand=groups`);
    ({ status, ok } = response);
    body = ok ? await response.json() : undefined;
  } catch (error) {
    throw identityFailed(`Jira /myself request failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  if (!ok) {
    throw identityFailed(`Jira /myself returned HTTP ${status}`);
  }
  const parsed = MyselfSchema.safeParse(body);
  if (!parsed.success) {
    throw identityFailed(`Jira /myself response is malformed: ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  const groups = parsed.data.groups.items.map((group) => group.name);
  return {
    accountId: parsed.data.accountId,
    displayName: parsed.data.displayName,
    groups,
    isSafetyOfficer: groups.includes(SAFETY_OFFICERS_GROUP),
  };
}

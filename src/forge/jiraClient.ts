/**
 * PURPOSE: Live Jira lookups: the current Forge user's identity (accountId, displayName, groups, safety-officers membership) and open maintenance issues for an asset.
 * INPUT: the invoking user's Jira session via asUser().requestJira (GET /rest/api/3/myself?expand=groups); asApp().requestJira (GET /rest/api/3/search/jql) for maintenance issues.
 * OUTPUT: CurrentJiraActor { accountId, displayName, groups, isSafetyOfficer }; MaintenanceIssue[] { key, summary, url }.
 * CALLED BY: src/index.ts (getCurrentActor, requestWaiver, approveWaiver resolvers), src/forge/runtime.ts (asset/TWG lookups) and tests/handlers/forge-clients.test.ts.
 * CALLS: @forge/api, zod, src/shared/{errors,logger}.ts. No business logic and no fallback identity.
 * IF IT BREAKS CHECK: tests/handlers/forge-clients.test.ts and the read:jira-user scope in manifest.yml.
 */
import { asApp, asUser, route } from '@forge/api';
import { z } from 'zod';
import { SafeRangeError } from '../shared/errors';
import { createLogger } from '../shared/logger';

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

const logger = createLogger('C8');
const SAFE_ASSET_ID = /^[A-Za-z0-9_-]+$/;
const SearchSchema = z.object({
  issues: z.array(z.object({ key: z.string().min(1), self: z.url({ protocol: /^https$/ }), fields: z.object({ summary: z.string() }) })),
});
const ServerInfoSchema = z.object({ baseUrl: z.url({ protocol: /^https$/ }) });
const API_GATEWAY_ORIGIN = 'https://api.atlassian.com';
let cachedSiteBaseUrl: string | undefined;
/**
 * The Jira site's public base URL (e.g. https://one-atlas-v0e2n.atlassian.net) from GET /rest/api/3/serverInfo, cached per runtime instance.
 * Inside Forge, an issue's `self` points at https://api.atlassian.com, whose /browse/<key> links 404.
 * IN: none.
 * OUT: the base URL without a trailing slash; https://api.atlassian.com (after a WARN log, not cached) when /serverInfo fails or is malformed.
 * FAILS-WITH: never throws.
 */
export async function fetchJiraSiteBaseUrl(): Promise<string> {
  if (cachedSiteBaseUrl !== undefined) return cachedSiteBaseUrl;
  // allSettled keeps the documented "never throws" contract without a swallowing catch: the failure is logged and the fallback used.
  const [settled] = await Promise.allSettled([requestSiteBaseUrl()]);
  if (settled.status === 'fulfilled') {
    cachedSiteBaseUrl = settled.value;
    return settled.value;
  }
  const reason: unknown = settled.reason;
  logger.warn('jira-maintenance', 'Jira /serverInfo unavailable; issue links fall back to api.atlassian.com', { error: reason instanceof Error ? reason.message : String(reason) });
  return API_GATEWAY_ORIGIN;
}
async function requestSiteBaseUrl(): Promise<string> {
  let ok: boolean;
  let status: number;
  let body: unknown;
  try {
    const response = await asApp().requestJira(route`/rest/api/3/serverInfo`, { headers: { Accept: 'application/json' } });
    ({ ok, status } = response);
    body = ok ? await response.json() : undefined;
  } catch (error) {
    throw new SafeRangeError('C8', 'jira-maintenance', 'JIRA_SERVERINFO_FAILED', `Jira /serverInfo request failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!ok) {
    throw new SafeRangeError('C8', 'jira-maintenance', 'JIRA_SERVERINFO_FAILED', `Jira /serverInfo returned HTTP ${status}`, {});
  }
  const parsed = ServerInfoSchema.safeParse(body);
  if (!parsed.success) {
    throw new SafeRangeError('C8', 'jira-maintenance', 'JIRA_SERVERINFO_FAILED', 'Jira /serverInfo response is malformed', { cause: parsed.error });
  }
  return parsed.data.baseUrl.replace(/\/+$/, '');
}
/**
 * Test helper: forget the cached site base URL.
 * IN: none.
 * OUT: void.
 * FAILS-WITH: never throws.
 */
export function resetJiraSiteBaseUrlCache(): void {
  cachedSiteBaseUrl = undefined;
}
export interface MaintenanceIssue {
  readonly key: string;
  readonly summary: string;
  readonly url: string;
}
/**
 * Find open (statusCategory != Done) Jira issues that mention an asset, with their https browse URLs.
 * The asset id is validated (letters, digits, hyphen, underscore only) before it goes into the JQL string.
 * IN: assetId: string.
 * OUT: up to 10 { key, summary, url }; [] (with a WARN log) when Jira returns no match, a non-2xx status (e.g. 403/404) or a malformed body, so callers fall back to Forge Storage.
 * FAILS-WITH: SafeRangeError('C8', 'jira-maintenance', 'JIRA_INVALID_ASSET_ID') when assetId contains any other character; SafeRangeError('C8', 'jira-maintenance', 'JIRA_SEARCH_FAILED') on a transport error.
 */
export async function fetchOpenMaintenanceIssues(assetId: string): Promise<MaintenanceIssue[]> {
  if (!SAFE_ASSET_ID.test(assetId)) {
    throw new SafeRangeError('C8', 'jira-maintenance', 'JIRA_INVALID_ASSET_ID', 'assetId may contain only letters, digits, hyphen and underscore', {});
  }
  const jql = `statusCategory != Done AND text ~ "${assetId}"`;
  let status: number;
  let ok: boolean;
  let body: unknown;
  try {
    const response = await asApp().requestJira(route`/rest/api/3/search/jql?jql=${jql}&fields=summary,status&maxResults=10`, {
      headers: { Accept: 'application/json' },
    });
    ({ status, ok } = response);
    body = ok ? await response.json() : undefined;
  } catch (error) {
    throw new SafeRangeError('C8', 'jira-maintenance', 'JIRA_SEARCH_FAILED', `Jira issue search failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!ok) {
    logger.warn('jira-maintenance', 'Jira issue search returned a non-2xx status; using Forge Storage fallback', { assetId, status });
    return [];
  }
  const parsed = SearchSchema.safeParse(body);
  if (!parsed.success) {
    logger.warn('jira-maintenance', 'Jira issue search response is malformed; using Forge Storage fallback', { assetId });
    return [];
  }
  if (parsed.data.issues.length === 0) {
    logger.warn('jira-maintenance', 'no open Jira issues mention this asset; using Forge Storage fallback', { assetId });
  }
  const siteBaseUrl = await fetchJiraSiteBaseUrl();
  return parsed.data.issues.map((issue) => ({ key: issue.key, summary: issue.fields.summary, url: `${siteBaseUrl}/browse/${issue.key}` }));
}
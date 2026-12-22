/**
 * PURPOSE: Forge runtime adapters: HandlerDeps factory (KVS storage, bundled seeds, clock, ids, stub Atlassian clients) and payload/result mappers. No business logic or safety math.
 * INPUT: the @forge/kvs client, statically imported seed/*.json, and raw Forge payloads or Jira validator events.
 * OUTPUT: HandlerDeps, normalized Rovo payloads, and the Jira workflow validator { result, errorMessage } response.
 * CALLED BY: src/index.ts and tests/handlers/forge-entry.test.ts.
 * CALLS: @forge/kvs, zod, src/forge/{confluenceClient,jiraClient}.ts, src/seed/normalize.ts, src/handlers/{resolvers,validator}.ts, src/shared/*, seed/{chemical,nuclear,explosives}.json.
 * IF IT BREAKS CHECK: tests/handlers/forge-entry.test.ts and the 'FORGE' log lines.
 */
import { kvs } from '@forge/kvs';
import chemicalSeed from '../../seed/chemical.json';
import explosivesSeed from '../../seed/explosives.json';
import nuclearSeed from '../../seed/nuclear.json';
import { getDashboardState } from '../handlers/resolvers';
import { z } from 'zod';
import { AssetStatusSchema, type AssetStatus } from '../contracts/asset';
import { SopMetadataSchema, type SopMetadata } from '../contracts/sop';
import { TwgLinkSchema, type TwgLink } from '../contracts/twg';
import { fetchConfluenceSop, publishDailyReportToConfluence, publishSopPageToConfluence } from './confluenceClient';
import { fetchOpenMaintenanceIssues } from './jiraClient';
import { workflowValidator } from '../handlers/validator';
import { createSeedLoader } from '../seed/normalize';
import { assetFallbackKey, sopFallbackKey, twgFallbackKey, type AtlassianClients, type HandlerDeps, type StorageAdapter } from '../shared/atlassian-clients';
import { createLogger } from '../shared/logger';

const logger = createLogger('FORGE');

/** Response shape Forge expects from a jira:workflowValidator function. */
export interface ValidatorResponse {
  readonly result: boolean;
  readonly errorMessage: string;
}

/**
 * Forge Storage (KVS) backed StorageAdapter. An absent key stays undefined, which is what C8 readOptional treats as absent (null would fail as STORAGE_INVALID).
 * IN: none (uses the @forge/kvs singleton).
 * OUT: StorageAdapter whose get resolves the stored value or undefined, whose set persists a value, and whose delete removes a key.
 * FAILS-WITH: never throws on creation; get/set reject with the @forge/kvs error, which C8 wraps as STORAGE_FAILED.
 */
export function createKvsStorage(): StorageAdapter {
  return {
    get: (key) => kvs.get(key),
    set: async (key, value) => {
      if (value === null || value === undefined) {
        throw new TypeError(`refusing to store  at ; use delete`);
      }
      await kvs.set(key, value);
    },
    delete: async (key) => {
      await kvs.delete(key);
    },
  };
}

/** Asset the daily report covers, read from the C6 report lines "(asset `ID`)"; one audit covers one asset. */
function assetIdFromReport(reportMarkdown: string): string {
  const ids = new Set([...reportMarkdown.matchAll(/\(asset `([^`]+)`\)/g)].map((match) => match[1] ?? ''));
  const [only] = ids;
  return ids.size === 1 && only !== undefined && only !== '' ? only : 'ALL-ASSETS';
}

const TwgLinkListSchema = z.array(TwgLinkSchema);
/** Read a Forge Storage key and validate it; absent or invalid values are "no record" (null) so C8 reads or rejects the fallback itself. */
async function readValid<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
  const parsed = schema.safeParse(await kvs.get(key));
  return parsed.success ? parsed.data : null;
}
/** SOP id of the active preset when the asset is the active shift's asset, else null. */
async function activeSopIdFor(assetId: string): Promise<string | null> {
  const preset: unknown = await kvs.get('preset:active');
  const parsed = z.object({ activeShift: z.object({ assetId: z.string(), sopId: z.string().min(1) }) }).safeParse(preset);
  return parsed.success && parsed.data.activeShift.assetId === assetId ? parsed.data.activeShift.sopId : null;
}
/**
 * Live Teamwork-Graph-style links of an asset: open Jira maintenance issues (JIRA_ISSUE) plus the live Confluence SOP page (CONFLUENCE_SOP) of the active preset's SOP.
 * A live type replaces the KVS demo links of that type; demo links of types with no live result are kept so the card stays complete.
 * IN: assetId: string.
 * OUT: validated TwgLink[] when at least one live link exists, otherwise null (C8 then reads the KVS `twg:<assetId>` demo links).
 * FAILS-WITH: SafeRangeError('C8', 'jira-maintenance', 'JIRA_INVALID_ASSET_ID' | 'JIRA_SEARCH_FAILED'); SafeRangeError('C8', 'lookup-sop', 'CONFLUENCE_PUBLISH_FAILED') on a Confluence transport error.
 */
export async function liveTwgLinks(assetId: string): Promise<TwgLink[] | null> {
  const sopId = await activeSopIdFor(assetId);
  const [issues, sopPage] = await Promise.all([fetchOpenMaintenanceIssues(assetId), sopId === null ? Promise.resolve(null) : fetchConfluenceSop(sopId)]);
  const live: TwgLink[] = issues.map((issue) => ({ sourceAssetId: assetId, targetType: 'JIRA_ISSUE', targetId: issue.key, title: issue.summary, url: issue.url }));
  if (sopPage !== null) {
    live.push({ sourceAssetId: assetId, targetType: 'CONFLUENCE_SOP', targetId: sopPage.sopId, title: sopPage.title, url: sopPage.url });
  }
  if (live.length === 0) {
    return null;
  }
  const demo = (await readValid(twgFallbackKey(assetId), TwgLinkListSchema)) ?? [];
  const liveTypes = new Set(live.map((link) => link.targetType));
  return TwgLinkListSchema.parse([...live, ...demo.filter((link) => !liveTypes.has(link.targetType))]);
}
/**
 * Live asset overlay: when open Jira maintenance issues exist AND the KVS record `asset:<assetId>` exists, return that record with
 * openMaintenanceIssueKeys replaced by the live keys and OPERATIONAL changed to MAINTENANCE_OPEN. Otherwise null (KVS fallback).
 * VERIFY #1: the JSM Assets workspace API needs separate JSM Assets scopes that the zero-egress MVP manifest does not enable, so asset state is not read from Assets.
 * IN: assetId: string.
 * OUT: AssetStatus or null.
 * FAILS-WITH: SafeRangeError('C8', 'jira-maintenance', 'JIRA_INVALID_ASSET_ID' | 'JIRA_SEARCH_FAILED').
 */
export async function liveAssetStatus(assetId: string): Promise<AssetStatus | null> {
  const issues = await fetchOpenMaintenanceIssues(assetId);
  if (issues.length === 0) {
    return null;
  }
  const base = await readValid(assetFallbackKey(assetId), AssetStatusSchema);
  if (base === null) {
    return null;
  }
  return {
    ...base,
    operationalState: base.operationalState === 'OPERATIONAL' ? 'MAINTENANCE_OPEN' : base.operationalState,
    openMaintenanceIssueKeys: issues.map((issue) => issue.key),
  };
}
/**
 * SOP metadata gate: null unless a live Confluence page exists for the SOP; then the validated KVS `sop:<sopId>` metadata (changedStepIds and
 * version strings such as "v2.1" stay intact for C2/C4; the live page link is served by liveTwgLinks).
 * IN: sopId: string.
 * OUT: SopMetadata or null.
 * FAILS-WITH: SafeRangeError('C8', 'lookup-sop', 'CONFLUENCE_PUBLISH_FAILED') on a Confluence transport error.
 */
export async function liveSopMetadata(sopId: string): Promise<SopMetadata | null> {
  if ((await fetchConfluenceSop(sopId)) === null) {
    return null;
  }
  return readValid(sopFallbackKey(sopId), SopMetadataSchema);
}
/**
 * One-click SOP sync: publish the active preset's SOP (KVS `sop:<sopId>`, else the preset snapshot) to Confluence, then point the
 * preset asset's CONFLUENCE_SOP link in KVS `twg:<assetId>` at the live page URL (appending the link when absent).
 * IN: deps: HandlerDeps; stepTitles (optional): stepId -> readable title shown next to the step IDs on the page.
 * OUT: { pageId, url, title }.
 * FAILS-WITH: SafeRangeError('C8', 'load-preset', 'PRESET_NOT_FOUND') without an active preset; SafeRangeError('C8', 'publish-sop', 'CONFLUENCE_PUBLISH_FAILED') on publish failure.
 */
export async function syncActiveSopToConfluence(deps: HandlerDeps, stepTitles?: Record<string, string>): Promise<{ pageId: string; url: string; title: string }> {
  const { preset } = await getDashboardState(deps);
  const sop = (await readValid(sopFallbackKey(preset.sop.sopId), SopMetadataSchema)) ?? preset.sop;
  const published = await publishSopPageToConfluence(sop, stepTitles);
  const assetId = preset.activeShift.assetId;
  const links = (await readValid(twgFallbackKey(assetId), TwgLinkListSchema)) ?? [];
  const isSopLink = (link: TwgLink): boolean => link.targetType === 'CONFLUENCE_SOP' && link.targetId === sop.sopId;
  const next = links.some(isSopLink)
    ? links.map((link) => (isSopLink(link) ? { ...link, url: published.url } : link))
    : [...links, { sourceAssetId: assetId, targetType: 'CONFLUENCE_SOP' as const, targetId: sop.sopId, title: published.title, url: published.url }];
  await deps.storage.set(twgFallbackKey(assetId), TwgLinkListSchema.parse(next));
  logger.info('sync-sop', 'SOP page published and TWG link updated', { sopId: sop.sopId, pageId: published.pageId });
  return published;
}
/**
 * Atlassian clients. Jira maintenance issues and the Confluence SOP page are looked up live (asApp); each lookup reports "no record" (null)
 * when nothing live exists so C8 uses the KVS fallback registry that loadDemoPreset fills. The report publisher writes the Daily Report to Confluence.
 * VERIFY #1 (Assets: separate JSM Assets scopes) and #2 (Teamwork Graph: no public API; links are built from Jira search + Confluence) remain open.
 * IN: none.
 * OUT: AtlassianClients with live Jira/Confluence overlays and a live Confluence publishDailyReport.
 * FAILS-WITH: never throws on creation; publishDailyReport rejects with SafeRangeError('C8', 'publish-report', 'CONFLUENCE_PUBLISH_FAILED').
 */
export function createAtlassianClients(): AtlassianClients {
  return {
    getAssetStatus: (assetId) => liveAssetStatus(assetId),
    getSopMetadata: (sopId) => liveSopMetadata(sopId),
    getTwgLinks: (assetId) => liveTwgLinks(assetId),
    publishDailyReport: ({ auditDateIso, reportMarkdown }) =>
      publishDailyReportToConfluence({ assetId: assetIdFromReport(reportMarkdown), dateIso: auditDateIso, markdown: reportMarkdown }),
  };
}
/**
 * Build the HandlerDeps used by every Forge function.
 * IN: none.
 * OUT: HandlerDeps with KVS storage, bundled seed loader, ISO clock, counter-based ids, and stub Atlassian clients.
 * FAILS-WITH: never throws.
 */
export function createHandlerDeps(): HandlerDeps {
  let counter = 0;
  return {
    storage: createKvsStorage(),
    clients: createAtlassianClients(),
    clock: { nowIso: () => new Date().toISOString() },
    ids: {
      nextId: (prefix) => {
        counter += 1;
        return `${prefix}-${counter}`;
      },
    },
    seeds: createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalize a Rovo action payload to { shiftId?, assetId? }. Missing ids come from the active preset's active shift.
 * Non-object payloads are passed through untouched so the C8 handler rejects them with PAYLOAD_INVALID.
 * IN: deps: HandlerDeps; payload: unknown; keys: which ids the action takes.
 * OUT: payload restricted to the requested keys, with absent ones defaulted from the active preset.
 * FAILS-WITH: SafeRangeError('C8', 'load-preset', 'PRESET_NOT_FOUND') when a default is needed and no preset is active.
 */
export async function withActiveDefaults(
  deps: HandlerDeps,
  payload: unknown,
  keys: readonly ('shiftId' | 'assetId')[],
): Promise<unknown> {
  if (!isRecord(payload)) {
    return payload;
  }
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (payload[key] !== undefined) {
      picked[key] = payload[key];
    }
  }
  if (keys.every((key) => picked[key] !== undefined)) {
    return picked;
  }
  const { preset } = await getDashboardState(deps);
  for (const key of keys) {
    picked[key] ??= preset.activeShift[key];
  }
  return picked;
}

/**
 * Pull the shift id out of a Jira workflow validator event: `event.shiftId`, else `event.issue.key` (live event shape is unverified).
 * IN: event: unknown.
 * OUT: { shiftId } when found, otherwise {} (the C8 validator then fails closed with PAYLOAD_INVALID).
 * FAILS-WITH: never throws.
 */
export function shiftPayloadFromEvent(event: unknown): Record<string, unknown> {
  if (!isRecord(event)) {
    return {};
  }
  if (event['shiftId'] !== undefined) {
    return { shiftId: event['shiftId'] };
  }
  const issue = event['issue'];
  return isRecord(issue) && issue['key'] !== undefined ? { shiftId: issue['key'] } : {};
}

/**
 * Run the C8 workflow validator and map its decision to the Jira response. Any failure blocks the transition.
 * IN: deps: HandlerDeps; event: unknown Jira validator event.
 * OUT: { result: decision.allowed, errorMessage: blockingReasons joined by '; ' } or { result: false, errorMessage } on any error.
 * FAILS-WITH: never throws; errors are logged and returned as a blocked response.
 */
export async function runWorkflowValidator(deps: HandlerDeps, event: unknown): Promise<ValidatorResponse> {
  const [outcome] = await Promise.allSettled([workflowValidator(deps, shiftPayloadFromEvent(event))]);
  if (outcome.status === 'fulfilled') {
    return { result: outcome.value.allowed, errorMessage: outcome.value.blockingReasons.join('; ') };
  }
  const message = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
  logger.error('workflow-validator', 'validation failed; transition blocked', { message });
  return { result: false, errorMessage: `SafeRange could not verify this transition, so it is blocked: ${message}` };
}

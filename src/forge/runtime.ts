/**
 * PURPOSE: Forge runtime adapters: HandlerDeps factory (KVS storage, bundled seeds, clock, ids, stub Atlassian clients) and payload/result mappers. No business logic or safety math.
 * INPUT: the @forge/kvs client, statically imported seed/*.json, and raw Forge payloads or Jira validator events.
 * OUTPUT: HandlerDeps, normalized Rovo payloads, and the Jira workflow validator { result, errorMessage } response.
 * CALLED BY: src/index.ts and tests/handlers/forge-entry.test.ts.
 * CALLS: @forge/kvs, src/forge/confluenceClient.ts, src/seed/normalize.ts, src/handlers/{resolvers,validator}.ts, src/shared/*, seed/{chemical,nuclear,explosives}.json.
 * IF IT BREAKS CHECK: tests/handlers/forge-entry.test.ts and the 'FORGE' log lines.
 */
import { kvs } from '@forge/kvs';
import chemicalSeed from '../../seed/chemical.json';
import explosivesSeed from '../../seed/explosives.json';
import nuclearSeed from '../../seed/nuclear.json';
import { getDashboardState } from '../handlers/resolvers';
import { publishDailyReportToConfluence } from './confluenceClient';
import { workflowValidator } from '../handlers/validator';
import { createSeedLoader } from '../seed/normalize';
import type { AtlassianClients, HandlerDeps, StorageAdapter } from '../shared/atlassian-clients';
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
 * OUT: StorageAdapter whose get resolves the stored value or undefined, and whose set persists a value.
 * FAILS-WITH: never throws on creation; get/set reject with the @forge/kvs error, which C8 wraps as STORAGE_FAILED.
 */
export function createKvsStorage(): StorageAdapter {
  return {
    get: (key) => kvs.get(key),
    set: async (key, value) => {
      await kvs.set(key, value);
    },
  };
}

/** Asset the daily report covers, read from the C6 report lines "(asset `ID`)"; one audit covers one asset. */
function assetIdFromReport(reportMarkdown: string): string {
  const ids = new Set([...reportMarkdown.matchAll(/\(asset `([^`]+)`\)/g)].map((match) => match[1] ?? ''));
  const [only] = ids;
  return ids.size === 1 && only !== undefined && only !== '' ? only : 'ALL-ASSETS';
}

/**
 * Atlassian clients. Asset, SOP and TWG lookups report "no record" so C8 uses the KVS fallback registry that loadDemoPreset fills (until P6.2);
 * the report publisher writes the Daily Report to Confluence through src/forge/confluenceClient.ts.
 * VERIFY #1 (Assets) and #2 (Teamwork Graph) remain open.
 * IN: none.
 * OUT: AtlassianClients with null lookups and a live Confluence publishDailyReport.
 * FAILS-WITH: never throws on creation; publishDailyReport rejects with SafeRangeError('C8', 'publish-report', 'CONFLUENCE_PUBLISH_FAILED').
 */
export function createAtlassianClients(): AtlassianClients {
  return {
    getAssetStatus: async () => null,
    getSopMetadata: async () => null,
    getTwgLinks: async () => null,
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

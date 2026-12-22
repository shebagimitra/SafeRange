/**
 * PURPOSE: Publish the C6 Daily Safety Report and the SOP metadata page to Confluence as versioned, auditable pages (create or update), and look up a live SOP page.
 * INPUT: a DailySafetyReport (assetId, dateIso, Markdown from C6) or SopMetadata, and the app's Confluence access via asApp().requestConfluence.
 * OUTPUT: Confluence Storage Format XHTML, { pageId, url } of the published page, and { sopId, title, versionNumber, url } of a found SOP page.
 * CALLED BY: src/forge/runtime.ts (publishDailyReport client, SOP/TWG lookups, SOP sync) and tests/handlers/forge-clients.test.ts.
 * CALLS: @forge/api, zod, src/shared/errors.ts. No safety math; the report text is rendered from Forge Storage data upstream.
 * IF IT BREAKS CHECK: tests/handlers/forge-clients.test.ts and the Confluence scopes in manifest.yml.
 */
import { asApp, route } from '@forge/api';
import { z } from 'zod';
import type { SopMetadata } from '../contracts/sop';
import { SafeRangeError } from '../shared/errors';
import { createLogger } from '../shared/logger';

/** Daily Safety Report from C6 plus the asset and date it covers. */
export interface DailySafetyReport {
  readonly assetId: string;
  readonly dateIso: string;
  readonly markdown: string;
}

const TARGET_SPACE_KEY = 'SAFERANGE';
const logger = createLogger('C8');

const SpacesSchema = z.object({
  results: z.array(z.object({ id: z.string().min(1), key: z.string(), type: z.string() })),
});
const PagesSchema = z.object({
  results: z.array(z.object({ id: z.string().min(1), title: z.string(), version: z.object({ number: z.number().int().positive() }) })),
});
const PublishedPageSchema = z.object({
  id: z.string().min(1),
  _links: z.object({ base: z.string(), webui: z.string() }),
});

function publishFailed(message: string, cause?: unknown, step = 'publish-report'): SafeRangeError {
  return new SafeRangeError('C8', step, 'CONFLUENCE_PUBLISH_FAILED', message, cause === undefined ? {} : { cause });
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

/** Escape first, then turn the already-escaped **bold** and `code` markers into tags (markers contain no escaped characters). */
function inline(text: string): string {
  return escapeXml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

const isTableLine = (line: string): boolean => line.trim().startsWith('|');
const isSeparatorRow = (line: string): boolean => /^\|?[\s:|-]+\|?$/.test(line.trim()) && line.includes('-');

function renderTable(lines: readonly string[]): string {
  const rows = lines.filter((line) => !isSeparatorRow(line)).map(tableCells);
  const [head, ...body] = rows;
  const headHtml = head === undefined ? '' : `<tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr>`;
  const bodyHtml = body.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('');
  return `<table><tbody>${headHtml}${bodyHtml}</tbody></table>`;
}

/**
 * Convert the C6 Daily Safety Report Markdown (headings, bullets, tables, bold, paragraphs) to Confluence Storage Format XHTML.
 * All text is XML-escaped (& < > " ').
 * IN: markdown: string.
 * OUT: well-formed XHTML string (h1-h6, ul/li, table, p, strong, code).
 * FAILS-WITH: never throws.
 */
export function markdownToConfluenceStorage(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (line.trim() === '') {
      index += 1;
    } else if (heading !== null) {
      const level = heading[1]?.length ?? 1;
      out.push(`<h${level}>${inline(heading[2] ?? '')}</h${level}>`);
      index += 1;
    } else if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? '')) {
        items.push(`<li>${inline((lines[index] ?? '').replace(/^\s*[-*+]\s+/, ''))}</li>`);
        index += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
    } else if (isTableLine(line)) {
      const block: string[] = [];
      while (index < lines.length && isTableLine(lines[index] ?? '')) {
        block.push(lines[index] ?? '');
        index += 1;
      }
      out.push(renderTable(block));
    } else {
      const paragraph: string[] = [];
      while (index < lines.length) {
        const next = lines[index] ?? '';
        if (next.trim() === '' || /^(#{1,6})\s+/.test(next) || /^\s*[-*+]\s+/.test(next) || isTableLine(next)) break;
        paragraph.push(next.trim());
        index += 1;
      }
      out.push(`<p>${inline(paragraph.join(' '))}</p>`);
    }
  }
  return out.join('\n');
}

const SHIFT_LINE = /^-\s+`([^`]+)`\s+\(asset\s+`([^`]+)`\):\s+(\w+),\s+(.+?),\s+late\s+(\d+)\s+min,\s+active waivers\s+(\d+)\s*$/;
const GOVERNANCE_NOTICE = 'This report is versioned and auditable. A human supervisor makes every final decision.';
interface ShiftRow {
  readonly shiftId: string;
  readonly assetId: string;
  readonly status: string;
  readonly missing: string;
  readonly late: string;
  readonly waivers: string;
}
function statusLozenge(title: string, colour: 'Red' | 'Green' | 'Grey'): string {
  return (
    `<ac:structured-macro ac:name="status"><ac:parameter ac:name="title">${escapeXml(title)}</ac:parameter>` +
    `<ac:parameter ac:name="colour">${colour}</ac:parameter></ac:structured-macro>`
  );
}
const rowLozenge = (status: string): string => statusLozenge(status, status === 'EXCEPTION' ? 'Red' : status === 'OK' ? 'Green' : 'Grey');
/**
 * Render the Daily Safety Report as Confluence Storage Format: status banner macro, Executive Summary table,
 * Audited Shifts table with status lozenges, and escaped fallback content for any line that is not a shift line.
 * All dynamic text is XML-escaped (& < > " ').
 * IN: report: DailySafetyReport.
 * OUT: well-formed Storage Format XHTML string.
 * FAILS-WITH: never throws.
 */
export function renderDailyReportStorage(report: DailySafetyReport): string {
  const rows: ShiftRow[] = [];
  const rest: string[] = [];
  let headline: string | null = null;
  for (const line of report.markdown.split(/\r?\n/)) {
    const bannerLine = /^#\s+(AUDIT EXCEPTION.*)$/.exec(line);
    const shift = SHIFT_LINE.exec(line);
    if (bannerLine !== null && headline === null) {
      headline = (bannerLine[1] ?? '').trim();
    } else if (shift !== null) {
      rows.push({
        shiftId: shift[1] ?? '',
        assetId: shift[2] ?? '',
        status: shift[3] ?? '',
        missing: (shift[4] ?? '').replace(/^missing steps:\s*/, ''),
        late: shift[5] ?? '',
        waivers: shift[6] ?? '',
      });
    } else {
      rest.push(line);
    }
  }
  const exceptionCount = rows.filter((row) => row.status === 'EXCEPTION').length;
  const isException = headline !== null || exceptionCount > 0;
  const title = headline ?? `Audit OK: ${rows.length} shift(s) audited, no exceptions`;
  const banner =
    `<ac:structured-macro ac:name="${isException ? 'warning' : 'info'}"><ac:parameter ac:name="title">${escapeXml(title)}</ac:parameter>` +
    `<ac:rich-text-body><p>${escapeXml(GOVERNANCE_NOTICE)}</p></ac:rich-text-body></ac:structured-macro>`;
  const summaryRows: Array<[string, string]> = [
    ['Asset ID', escapeXml(report.assetId)],
    ['Audit Date', escapeXml(report.dateIso)],
    ['Shifts Audited', String(rows.length)],
    ['Exceptions Found', String(exceptionCount)],
    ['Overall Audit Status', isException ? statusLozenge('AUDIT EXCEPTION', 'Red') : statusLozenge('OK', 'Green')],
  ];
  const summary =
    '<h2>Executive Summary</h2><table><tbody>' +
    summaryRows.map(([label, value]) => `<tr><th>${label}</th><td>${value}</td></tr>`).join('') +
    '</tbody></table>';
  const shifts =
    rows.length === 0
      ? ''
      : '<h2>Audited Shifts</h2><table><tbody><tr>' +
        ['Shift ID', 'Asset', 'Status', 'Missing Steps', 'Late (min)', 'Active Waivers'].map((h) => `<th>${escapeXml(h)}</th>`).join('') +
        '</tr>' +
        rows
          .map(
            (row) =>
              `<tr><td>${escapeXml(row.shiftId)}</td><td>${escapeXml(row.assetId)}</td><td>${rowLozenge(row.status)}</td>` +
              `<td>${escapeXml(row.missing)}</td><td>${escapeXml(row.late)}</td><td>${escapeXml(row.waivers)}</td></tr>`,
          )
          .join('') +
        '</tbody></table>';
  const notes = markdownToConfluenceStorage(rest.join('\n'));
  return [banner, summary, shifts, notes === '' ? '' : `<h2>Report Notes</h2>\n${notes}`].filter((part) => part !== '').join('\n');
}
async function requestJson<T>(
  step: string,
  schema: z.ZodType<T>,
  call: () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>,
  failStep = 'publish-report',
): Promise<T> {
  let body: unknown;
  try {
    const response = await call();
    if (!response.ok) {
      throw publishFailed(`${step} returned HTTP ${response.status}`, undefined, failStep);
    }
    body = await response.json();
  } catch (error) {
    if (error instanceof SafeRangeError) throw error;
    throw publishFailed(`${step} request failed: ${error instanceof Error ? error.message : String(error)}`, error, failStep);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw publishFailed(`${step} response is malformed: ${z.prettifyError(parsed.error)}`, parsed.error, failStep);
  }
  return parsed.data;
}

type SpaceRef = z.infer<typeof SpacesSchema>['results'][number];
const GET_JSON = { headers: { Accept: 'application/json' } };
const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8' };
/** Space choice: key SAFERANGE, else the first global space, else the first space; undefined when there are none. */
async function findTargetSpace(failStep: string): Promise<SpaceRef | undefined> {
  const spaces = await requestJson('list spaces', SpacesSchema, () => asApp().requestConfluence(route`/wiki/api/v2/spaces?status=current&limit=25`, GET_JSON), failStep);
  return spaces.results.find((s) => s.key === TARGET_SPACE_KEY) ?? spaces.results.find((s) => s.type === 'global') ?? spaces.results[0];
}
/** Create the page, or update `existing` to version + 1; returns { pageId, url } with an https link built from _links.base + _links.webui. */
async function upsertPage(
  spaceId: string,
  title: string,
  xhtml: string,
  existing: { id: string; version: { number: number } } | undefined,
  failStep: string,
): Promise<{ pageId: string; url: string }> {
  const published =
    existing === undefined
      ? await requestJson(
          'create page',
          PublishedPageSchema,
          () =>
            asApp().requestConfluence(route`/wiki/api/v2/pages`, {
              method: 'POST',
              headers: JSON_HEADERS,
              body: JSON.stringify({ spaceId, status: 'current', title, body: { representation: 'storage', value: xhtml } }),
            }),
          failStep,
        )
      : await requestJson(
          'update page',
          PublishedPageSchema,
          () =>
            asApp().requestConfluence(route`/wiki/api/v2/pages/${existing.id}`, {
              method: 'PUT',
              headers: JSON_HEADERS,
              body: JSON.stringify({
                id: existing.id,
                status: 'current',
                title,
                version: { number: existing.version.number + 1 },
                body: { representation: 'storage', value: xhtml },
              }),
            }),
          failStep,
        );
  const url = `${published._links.base}${published._links.webui}`;
  if (!url.startsWith('https://') || published._links.webui === '') {
    throw publishFailed(`Confluence response has no https page link (got "${url}")`, undefined, failStep);
  }
  return { pageId: published.id, url };
}
/**
 * Publish (create, or update the same-day page of) the Daily Safety Report to Confluence using the app identity.
 * Space choice: key SAFERANGE, else the first global space, else the first space.
 * IN: report: DailySafetyReport.
 * OUT: { pageId, url } where url is the https page link built from _links.base + _links.webui.
 * FAILS-WITH: SafeRangeError('C8', 'publish-report', 'CONFLUENCE_PUBLISH_FAILED') on no spaces, non-2xx, malformed response, or a missing/non-https link.
 */
export async function publishDailyReportToConfluence(report: DailySafetyReport): Promise<{ pageId: string; url: string }> {
  const space = await findTargetSpace('publish-report');
  if (space === undefined) {
    throw publishFailed('no Confluence space is available to publish the Daily Report');
  }
  const title = `SafeRange Daily Report - ${report.assetId} (${report.dateIso})`;
  const xhtml = renderDailyReportStorage(report);
  const found = await requestJson('find existing page', PagesSchema, () =>
    asApp().requestConfluence(route`/wiki/api/v2/spaces/${space.id}/pages?title=${title}&limit=5`, GET_JSON),
  );
  const existing = found.results.find((page) => page.title === title);
  return upsertPage(space.id, title, xhtml, existing, 'publish-report');
}
const SopPagesSchema = z.object({
  results: z.array(z.object({ id: z.string().min(1), title: z.string(), version: z.object({ number: z.number().int().positive() }), _links: z.object({ webui: z.string() }) })),
  _links: z.object({ base: z.string() }),
});
/** A SOP page title is "<sopId>" or "<sopId> - ...". */
const isSopTitle = (title: string, sopId: string): boolean => title === sopId || title.startsWith(`${sopId} -`);
/** GET a Confluence JSON resource for a lookup: a transport error is wrapped and rethrown; non-2xx or a malformed body logs a WARN and yields null. */
async function lookupJson<T>(step: string, schema: z.ZodType<T>, sopId: string, call: () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>): Promise<T | null> {
  let status: number;
  let ok: boolean;
  let body: unknown;
  try {
    const response = await call();
    ({ status, ok } = response);
    body = ok ? await response.json() : undefined;
  } catch (error) {
    throw publishFailed(`${step} request failed: ${error instanceof Error ? error.message : String(error)}`, error, 'lookup-sop');
  }
  if (!ok) {
    logger.warn('lookup-sop', `${step} returned a non-2xx status; using Forge Storage fallback`, { sopId, status });
    return null;
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    logger.warn('lookup-sop', `${step} response is malformed; using Forge Storage fallback`, { sopId });
    return null;
  }
  return parsed.data;
}
/**
 * Look up the live Confluence page of a SOP (first current page of the target space whose title is the sopId or starts with "<sopId> -").
 * Space choice: key SAFERANGE, else the first global space, else the first space.
 * IN: sopId: string.
 * OUT: { sopId, title, versionNumber, url } with an https url from _links.base + _links.webui, or null (with a WARN log) when there is no such page, no space, a non-2xx status, or a malformed body, so callers use the Forge Storage fallback.
 * FAILS-WITH: SafeRangeError('C8', 'lookup-sop', 'CONFLUENCE_PUBLISH_FAILED') on a transport error.
 */
export async function fetchConfluenceSop(sopId: string): Promise<{ sopId: string; title: string; versionNumber: number; url: string } | null> {
  const spaces = await lookupJson('list spaces', SpacesSchema, sopId, () => asApp().requestConfluence(route`/wiki/api/v2/spaces?status=current&limit=25`, GET_JSON));
  const space = spaces?.results.find((s) => s.key === TARGET_SPACE_KEY) ?? spaces?.results.find((s) => s.type === 'global') ?? spaces?.results[0];
  if (space === undefined) {
    logger.warn('lookup-sop', 'no Confluence space is available; using Forge Storage fallback', { sopId });
    return null;
  }
  const pages = await lookupJson('list SOP pages', SopPagesSchema, sopId, () => asApp().requestConfluence(route`/wiki/api/v2/spaces/${space.id}/pages?status=current&limit=50`, GET_JSON));
  const page = pages?.results.find((candidate) => isSopTitle(candidate.title, sopId));
  if (pages === null || page === undefined) {
    logger.warn('lookup-sop', 'no Confluence page found for this SOP; using Forge Storage fallback', { sopId });
    return null;
  }
  const url = `${pages._links.base}${page._links.webui}`;
  if (!url.startsWith('https://') || page._links.webui === '') {
    logger.warn('lookup-sop', 'SOP page has no https link; using Forge Storage fallback', { sopId });
    return null;
  }
  return { sopId, title: page.title, versionNumber: page.version.number, url };
}const SOP_GOVERNANCE_NOTICE =
  'This page is a versioned and auditable copy of the SOP metadata held in SafeRange. A human supervisor makes every final decision.';
/** Pure ASCII, single-line page title: accents are folded, other non-ASCII characters become "?". */
function asciiTitle(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, (char) => (/\s/.test(char) ? ' ' : '?'))
    .replace(/\s+/g, ' ')
    .trim();
}
/** One bullet: bold step ID plus an XML-escaped title after an ASCII hyphen when a non-empty title is known; the bare ID otherwise. */
function stepItem(id: string, stepTitles?: Record<string, string>): string {
  const title = stepTitles !== undefined && Object.hasOwn(stepTitles, id) ? stepTitles[id] : undefined;
  return typeof title === 'string' && title !== '' ? `<li><strong>${escapeXml(id)}</strong> - ${escapeXml(title)}</li>` : `<li>${escapeXml(id)}</li>`;
}
function stepList(stepIds: readonly string[], stepTitles?: Record<string, string>): string {
  return stepIds.length === 0 ? '<p>None</p>' : `<ul>${stepIds.map((id) => stepItem(id, stepTitles)).join('')}</ul>`;
}
/**
 * Render SOP metadata as Confluence Storage Format: governance notice, summary table (SOP ID, Latest Approved Version), Required Steps and Changed Steps lists.
 * All dynamic text is XML-escaped (& < > " ').
 * IN: sop: SopMetadata; stepTitles (optional): stepId -> readable title, rendered as "<id> - <title>" when non-empty.
 * OUT: well-formed Storage Format XHTML string.
 * FAILS-WITH: never throws.
 */
export function renderSopStorage(sop: SopMetadata, stepTitles?: Record<string, string>): string {
  return [
    `<ac:structured-macro ac:name="info"><ac:parameter ac:name="title">SOP governance</ac:parameter><ac:rich-text-body><p>${escapeXml(SOP_GOVERNANCE_NOTICE)}</p></ac:rich-text-body></ac:structured-macro>`,
    `<h2>SOP Summary</h2><table><tbody><tr><th>SOP ID</th><td>${escapeXml(sop.sopId)}</td></tr><tr><th>Title</th><td>${escapeXml(sop.title)}</td></tr><tr><th>Latest Approved Version</th><td>${escapeXml(sop.latestApprovedVersion)}</td></tr></tbody></table>`,
    `<h2>Required Steps</h2>${stepList(sop.requiredStepIds, stepTitles)}`,
    `<h2>Changed Steps</h2>${stepList(sop.changedStepIds, stepTitles)}`,
  ].join('\n');
}
/**
 * Create or update the Confluence page of a SOP (one page per SOP: an existing page whose title is the sopId or starts with "<sopId> -" is updated, including its title).
 * Title: "<sopId> - <title> (<latestApprovedVersion>)" in pure ASCII. Space choice as for the Daily Report.
 * IN: sop: SopMetadata; stepTitles (optional): stepId -> readable title for the step lists.
 * OUT: { pageId, url, title }.
 * FAILS-WITH: SafeRangeError('C8', 'publish-sop', 'CONFLUENCE_PUBLISH_FAILED') on no spaces, non-2xx, malformed response, or a missing/non-https link.
 */
export async function publishSopPageToConfluence(sop: SopMetadata, stepTitles?: Record<string, string>): Promise<{ pageId: string; url: string; title: string }> {
  const space = await findTargetSpace('publish-sop');
  if (space === undefined) {
    throw publishFailed('no Confluence space is available to publish the SOP page', undefined, 'publish-sop');
  }
  const title = asciiTitle(`${sop.sopId} - ${sop.title} (${sop.latestApprovedVersion})`);
  const pages = await requestJson('find existing SOP page', PagesSchema, () => asApp().requestConfluence(route`/wiki/api/v2/spaces/${space.id}/pages?status=current&limit=50`, GET_JSON), 'publish-sop');
  const existing = pages.results.find((page) => isSopTitle(page.title, sop.sopId));
  const { pageId, url } = await upsertPage(space.id, title, renderSopStorage(sop, stepTitles), existing, 'publish-sop');
  return { pageId, url, title };
}

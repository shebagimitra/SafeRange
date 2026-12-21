/**
 * PURPOSE: Publish the C6 Daily Safety Report to Confluence as a versioned, auditable page (create or update the same-day page).
 * INPUT: a DailySafetyReport (assetId, dateIso, Markdown from C6) and the app's Confluence access via asApp().requestConfluence.
 * OUTPUT: Confluence Storage Format XHTML, and { pageId, url } of the published page.
 * CALLED BY: src/forge/runtime.ts (publishDailyReport client) and tests/handlers/forge-clients.test.ts.
 * CALLS: @forge/api, zod, src/shared/errors.ts. No safety math; the report text is rendered from Forge Storage data upstream.
 * IF IT BREAKS CHECK: tests/handlers/forge-clients.test.ts and the Confluence scopes in manifest.yml.
 */
import { asApp, route } from '@forge/api';
import { z } from 'zod';
import { SafeRangeError } from '../shared/errors';

/** Daily Safety Report from C6 plus the asset and date it covers. */
export interface DailySafetyReport {
  readonly assetId: string;
  readonly dateIso: string;
  readonly markdown: string;
}

const TARGET_SPACE_KEY = 'SAFERANGE';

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

function publishFailed(message: string, cause?: unknown): SafeRangeError {
  return new SafeRangeError('C8', 'publish-report', 'CONFLUENCE_PUBLISH_FAILED', message, cause === undefined ? {} : { cause });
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

async function requestJson<T>(step: string, schema: z.ZodType<T>, call: () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>): Promise<T> {
  let body: unknown;
  try {
    const response = await call();
    if (!response.ok) {
      throw publishFailed(`${step} returned HTTP ${response.status}`);
    }
    body = await response.json();
  } catch (error) {
    if (error instanceof SafeRangeError) throw error;
    throw publishFailed(`${step} request failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw publishFailed(`${step} response is malformed: ${z.prettifyError(parsed.error)}`, parsed.error);
  }
  return parsed.data;
}

/**
 * Publish (create, or update the same-day page of) the Daily Safety Report to Confluence using the app identity.
 * Space choice: key SAFERANGE, else the first global space, else the first space.
 * IN: report: DailySafetyReport.
 * OUT: { pageId, url } where url is the https page link built from _links.base + _links.webui.
 * FAILS-WITH: SafeRangeError('C8', 'publish-report', 'CONFLUENCE_PUBLISH_FAILED') on no spaces, non-2xx, malformed response, or a missing/non-https link.
 */
export async function publishDailyReportToConfluence(report: DailySafetyReport): Promise<{ pageId: string; url: string }> {
  const spaces = await requestJson('list spaces', SpacesSchema, () =>
    asApp().requestConfluence(route`/wiki/api/v2/spaces?status=current&limit=25`, { headers: { Accept: 'application/json' } }),
  );
  const space = spaces.results.find((s) => s.key === TARGET_SPACE_KEY) ?? spaces.results.find((s) => s.type === 'global') ?? spaces.results[0];
  if (space === undefined) {
    throw publishFailed('no Confluence space is available to publish the Daily Report');
  }
  const title = `SafeRange Daily Report â€” ${report.assetId} (${report.dateIso})`;
  const xhtml = markdownToConfluenceStorage(report.markdown);
  const found = await requestJson('find existing page', PagesSchema, () =>
    asApp().requestConfluence(route`/wiki/api/v2/spaces/${space.id}/pages?title=${title}&limit=5`, { headers: { Accept: 'application/json' } }),
  );
  const existing = found.results.find((page) => page.title === title);
  const jsonHeaders = { Accept: 'application/json', 'Content-Type': 'application/json' };
  const published =
    existing === undefined
      ? await requestJson('create page', PublishedPageSchema, () =>
          asApp().requestConfluence(route`/wiki/api/v2/pages`, {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ spaceId: space.id, status: 'current', title, body: { representation: 'storage', value: xhtml } }),
          }),
        )
      : await requestJson('update page', PublishedPageSchema, () =>
          asApp().requestConfluence(route`/wiki/api/v2/pages/${existing.id}`, {
            method: 'PUT',
            headers: jsonHeaders,
            body: JSON.stringify({
              id: existing.id,
              status: 'current',
              title,
              version: { number: existing.version.number + 1 },
              body: { representation: 'storage', value: xhtml },
            }),
          }),
        );
  const url = `${published._links.base}${published._links.webui}`;
  if (!url.startsWith('https://') || published._links.webui === '') {
    throw publishFailed(`Confluence response has no https page link (got "${url}")`);
  }
  return { pageId: published.id, url };
}

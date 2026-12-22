// Offline tests for the live Jira / Confluence clients (src/forge/jiraClient.ts, confluenceClient.ts) and the LIVE_JIRA actor mode in src/index.ts.
// @forge/api and @forge/kvs are mocked; no network is used.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  requestJira: vi.fn(),
  requestConfluence: vi.fn(),
}));
vi.mock('@forge/kvs', () => ({
  kvs: {
    get: vi.fn(async (key: string) => mocks.store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      mocks.store.set(key, value);
    }),
  },
}));
vi.mock('@forge/api', () => ({
  // Mirrors Forge's route tag: interpolated values are URI-encoded.
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, part, i) => acc + part + (i < values.length ? encodeURIComponent(String(values[i])) : ''), ''),
  asUser: () => ({ requestJira: mocks.requestJira }),
  asApp: () => ({ requestConfluence: mocks.requestConfluence }),
}));

import { handler } from '../../src/index';
import { markdownToConfluenceStorage, publishDailyReportToConfluence, renderDailyReportStorage } from '../../src/forge/confluenceClient';
import { fetchCurrentJiraActor } from '../../src/forge/jiraClient';

const reply = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const REPORT = { assetId: 'CHEM-SKID-01', dateIso: '2026-12-21', markdown: '## Title\n\n- item' };
const TITLE = 'SafeRange Daily Report - CHEM-SKID-01 (2026-12-21)';
const LINKS = { base: 'https://acme.atlassian.net/wiki', webui: '/spaces/SAFERANGE/pages/77/Report' };
const SPACES = { results: [{ id: '10', key: 'OTHER', type: 'personal' }, { id: '11', key: 'ENG', type: 'global' }, { id: '12', key: 'SAFERANGE', type: 'global' }] };

function jiraActor(groups: string[]) {
  return reply({ accountId: 'acc-1', displayName: 'Ada Officer', groups: { size: groups.length, items: groups.map((name) => ({ name })) } });
}

beforeEach(() => {
  mocks.store.clear();
  mocks.requestJira.mockReset();
  mocks.requestConfluence.mockReset();
});

describe('fetchCurrentJiraActor', () => {
  it('returns the actor and flags safety-officers membership', async () => {
    mocks.requestJira.mockResolvedValue(jiraActor(['jira-users', 'safety-officers']));
    await expect(fetchCurrentJiraActor()).resolves.toEqual({
      accountId: 'acc-1',
      displayName: 'Ada Officer',
      groups: ['jira-users', 'safety-officers'],
      isSafetyOfficer: true,
    });
    expect(mocks.requestJira).toHaveBeenCalledWith('/rest/api/3/myself?expand=groups');
  });

  it('is not a safety officer without the group', async () => {
    mocks.requestJira.mockResolvedValue(jiraActor(['jira-users']));
    await expect(fetchCurrentJiraActor()).resolves.toMatchObject({ isSafetyOfficer: false });
  });

  it('throws JIRA_IDENTITY_FAILED on a non-2xx response', async () => {
    mocks.requestJira.mockResolvedValue(reply({}, 401));
    await expect(fetchCurrentJiraActor()).rejects.toThrow(/JIRA_IDENTITY_FAILED.*HTTP 401/);
  });

  it('throws JIRA_IDENTITY_FAILED on a malformed body', async () => {
    mocks.requestJira.mockResolvedValue(reply({ accountId: 'acc-1' }));
    await expect(fetchCurrentJiraActor()).rejects.toThrow(/JIRA_IDENTITY_FAILED.*malformed/);
  });

  it('throws JIRA_IDENTITY_FAILED when the body is not JSON', async () => {
    mocks.requestJira.mockResolvedValue({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError('bad json')) });
    await expect(fetchCurrentJiraActor()).rejects.toThrow(/JIRA_IDENTITY_FAILED/);
  });
});

describe('markdownToConfluenceStorage', () => {
  it('converts headings, bullets, bold, tables and paragraphs', () => {
    const xhtml = markdownToConfluenceStorage('# Top\n\nSome **bold** text\nsecond line\n\n- one\n- `two`\n\n| A | B |\n|---|---|\n| 1 | 2 |\n');
    expect(xhtml).toBe(
      '<h1>Top</h1>\n<p>Some <strong>bold</strong> text second line</p>\n<ul><li>one</li><li><code>two</code></li></ul>\n' +
        '<table><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></tbody></table>',
    );
  });

  it('escapes & < > " \' everywhere', () => {
    const xhtml = markdownToConfluenceStorage('## a<b>&"c\'\n\n- x<y\n\n| h&1 |\n|---|\n| "q" |\n\n**<b>**');
    expect(xhtml).toContain('<h2>a&lt;b&gt;&amp;&quot;c&apos;</h2>');
    expect(xhtml).toContain('<li>x&lt;y</li>');
    expect(xhtml).toContain('<th>h&amp;1</th>');
    expect(xhtml).toContain('<td>&quot;q&quot;</td>');
    expect(xhtml).toContain('<strong>&lt;b&gt;</strong>');
    expect(xhtml).not.toMatch(/<b>|<y|"c/);
  });
});

describe('renderDailyReportStorage', () => {
  const SHIFT = "- `S<1>` (asset `A&B`): EXCEPTION, missing steps: st1, st2, late 12 min, active waivers 1";
  const OK_SHIFT = '- `S2` (asset `A2`): OK, all steps complete, late 0 min, active waivers 0';
  it('renders a warning banner, summary table, status lozenges and shift table for an exception report', () => {
    const xhtml = renderDailyReportStorage({
      assetId: 'A"1\'',
      dateIso: '2026-12-21',
      markdown: `# AUDIT EXCEPTION: 1 of 2 shift(s) have missing steps\n\n## Daily\n\nNotes <x> & more\n\n${SHIFT}\n${OK_SHIFT}\n- stray <line>\n`,
    });
    expect(xhtml).toContain('<ac:structured-macro ac:name="warning">');
    expect(xhtml).not.toContain('ac:name="info"');
    expect(xhtml).toContain('A human supervisor makes every final decision.');
    expect(xhtml).toContain('<h2>Executive Summary</h2><table><tbody>');
    expect(xhtml).toContain('<tr><th>Shifts Audited</th><td>2</td></tr>');
    expect(xhtml).toContain('<tr><th>Exceptions Found</th><td>1</td></tr>');
    expect(xhtml).toContain('<ac:parameter ac:name="colour">Red</ac:parameter>');
    expect(xhtml).toContain('<ac:parameter ac:name="colour">Green</ac:parameter>');
    for (const header of ['Shift ID', 'Asset', 'Status', 'Missing Steps', 'Late (min)', 'Active Waivers']) expect(xhtml).toContain(`<th>${header}</th>`);
    expect(xhtml).toContain('<td>S&lt;1&gt;</td><td>A&amp;B</td>');
    expect(xhtml).toContain('<td>st1, st2</td><td>12</td><td>1</td>');
    expect(xhtml).toContain('<td>A&quot;1&apos;</td>');
    expect(xhtml).toContain('<li>stray &lt;line&gt;</li>');
    expect(xhtml).toContain('<p>Notes &lt;x&gt; &amp; more</p>');
    expect(xhtml).not.toMatch(/<x>|<line>|S<1>/);
  });
  it('renders an info banner and a green status when clean', () => {
    const xhtml = renderDailyReportStorage({ assetId: 'A2', dateIso: '2026-12-21', markdown: `## Daily\n\n${OK_SHIFT}\n` });
    expect(xhtml).toContain('<ac:structured-macro ac:name="info">');
    expect(xhtml).not.toContain('ac:name="warning"');
    expect(xhtml).toContain('<ac:parameter ac:name="title">OK</ac:parameter><ac:parameter ac:name="colour">Green</ac:parameter>');
  });
  it('degrades to escaped paragraphs when no line matches the shift pattern', () => {
    const xhtml = renderDailyReportStorage(REPORT);
    expect(xhtml).not.toContain('Audited Shifts');
    expect(xhtml).toContain('<li>item</li>');
  });
});
describe('publishDailyReportToConfluence', () => {
  it('creates the page in the SAFERANGE space when no same-day page exists', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '77', _links: LINKS }));
    await expect(publishDailyReportToConfluence(REPORT)).resolves.toEqual({
      pageId: '77',
      url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/77/Report',
    });
    const [spacesUrl] = mocks.requestConfluence.mock.calls[0] as [string];
    expect(spacesUrl).toBe('/wiki/api/v2/spaces?status=current&limit=25');
    const [lookupUrl] = mocks.requestConfluence.mock.calls[1] as [string];
    expect(lookupUrl).toBe(`/wiki/api/v2/spaces/12/pages?title=${encodeURIComponent(TITLE)}&limit=5`);
    const [createUrl, init] = mocks.requestConfluence.mock.calls[2] as [string, { method: string; body: string }];
    expect(createUrl).toBe('/wiki/api/v2/pages');
    expect(init.method).toBe('POST');
    expect(init).toMatchObject({ headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    expect(TITLE).toBe('SafeRange Daily Report - CHEM-SKID-01 (2026-12-21)');
    expect([...TITLE].every((char) => char.charCodeAt(0) < 128)).toBe(true);
    expect(JSON.parse(init.body)).toEqual({
      spaceId: '12',
      status: 'current',
      title: TITLE,
      body: { representation: 'storage', value: renderDailyReportStorage(REPORT) },
    });
  });

  it('updates an existing same-day page with an incremented version', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [{ id: '55', title: TITLE, version: { number: 3 } }] }))
      .mockResolvedValueOnce(reply({ id: '55', _links: LINKS }));
    await expect(publishDailyReportToConfluence(REPORT)).resolves.toMatchObject({ pageId: '55' });
    const [updateUrl, init] = mocks.requestConfluence.mock.calls[2] as [string, { method: string; body: string }];
    expect(updateUrl).toBe('/wiki/api/v2/pages/55');
    expect(init.method).toBe('PUT');
    expect(init).toMatchObject({ headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    expect(JSON.parse(init.body)).toMatchObject({ status: 'current', version: { number: 4 }, body: { representation: 'storage' } });
  });

  it('falls back to the first global space, then the first space', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply({ results: [{ id: '10', key: 'ME', type: 'personal' }, { id: '11', key: 'ENG', type: 'global' }] }))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '1', _links: LINKS }));
    await publishDailyReportToConfluence(REPORT);
    expect((mocks.requestConfluence.mock.calls[1] as [string])[0]).toContain('/spaces/11/pages');
    mocks.requestConfluence.mockReset();
    mocks.requestConfluence
      .mockResolvedValueOnce(reply({ results: [{ id: '10', key: 'ME', type: 'personal' }] }))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '1', _links: LINKS }));
    await publishDailyReportToConfluence(REPORT);
    expect((mocks.requestConfluence.mock.calls[1] as [string])[0]).toContain('/spaces/10/pages');
  });

  it('throws CONFLUENCE_PUBLISH_FAILED when there are no spaces', async () => {
    mocks.requestConfluence.mockResolvedValueOnce(reply({ results: [] }));
    await expect(publishDailyReportToConfluence(REPORT)).rejects.toThrow(/CONFLUENCE_PUBLISH_FAILED.*no Confluence space/);
  });

  it('throws CONFLUENCE_PUBLISH_FAILED on HTTP 403', async () => {
    mocks.requestConfluence.mockResolvedValueOnce(reply({}, 403));
    await expect(publishDailyReportToConfluence(REPORT)).rejects.toThrow(/CONFLUENCE_PUBLISH_FAILED.*HTTP 403/);
  });

  it('throws CONFLUENCE_PUBLISH_FAILED on HTTP 500 while creating the page', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({}, 500));
    await expect(publishDailyReportToConfluence(REPORT)).rejects.toThrow(/CONFLUENCE_PUBLISH_FAILED.*HTTP 500/);
  });

  it('throws when the page link is missing or not https', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '1', _links: { base: 'http://acme.atlassian.net/wiki', webui: '/x' } }));
    await expect(publishDailyReportToConfluence(REPORT)).rejects.toThrow(/CONFLUENCE_PUBLISH_FAILED.*https/);
    mocks.requestConfluence.mockReset();
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '1' }));
    await expect(publishDailyReportToConfluence(REPORT)).rejects.toThrow(/CONFLUENCE_PUBLISH_FAILED.*malformed/);
  });
});

describe('LIVE_JIRA actor mode in src/index.ts', () => {
  const invoke = (name: string, payload?: unknown) =>
    (handler as unknown as (request: unknown, backend: unknown) => Promise<unknown>)({ call: { functionKey: name, payload }, context: {} }, {});

  async function seedWaiver(): Promise<{ shiftId: string; stepId: string; waiverId: string }> {
    const state = (await invoke('loadDemoPreset', { presetId: 'chemical' })) as { preset: { activeShift: { shiftId: string; steps: { stepId: string }[] } } };
    const { shiftId, steps } = state.preset.activeShift;
    const stepId = steps[0]?.stepId ?? '';
    const waiver = (await invoke('requestWaiver', { shiftId, stepId, reason: 'Sensor offline for calibration', requestedBy: 'op-1' })) as { waiverId: string };
    return { shiftId, stepId, waiverId: waiver.waiverId };
  }

  it('getCurrentActor delegates to the Jira client', async () => {
    mocks.requestJira.mockResolvedValue(jiraActor(['safety-officers']));
    await expect(invoke('getCurrentActor')).resolves.toMatchObject({ accountId: 'acc-1', isSafetyOfficer: true });
  });

  it('ignores spoofed client approverRoles and approverId when the Jira user is not a safety officer', async () => {
    const { shiftId, waiverId } = await seedWaiver();
    mocks.requestJira.mockResolvedValue(jiraActor(['jira-users']));
    await expect(
      invoke('approveWaiver', { shiftId, waiverId, approverId: 'spoofed-officer', approverRoles: ['SAFETY_OFFICER'], durationMinutes: 15, actorMode: 'LIVE_JIRA' }),
    ).rejects.toThrow(/ROLE_REQUIRED/);
  });

  it('uses the Jira accountId and group role server-side for an actual safety officer', async () => {
    const { shiftId, waiverId } = await seedWaiver();
    mocks.requestJira.mockResolvedValue(jiraActor(['safety-officers']));
    await expect(
      invoke('approveWaiver', { shiftId, waiverId, approverId: 'spoofed', approverRoles: [], durationMinutes: 15, actorMode: 'LIVE_JIRA' }),
    ).resolves.toMatchObject({ waiverId, status: 'APPROVED', approvedBy: 'acc-1' });
  });

  it('sets requestedBy from the Jira accountId in LIVE_JIRA mode', async () => {
    const { shiftId, stepId } = await seedWaiver();
    mocks.requestJira.mockResolvedValue(jiraActor([]));
    await expect(
      invoke('requestWaiver', { shiftId, stepId, reason: 'Second waiver reason here', requestedBy: 'spoofed', actorMode: 'LIVE_JIRA' }),
    ).resolves.toMatchObject({ requestedBy: 'acc-1' });
  });

  it('fails loudly in LIVE_JIRA mode when the Jira lookup fails', async () => {
    const { shiftId, waiverId } = await seedWaiver();
    mocks.requestJira.mockResolvedValue(reply({}, 500));
    await expect(
      invoke('approveWaiver', { shiftId, waiverId, approverId: 'x', approverRoles: ['SAFETY_OFFICER'], durationMinutes: 15, actorMode: 'LIVE_JIRA' }),
    ).rejects.toThrow(/JIRA_IDENTITY_FAILED/);
  });

  it('passes DEMO_ACTOR and omitted modes through unchanged without calling Jira', async () => {
    const { shiftId, waiverId } = await seedWaiver();
    await expect(
      invoke('approveWaiver', { shiftId, waiverId, approverId: 'safety-officer-1', approverRoles: ['SAFETY_OFFICER'], durationMinutes: 15, actorMode: 'DEMO_ACTOR' }),
    ).resolves.toMatchObject({ status: 'APPROVED', approvedBy: 'safety-officer-1' });
    expect(mocks.requestJira).not.toHaveBeenCalled();
  });
});

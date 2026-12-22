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
      if (value === null || value === undefined) throw new TypeError('KVS rejects null/undefined');
      mocks.store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      mocks.store.delete(key);
    }),
  },
}));
vi.mock('@forge/api', () => ({
  // Mirrors Forge's route tag: interpolated values are URI-encoded.
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, part, i) => acc + part + (i < values.length ? encodeURIComponent(String(values[i])) : ''), ''),
  asUser: () => ({ requestJira: mocks.requestJira }),
  asApp: () => ({ requestJira: mocks.requestJira, requestConfluence: mocks.requestConfluence }),
}));

import { handler } from '../../src/index';
import {
  fetchConfluenceSop,
  markdownToConfluenceStorage,
  publishDailyReportToConfluence,
  publishSopPageToConfluence,
  renderDailyReportStorage,
  renderSopStorage,
} from '../../src/forge/confluenceClient';
import { fetchCurrentJiraActor, fetchJiraSiteBaseUrl, fetchOpenMaintenanceIssues, resetJiraSiteBaseUrlCache } from '../../src/forge/jiraClient';
import { createAtlassianClients, syncActiveSopToConfluence, createHandlerDeps } from '../../src/forge/runtime';

const reply = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const REPORT = { assetId: 'CHEM-SKID-01', dateIso: '2026-12-21', markdown: '## Title\n\n- item' };
const TITLE = 'SafeRange Daily Report - CHEM-SKID-01 (2026-12-21)';
const LINKS = { base: 'https://acme.atlassian.net/wiki', webui: '/spaces/SAFERANGE/pages/77/Report' };
const SPACES = { results: [{ id: '10', key: 'OTHER', type: 'personal' }, { id: '11', key: 'ENG', type: 'global' }, { id: '12', key: 'SAFERANGE', type: 'global' }] };

function jiraActor(groups: string[]) {
  return reply({ accountId: 'acc-1', displayName: 'Ada Officer', groups: { size: groups.length, items: groups.map((name) => ({ name })) } });
}

beforeEach(() => {
  resetJiraSiteBaseUrlCache();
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

  describe('acknowledgeDriftHold', () => {
    const reason = 'Trend reviewed with the shift lead';
    /** Jira answers the identity lookup with the given groups and an empty search for everything else; Confluence has no live SOP page. */
    function jiraAs(groups: string[]): void {
      mocks.requestJira.mockImplementation(async (url: string) => (url.includes('/myself') ? jiraActor(groups) : reply({ issues: [] })));
      mocks.requestConfluence.mockResolvedValue(reply({ results: [] }));
    }
    async function seedShift(): Promise<string> {
      const state = (await invoke('loadDemoPreset', { presetId: 'chemical' })) as { preset: { activeShift: { shiftId: string } } };
      return state.preset.activeShift.shiftId;
    }
    it('ignores spoofed client reviewerRoles when the Jira user is not in safety-officers', async () => {
      const shiftId = await seedShift();
      jiraAs(['jira-users']);
      await expect(invoke('acknowledgeDriftHold', { shiftId, reviewerId: 'spoofed-officer', reviewerRoles: ['SAFETY_OFFICER'], reason, actorMode: 'LIVE_JIRA' })).rejects.toThrow(/ROLE_REQUIRED/);
      expect(mocks.store.has(`drift-review:${shiftId}`)).toBe(false);
    });
    it('uses the Jira accountId and group role for a real safety officer, ignoring client identity', async () => {
      const shiftId = await seedShift();
      jiraAs(['safety-officers']);
      await expect(invoke('acknowledgeDriftHold', { shiftId, reviewerId: 'spoofed', reviewerRoles: [], reason, actorMode: 'LIVE_JIRA' })).resolves.toMatchObject({ humanActionRequired: true });
      expect(mocks.store.get(`drift-review:${shiftId}`)).toMatchObject({ reviewerId: 'acc-1' });
    });
    it('fails loudly in LIVE_JIRA mode when the Jira lookup fails', async () => {
      const shiftId = await seedShift();
      mocks.requestJira.mockResolvedValue(reply({}, 500));
      await expect(invoke('acknowledgeDriftHold', { shiftId, reviewerId: 'x', reviewerRoles: ['SAFETY_OFFICER'], reason, actorMode: 'LIVE_JIRA' })).rejects.toThrow(/JIRA_IDENTITY_FAILED/);
    });
    it('clearEquipmentHold ignores spoofed client roles in LIVE_JIRA mode, and uses the Jira group for a real safety officer', async () => {
      const shiftId = await seedShift();
      const state = (await invoke('getDashboardState')) as { preset: { activeShift: { assetId: string } } };
      const assetId = state.preset.activeShift.assetId;
      await invoke('loadCleanBaseline', {});
      const payload = { shiftId, assetId, reviewerId: 'spoofed-officer', reviewerRoles: ['SAFETY_OFFICER'], reason, actorMode: 'LIVE_JIRA' };
      jiraAs(['jira-users']);
      await expect(invoke('clearEquipmentHold', payload)).rejects.toThrow(/ROLE_REQUIRED/);
      jiraAs(['safety-officers']);
      await expect(invoke('clearEquipmentHold', { ...payload, reviewerRoles: [] })).resolves.toMatchObject({ humanActionRequired: true });
      mocks.requestJira.mockResolvedValue(reply({}, 500));
      await expect(invoke('clearEquipmentHold', payload)).rejects.toThrow(/JIRA_IDENTITY_FAILED/);
    });
    it('passes DEMO_ACTOR and omitted modes through without calling Jira', async () => {
      const shiftId = await seedShift();
      mocks.requestJira.mockImplementation(async () => reply({ issues: [] }));
      mocks.requestConfluence.mockResolvedValue(reply({ results: [] }));
      await expect(invoke('acknowledgeDriftHold', { shiftId, reviewerId: 'op-1', reviewerRoles: [], reason, actorMode: 'DEMO_ACTOR' })).rejects.toThrow(/ROLE_REQUIRED/);
      await expect(invoke('acknowledgeDriftHold', { shiftId, reviewerId: 'so-1', reviewerRoles: ['SAFETY_OFFICER'], reason })).resolves.toMatchObject({ humanActionRequired: true });
      expect(mocks.requestJira.mock.calls.some(([url]) => String(url).includes('/myself'))).toBe(false);
    });
  });
});
const ISSUE = { key: 'MNT-7', self: 'https://acme.atlassian.net/rest/api/3/issue/10007', fields: { summary: 'Replace pump seal' } };
const SOP = { sopId: 'CHEM-SOP-01', title: 'Distillation Startup', latestApprovedVersion: 'v2.1', requiredStepIds: ['C1', 'C2'], changedStepIds: ['C2'] };

const SITE = 'https://one-atlas-v0e2n.atlassian.net';
/** Routes Jira calls: /serverInfo answers `serverInfo`, everything else answers `search`. */
function routeJira(search: unknown, serverInfo: unknown = reply({ baseUrl: SITE })) {
  mocks.requestJira.mockImplementation(async (url: string) => (url === '/rest/api/3/serverInfo' ? serverInfo : search));
}
describe('fetchJiraSiteBaseUrl', () => {
  it('reads baseUrl from /rest/api/3/serverInfo, strips a trailing slash and caches it', async () => {
    mocks.requestJira.mockResolvedValue(reply({ baseUrl: `${SITE}/` }));
    await expect(fetchJiraSiteBaseUrl()).resolves.toBe(SITE);
    await expect(fetchJiraSiteBaseUrl()).resolves.toBe(SITE);
    expect(mocks.requestJira).toHaveBeenCalledTimes(1);
    expect(mocks.requestJira.mock.calls[0]?.[0]).toBe('/rest/api/3/serverInfo');
  });
  it.each([
    ['HTTP 403', reply({}, 403)],
    ['a malformed body', reply({ nope: true })],
  ])('logs a WARN and falls back to https://api.atlassian.com on %s (not cached)', async (_label, response) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.requestJira.mockResolvedValue(response);
    await expect(fetchJiraSiteBaseUrl()).resolves.toBe('https://api.atlassian.com');
    expect(warn).toHaveBeenCalledTimes(1);
    mocks.requestJira.mockResolvedValue(reply({ baseUrl: SITE }));
    await expect(fetchJiraSiteBaseUrl()).resolves.toBe(SITE);
    warn.mockRestore();
  });
  it('logs a WARN and falls back when the request throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.requestJira.mockRejectedValue(new Error('network down'));
    await expect(fetchJiraSiteBaseUrl()).resolves.toBe('https://api.atlassian.com');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
describe('fetchOpenMaintenanceIssues', () => {
  it('builds browse URLs from the site baseUrl, not from the api.atlassian.com issue self origin', async () => {
    routeJira(reply({ issues: [{ ...ISSUE, self: 'https://api.atlassian.com/ex/jira/cloud-id/rest/api/3/issue/10007' }] }));
    await expect(fetchOpenMaintenanceIssues('CHEM-SKID-01')).resolves.toEqual([{ key: 'MNT-7', summary: 'Replace pump seal', url: `${SITE}/browse/MNT-7` }]);
  });
  it('falls back to https://api.atlassian.com after a WARN when /serverInfo fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    routeJira(reply({ issues: [ISSUE] }), reply({}, 500));
    await expect(fetchOpenMaintenanceIssues('CHEM-SKID-01')).resolves.toEqual([{ key: 'MNT-7', summary: 'Replace pump seal', url: 'https://api.atlassian.com/browse/MNT-7' }]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
  it('queries open issues for the asset', async () => {
    routeJira(reply({ issues: [ISSUE] }));
    await fetchOpenMaintenanceIssues('CHEM-SKID-01');
    const [url] = mocks.requestJira.mock.calls[0] as [string];
    expect(url.startsWith('/rest/api/3/search/jql?jql=')).toBe(true);
    expect(decodeURIComponent(url)).toContain('statusCategory != Done AND text ~ "CHEM-SKID-01"');
    expect(url).toContain('fields=summary,status');
    expect(url).toContain('maxResults=10');
  });
  it.each(['X" OR project is not EMPTY OR text ~ "', 'A B', 'A\\B', '', 'a;b', "a'b", 'a\nb'])('rejects the unsafe asset id %j before calling Jira', async (assetId) => {
    await expect(fetchOpenMaintenanceIssues(assetId)).rejects.toMatchObject({ code: 'JIRA_INVALID_ASSET_ID' });
    expect(mocks.requestJira).not.toHaveBeenCalled();
  });
  it.each([
    ['no matching issues', reply({ issues: [] })],
    ['HTTP 403', reply({}, 403)],
    ['HTTP 404', reply({}, 404)],
    ['HTTP 500', reply({}, 500)],
    ['a malformed body', reply({ nope: true })],
  ])('logs a WARN and returns [] on %s', async (_label, response) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    routeJira(response);
    await expect(fetchOpenMaintenanceIssues('CHEM-SKID-01')).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/"level":"warn".*"component":"C8"/);
    warn.mockRestore();
  });
  it('throws JIRA_SEARCH_FAILED when the request itself fails', async () => {
    mocks.requestJira.mockRejectedValue(new Error('network down'));
    await expect(fetchOpenMaintenanceIssues('CHEM-SKID-01')).rejects.toMatchObject({ code: 'JIRA_SEARCH_FAILED' });
  });
});

const SOP_PAGES = {
  results: [
    { id: '5', title: 'CHEM-SOP-010 - Other', version: { number: 1 }, _links: { webui: '/spaces/SAFERANGE/pages/5/Other' } },
    { id: '6', title: 'CHEM-SOP-01 - Distillation Startup (v2.0)', version: { number: 3 }, _links: { webui: '/spaces/SAFERANGE/pages/6/SOP' } },
  ],
  _links: { base: 'https://acme.atlassian.net/wiki' },
};

describe('fetchConfluenceSop', () => {
  it('finds the SOP page by "<sopId> -" title prefix in the SAFERANGE space', async () => {
    mocks.requestConfluence.mockResolvedValueOnce(reply(SPACES)).mockResolvedValueOnce(reply(SOP_PAGES));
    await expect(fetchConfluenceSop('CHEM-SOP-01')).resolves.toEqual({
      sopId: 'CHEM-SOP-01',
      title: 'CHEM-SOP-01 - Distillation Startup (v2.0)',
      versionNumber: 3,
      url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/6/SOP',
    });
    expect(mocks.requestConfluence.mock.calls[1]?.[0]).toBe('/wiki/api/v2/spaces/12/pages?status=current&limit=50');
  });
  it('matches a page titled exactly the sopId', async () => {
    const pages = { ...SOP_PAGES, results: [{ id: '9', title: 'CHEM-SOP-01', version: { number: 2 }, _links: { webui: '/p/9' } }] };
    mocks.requestConfluence.mockResolvedValueOnce(reply(SPACES)).mockResolvedValueOnce(reply(pages));
    await expect(fetchConfluenceSop('CHEM-SOP-01')).resolves.toMatchObject({ versionNumber: 2, url: 'https://acme.atlassian.net/wiki/p/9' });
  });
  it('throws on a transport error instead of swallowing it', async () => {
    mocks.requestConfluence.mockRejectedValue(new Error('network down'));
    await expect(fetchConfluenceSop('CHEM-SOP-01')).rejects.toThrow(/lookup-sop.*network down/);
  });
  it('falls back to the first global space when SAFERANGE is absent', async () => {
    mocks.requestConfluence.mockResolvedValueOnce(reply({ results: [SPACES.results[0], SPACES.results[1]] })).mockResolvedValueOnce(reply(SOP_PAGES));
    await fetchConfluenceSop('CHEM-SOP-01');
    expect(mocks.requestConfluence.mock.calls[1]?.[0]).toContain('/spaces/11/pages');
  });
  it('returns null (WARN) when no page matches, on HTTP errors, and on a non-https link', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.requestConfluence.mockResolvedValueOnce(reply(SPACES)).mockResolvedValueOnce(reply(SOP_PAGES));
    await expect(fetchConfluenceSop('NOPE-01')).resolves.toBeNull();
    mocks.requestConfluence.mockResolvedValueOnce(reply(SPACES)).mockResolvedValueOnce(reply({}, 403));
    await expect(fetchConfluenceSop('CHEM-SOP-01')).resolves.toBeNull();
    mocks.requestConfluence.mockResolvedValueOnce(reply({ results: [] }));
    await expect(fetchConfluenceSop('CHEM-SOP-01')).resolves.toBeNull();
    mocks.requestConfluence.mockResolvedValueOnce(reply(SPACES)).mockResolvedValueOnce(reply({ ...SOP_PAGES, _links: { base: 'http://acme' } }));
    await expect(fetchConfluenceSop('CHEM-SOP-01')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(5);
    warn.mockRestore();
  });
});

describe('publishSopPageToConfluence', () => {
  const created = { id: '77', _links: LINKS };
  it('creates the page with an ASCII title and Storage Format body', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply(created));
    const result = await publishSopPageToConfluence({ ...SOP, title: 'D\u00e9marrage \u2603 <Unit> & "Co"' });
    expect(result).toEqual({
      pageId: '77',
      url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/77/Report',
      title: 'CHEM-SOP-01 - Demarrage ? <Unit> & "Co" (v2.1)',
    });
    expect(result.title).toMatch(/^[\x20-\x7e]+$/);
    const [url, init] = mocks.requestConfluence.mock.calls[2] as [string, { method: string; body: string }];
    expect(url).toBe('/wiki/api/v2/pages');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body) as { spaceId: string; title: string; body: { representation: string; value: string } };
    expect(body).toMatchObject({ spaceId: '12', title: result.title });
    expect(body.body.representation).toBe('storage');
    expect(body.body.value).toContain('&lt;Unit&gt; &amp; &quot;Co&quot;');
    expect(body.body.value).not.toContain('<Unit>');
  });
  it('updates the existing SOP page with an incremented version and the new title', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [{ id: '6', title: 'CHEM-SOP-01 - Distillation Startup (v2.0)', version: { number: 3 } }] }))
      .mockResolvedValueOnce(reply({ id: '6', _links: LINKS }));
    const result = await publishSopPageToConfluence(SOP);
    expect(result.pageId).toBe('6');
    const [url, init] = mocks.requestConfluence.mock.calls[2] as [string, { method: string; body: string }];
    expect(url).toBe('/wiki/api/v2/pages/6');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toMatchObject({ id: '6', title: 'CHEM-SOP-01 - Distillation Startup (v2.1)', version: { number: 4 } });
  });
  it('throws CONFLUENCE_PUBLISH_FAILED (publish-sop) when there are no spaces or the call fails', async () => {
    mocks.requestConfluence.mockResolvedValueOnce(reply({ results: [] }));
    await expect(publishSopPageToConfluence(SOP)).rejects.toThrow(/publish-sop.*CONFLUENCE_PUBLISH_FAILED/);
    mocks.requestConfluence.mockResolvedValueOnce(reply(SPACES)).mockResolvedValueOnce(reply({}, 403));
    await expect(publishSopPageToConfluence(SOP)).rejects.toThrow(/CONFLUENCE_PUBLISH_FAILED.*HTTP 403/);
  });
  it('renders step titles next to bold step IDs, XML-escaped, in Required and Changed Steps', () => {
    const xhtml = renderSopStorage(
      { ...SOP, changedStepIds: ['C2'] },
      { C1: 'Verify compressor <valves> & "seals"', C2: 'Record jacket-water temperature' },
    );
    expect(xhtml).toContain('<h2>Required Steps</h2><ul><li><strong>C1</strong> - Verify compressor &lt;valves&gt; &amp; &quot;seals&quot;</li><li><strong>C2</strong> - Record jacket-water temperature</li></ul>');
    expect(xhtml).toContain('<h2>Changed Steps</h2><ul><li><strong>C2</strong> - Record jacket-water temperature</li></ul>');
    expect(xhtml).not.toContain('<valves>');
  });
  it('falls back to the bare step ID when a title is omitted, empty, or missing for that step', () => {
    const bare = '<h2>Required Steps</h2><ul><li>C1</li><li>C2</li></ul>';
    expect(renderSopStorage(SOP)).toContain(bare);
    expect(renderSopStorage(SOP, {})).toContain(bare);
    expect(renderSopStorage(SOP, { C1: '', C2: 'Other' })).toContain('<ul><li>C1</li><li><strong>C2</strong> - Other</li></ul>');
    expect(renderSopStorage(SOP, { toString: 'x' })).toContain(bare);
  });
  it('sends the step titles in the published page body when passed to publishSopPageToConfluence', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '77', _links: LINKS }));
    await publishSopPageToConfluence(SOP, { C1: 'Confirm skid ID' });
    const [, init] = mocks.requestConfluence.mock.calls[2] as [string, { body: string }];
    const value = (JSON.parse(init.body) as { body: { value: string } }).body.value;
    expect(value).toContain('<li><strong>C1</strong> - Confirm skid ID</li><li>C2</li>');
  });  it('renders SOP id, version, required and changed steps, a governance notice, and escapes XML', () => {
    const xhtml = renderSopStorage({ ...SOP, title: 'A & B', changedStepIds: [] });
    expect(xhtml).toContain('<th>SOP ID</th><td>CHEM-SOP-01</td>');
    expect(xhtml).toContain('<th>Latest Approved Version</th><td>v2.1</td>');
    expect(xhtml).toContain('<h2>Required Steps</h2><ul><li>C1</li><li>C2</li></ul>');
    expect(xhtml).toContain('<h2>Changed Steps</h2><p>None</p>');
    expect(xhtml).toContain('A &amp; B');
    expect(xhtml).toContain('versioned and auditable');
    expect(xhtml).toContain('A human supervisor makes every final decision');
    expect(xhtml).not.toMatch(/immutable|AI clearance/i);
  });
});

describe('runtime live TWG / asset / SOP overlay', () => {
  const ASSET = 'CHEM-SKID-01';
  async function activate() {
    await handler({ call: { functionKey: 'loadDemoPreset', payload: { presetId: 'chemical' } }, context: {} }, {});
  }
  const liveConfluence = () =>
    mocks.requestConfluence.mockImplementation(async (url: string) =>
      url.includes('limit=50') ? reply(SOP_PAGES) : reply(SPACES),
    );
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('getTwgLinks combines live Jira issues and the live SOP page (demo links of other types are kept)', async () => {
    await activate();
    routeJira(reply({ issues: [ISSUE] }), reply({ baseUrl: 'https://acme.atlassian.net' }));
    liveConfluence();
    const links = await createAtlassianClients().getTwgLinks(ASSET);
    expect(links).toEqual(
      expect.arrayContaining([
        { sourceAssetId: ASSET, targetType: 'JIRA_ISSUE', targetId: 'MNT-7', title: 'Replace pump seal', url: 'https://acme.atlassian.net/browse/MNT-7' },
        { sourceAssetId: ASSET, targetType: 'CONFLUENCE_SOP', targetId: 'CHEM-SOP-01', title: 'CHEM-SOP-01 - Distillation Startup (v2.0)', url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/6/SOP' },
      ]),
    );
    expect(links?.filter((l) => l.targetType === 'CONFLUENCE_SOP')).toHaveLength(1);
    expect(links?.filter((l) => l.targetType === 'JIRA_ISSUE').map((l) => l.targetId)).toEqual(['MNT-7']);
  });
  it('getTwgLinks returns null (KVS fallback) when nothing live is found or Jira/Confluence fail', async () => {
    await activate();
    mocks.requestJira.mockResolvedValue(reply({ issues: [] }));
    mocks.requestConfluence.mockResolvedValue(reply({}, 403));
    await expect(createAtlassianClients().getTwgLinks(ASSET)).resolves.toBeNull();
  });
  it('getTwgLinks looks up the SOP only for the active preset asset', async () => {
    await activate();
    mocks.requestJira.mockResolvedValue(reply({ issues: [] }));
    liveConfluence();
    await expect(createAtlassianClients().getTwgLinks('OTHER-ASSET')).resolves.toBeNull();
    expect(mocks.requestConfluence).not.toHaveBeenCalled();
  });
  it('getAssetStatus overlays live issue keys and sets MAINTENANCE_OPEN only from OPERATIONAL', async () => {
    await activate();
    const stored = mocks.store.get(`asset:${ASSET}`) as { operationalState: string };
    mocks.store.set(`asset:${ASSET}`, { ...stored, operationalState: 'OPERATIONAL' });
    mocks.requestJira.mockResolvedValue(reply({ issues: [ISSUE] }));
    await expect(createAtlassianClients().getAssetStatus(ASSET)).resolves.toMatchObject({ assetId: ASSET, operationalState: 'MAINTENANCE_OPEN', openMaintenanceIssueKeys: ['MNT-7'] });
    mocks.store.set(`asset:${ASSET}`, { ...stored, operationalState: 'DEGRADED' });
    await expect(createAtlassianClients().getAssetStatus(ASSET)).resolves.toMatchObject({ operationalState: 'DEGRADED', openMaintenanceIssueKeys: ['MNT-7'] });
  });
  it('getAssetStatus returns null without live issues or without a KVS asset record', async () => {
    await activate();
    mocks.requestJira.mockResolvedValue(reply({ issues: [] }));
    await expect(createAtlassianClients().getAssetStatus(ASSET)).resolves.toBeNull();
    mocks.requestJira.mockResolvedValue(reply({ issues: [ISSUE] }));
    mocks.store.delete(`asset:${ASSET}`);
    await expect(createAtlassianClients().getAssetStatus(ASSET)).resolves.toBeNull();
  });
  it('getSopMetadata returns the KVS metadata (changed steps, "v2.1") only when a live SOP page exists', async () => {
    await activate();
    liveConfluence();
    const sop = await createAtlassianClients().getSopMetadata('CHEM-SOP-01');
    expect(sop).toMatchObject({ sopId: 'CHEM-SOP-01', latestApprovedVersion: 'v2.1' });
    expect(sop?.changedStepIds.length).toBeGreaterThan(0);
    mocks.requestConfluence.mockReset();
    mocks.requestConfluence.mockResolvedValue(reply({}, 404));
    await expect(createAtlassianClients().getSopMetadata('CHEM-SOP-01')).resolves.toBeNull();
  });
  it('syncActiveSopToConfluence publishes the SOP and points the KVS CONFLUENCE_SOP link at the live URL', async () => {
    await activate();
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '88', _links: LINKS }));
    const result = await syncActiveSopToConfluence(createHandlerDeps());
    expect(result.pageId).toBe('88');
    expect(result.title).toMatch(/^CHEM-SOP-01 - .* \(v2\.1\)$/);
    const links = mocks.store.get(`twg:${ASSET}`) as { targetType: string; url: string }[];
    expect(links.filter((l) => l.targetType === 'CONFLUENCE_SOP')).toEqual([expect.objectContaining({ url: result.url })]);
    expect(result.url).toBe('https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/77/Report');
  });
});

describe('syncSopToConfluence resolver', () => {
  it('is registered in the Forge handler and returns { pageId, url, title }', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await handler({ call: { functionKey: 'loadDemoPreset', payload: { presetId: 'chemical' } }, context: {} }, {});
    mocks.requestConfluence
      .mockResolvedValueOnce(reply(SPACES))
      .mockResolvedValueOnce(reply({ results: [] }))
      .mockResolvedValueOnce(reply({ id: '88', _links: LINKS }));
    const invoke = handler as unknown as (request: unknown, backend: unknown) => Promise<unknown>;
    await expect(invoke({ call: { functionKey: 'syncSopToConfluence' }, context: {} }, {})).resolves.toEqual({
      pageId: '88',
      url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/77/Report',
      title: expect.stringMatching(/^CHEM-SOP-01 - /),
    });
  });
});

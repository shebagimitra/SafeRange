// Forge entrypoint adapter tests (offline). @forge/kvs is mocked with an in-memory map; handlers/components run for real.
// Covers: resolver registration + { payload } unwrapping, workflow validator { result, errorMessage } mapping and fail-closed,
// Rovo action delegation (incl. active-preset defaults), and scheduled trigger delegation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, unknown>());
const postedPages = vi.hoisted(() => [] as { body: { value: string } }[]);
vi.mock('@forge/kvs', () => ({
  kvs: {
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      if (value === null || value === undefined) throw new TypeError('KVS rejects null/undefined');
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  },
}));

// Confluence is faked: spaces list, empty same-day lookup, then page create.
vi.mock('@forge/api', () => ({
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, part, i) => acc + part + (i < values.length ? encodeURIComponent(String(values[i])) : ''), ''),
  asUser: () => ({ requestJira: vi.fn() }),
  asApp: () => ({
    requestJira: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ issues: [] }) })),
    requestConfluence: vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST' && init.body !== undefined) postedPages.push(JSON.parse(init.body) as { body: { value: string } });
      const body = url.includes('/pages?title=') || url.includes('/pages?status=current')
        ? { results: [] }
        : url.startsWith('/wiki/api/v2/spaces')
          ? { results: [{ id: '12', key: 'SAFERANGE', type: 'global' }] }
          : { id: 'page-1', _links: { base: 'https://acme.atlassian.net/wiki', webui: '/spaces/SAFERANGE/pages/1' } };
      return { ok: true, status: 200, json: async () => body };
    }),
  }),
}));
import { kvs } from '@forge/kvs';
import { handler, heartbeatTrigger, rovoGetDriftHistory, rovoLogShiftObservation, rovoRunReadinessCheck, rovoStageCustomDraft, shiftWorkflowValidator } from '../../src/index';
import { createHandlerDeps } from '../../src/forge/runtime';
import { createSeedLoader } from '../../src/seed/normalize';
import { shiftKey, sopFallbackKey } from '../../src/shared/atlassian-clients';
import chemicalSeed from '../../seed/chemical.json';
import explosivesSeed from '../../seed/explosives.json';
import nuclearSeed from '../../seed/nuclear.json';

// loadDemoPreset activates the bundled seed (not a test fixture), so expected ids come from the same seed loader.
const preset = await createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed })
  .loadPreset('chemical')
  .then((loaded) => loaded as { presetId: string; activeShift: { shiftId: string; assetId: string; sopId: string } });
const SHIFT_ID = preset.activeShift.shiftId;
const ASSET_ID = preset.activeShift.assetId;

type ResolverFn = (request: { payload?: unknown }) => Promise<unknown>;

const RESOLVER_NAMES = [
  'acknowledgeDriftHold',
  'acknowledgeLatestSop',
  'approveWaiver',
  'checkWorkflowGate',
  'clearEquipmentHold',
  'getCurrentActor',
  'dismissStagedDraft',
  'getDashboardState',
  'getStagedDraft',
  'injectSimulatedEvent',
  'loadCleanBaseline',
  'loadCustomScenario',
  'loadDemoPreset',
  'logStepCheck',
  'requestWaiver',
  'runReadinessCheck',
  'saveCustomScenario',
  'syncSopToConfluence',
  'triggerHeartbeatAudit',
];

/** Invoke a resolver the way the Forge runtime does: handler({ call: { functionKey, payload }, context }, backendContext). */
function definition(name: string): ResolverFn {
  const invoke = handler as unknown as (request: unknown, backend: unknown) => Promise<unknown>;
  return (request) => invoke({ call: { functionKey: name, payload: request.payload }, context: {} }, {});
}

async function seedActivePreset(): Promise<void> {
  const resolverLoad = definition('loadDemoPreset');
  await resolverLoad({ payload: { presetId: preset.presetId } });
}

beforeEach(() => {
  store.clear();
  postedPages.length = 0;
  vi.mocked(kvs.get).mockClear();
  vi.mocked(kvs.set).mockClear();
});

describe('resolver registration', () => {
  it('registers all nineteen dashboard resolver functions and no others', async () => {
    await seedActivePreset();
    const settled = await Promise.allSettled(RESOLVER_NAMES.map((name) => definition(name)({ payload: {} })));
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        expect(String(outcome.reason)).not.toMatch(/not defined|not registered|unknown/i);
      }
    }
    await expect(definition('notARealResolver')({})).rejects.toThrow();
  });

  it('unwraps { payload } and delegates to the C8 resolver (loadDemoPreset then getDashboardState)', async () => {
    const loaded = (await definition('loadDemoPreset')({ payload: { presetId: preset.presetId } })) as { preset: { presetId: string } };
    expect(loaded.preset.presetId).toBe(preset.presetId);
    const state = (await definition('getDashboardState')({})) as { preset: { presetId: string }; lastReadiness: unknown };
    expect(state.preset.presetId).toBe(preset.presetId);
    expect(state.lastReadiness).toBeNull();
  });

  it('wires requestWaiver, approveWaiver and checkWorkflowGate end to end through the Forge handler', async () => {
    await seedActivePreset();
    const stepId = (await definition('getDashboardState')({}) as { preset: { activeShift: { steps: { stepId: string }[] } } }).preset.activeShift.steps[0]?.stepId;
    const base = { shiftId: SHIFT_ID, stepId, reason: 'Sampling port blocked, manual sample', requestedBy: 'op-1' };
    const requested = (await definition('requestWaiver')({ payload: base })) as { waiverId: string; status: string };
    expect(requested.status).toBe('PENDING');
    const approveBase = { shiftId: SHIFT_ID, waiverId: requested.waiverId, durationMinutes: 60 };
    await expect(definition('approveWaiver')({ payload: { ...approveBase, approverId: 'op-1', approverRoles: ['SAFETY_OFFICER'] } })).rejects.toMatchObject({ code: 'SELF_APPROVAL' });
    await expect(definition('approveWaiver')({ payload: { ...approveBase, approverId: 'so-1', approverRoles: [] } })).rejects.toMatchObject({ code: 'ROLE_REQUIRED' });
    const approved = (await definition('approveWaiver')({ payload: { ...approveBase, approverId: 'so-1', approverRoles: ['SAFETY_OFFICER'] } })) as { status: string };
    expect(approved.status).toBe('APPROVED');
    const state = (await definition('getDashboardState')({})) as { waivers: { waiverId: string }[] };
    expect(state.waivers.map((w) => w.waiverId)).toEqual([requested.waiverId]);
    const gate = (await definition('checkWorkflowGate')({ payload: { shiftId: SHIFT_ID } })) as { allowed: boolean; blockingReasons: string[] };
    expect(gate.allowed).toBe(false);
    expect(gate.blockingReasons.length).toBeGreaterThan(0);
    await expect(definition('checkWorkflowGate')({ payload: {} })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
  });

  it('wires acknowledgeLatestSop through the Forge handler: stored shift adopts the latest SOP version', async () => {
    await seedActivePreset();
    const before = (await definition('getDashboardState')({})) as { preset: { sop: { latestApprovedVersion: string }; activeShift: { sopVersionUsed: string } } };
    expect(before.preset.activeShift.sopVersionUsed).not.toBe(before.preset.sop.latestApprovedVersion);
    const after = (await definition('acknowledgeLatestSop')({ payload: { shiftId: SHIFT_ID } })) as typeof before;
    expect(after.preset.activeShift.sopVersionUsed).toBe(before.preset.sop.latestApprovedVersion);
    expect((store.get(`shift:${SHIFT_ID}`) as { sopVersionUsed: string }).sopVersionUsed).toBe(before.preset.sop.latestApprovedVersion);
    await expect(definition('acknowledgeLatestSop')({ payload: {} })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
  });
  it('rejects an invalid payload with the C8 PAYLOAD_INVALID error', async () => {
    await expect(definition('runReadinessCheck')({ payload: { shiftId: '' } })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
  });
});

describe('syncSopToConfluence resolver', () => {
  it('publishes the active SOP and stores the live page URL on the asset CONFLUENCE_SOP link', async () => {
    await seedActivePreset();
    const result = (await definition('syncSopToConfluence')({})) as { pageId: string; url: string; title: string };
    expect(result).toMatchObject({ pageId: 'page-1', url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/1' });
    expect(result.title.startsWith(`${preset.activeShift.sopId} - `)).toBe(true);
    const links = store.get(`twg:${ASSET_ID}`) as { targetType: string; url: string }[];
    expect(links.find((link) => link.targetType === 'CONFLUENCE_SOP')?.url).toBe(result.url);
  });
  it('publishes the demo preset step titles next to the step IDs', async () => {
    await seedActivePreset();
    await definition('syncSopToConfluence')({});
    expect(postedPages[0]?.body.value).toContain('<li><strong>C1</strong> - Confirm skid ID</li>');
  });
  it('publishes the stored custom plant titles (XML-escaped) while the custom scenario is active, and not after switching away', async () => {
    const custom = {
      facilityName: 'Cold Storage Ammonia Plant', batchName: 'Freezer Hall Evening Shift', assetId: 'AMM-COMP-02', assetName: 'Ammonia Compressor 02',
      sensorName: 'Discharge pressure (psi)', sensorUpperLimit: 250, sopId: 'AMM-SOP-01', sopTitle: 'Ammonia Compressor Shift Check',
      sopVersionUsed: 'v1.0', sopLatestVersion: 'v1.0', baselineMode: 'CLEAN',
      steps: [
        { stepId: 'S1', title: 'Verify compressor isolation valves & <seals>', dueOffsetMinutes: 60 },
        { stepId: 'S2', title: 'Record discharge pressure', dueOffsetMinutes: 120 },
      ],
    };
    await definition('saveCustomScenario')({ payload: custom });
    await definition('syncSopToConfluence')({});
    const value = postedPages[0]?.body.value ?? '';
    expect(value).toContain('<li><strong>S1</strong> - Verify compressor isolation valves &amp; &lt;seals&gt;</li>');
    expect(value).toContain('<li><strong>S2</strong> - Record discharge pressure</li>');
    expect(value).not.toContain('<seals>');
    await definition('loadDemoPreset')({ payload: { presetId: 'chemical' } });
    await definition('syncSopToConfluence')({});
    expect(postedPages[1]?.body.value).not.toContain('Verify compressor isolation valves');
  });  it('fails with PRESET_NOT_FOUND when no preset is active', async () => {
    await expect(definition('syncSopToConfluence')({})).rejects.toMatchObject({ code: 'PRESET_NOT_FOUND' });
  });
});
describe('storage adapter', () => {
  it('keeps an absent KVS key as undefined (the C8 absent marker) and passes stored values through', async () => {
    const { storage } = createHandlerDeps();
    expect(await storage.get('preset:active')).toBeUndefined();
    await storage.set('preset:active', { a: 1 });
    expect(await storage.get('preset:active')).toEqual({ a: 1 });
    expect(kvs.set).toHaveBeenCalledWith('preset:active', { a: 1 });
    await storage.set('drift-review:S1', { a: 1 });
    await storage.delete('drift-review:S1');
    expect(kvs.delete).toHaveBeenCalledWith('drift-review:S1');
    expect(await storage.get('drift-review:S1')).toBeUndefined();
  });

  it('uses null-returning lookups and publishes the report through Confluence', async () => {
    const { clients, ids, clock } = createHandlerDeps();
    expect(await clients.getAssetStatus('A')).toBeNull();
    expect(await clients.getSopMetadata('S')).toBeNull();
    expect(await clients.getTwgLinks('A')).toBeNull();
    const published = await clients.publishDailyReport({ auditDateIso: '2026-12-21', reportMarkdown: 'x' });
    expect(published).toEqual({ pageId: 'page-1', url: 'https://acme.atlassian.net/wiki/spaces/SAFERANGE/pages/1' });
    expect(ids.nextId('p')).toBe('p-1');
    expect(ids.nextId('p')).toBe('p-2');
    expect(clock.nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });
});

describe('shiftWorkflowValidator', () => {
  it('maps the C4 decision to { result, errorMessage } for a stored shift', async () => {
    await seedActivePreset();
    const response = await shiftWorkflowValidator({ shiftId: SHIFT_ID });
    expect(typeof response.result).toBe('boolean');
    expect(response.result).toBe(response.errorMessage === '');
  });

  it('also reads the shift id from event.issue.key', async () => {
    await seedActivePreset();
    const viaIssue = await shiftWorkflowValidator({ issue: { key: SHIFT_ID } });
    const direct = await shiftWorkflowValidator({ shiftId: SHIFT_ID });
    expect(viaIssue).toEqual(direct);
  });

  it('blocks a transition whose SOP revision is stale, listing the reasons joined by "; "', async () => {
    await seedActivePreset();
    const sop = store.get(sopFallbackKey(preset.activeShift.sopId)) as Record<string, unknown>;
    store.set(sopFallbackKey(preset.activeShift.sopId), { ...sop, revision: 'REV-NEWER-THAN-SHIFT' });
    const response = await shiftWorkflowValidator({ shiftId: SHIFT_ID });
    expect(response.result).toBe(false);
    expect(response.errorMessage.length).toBeGreaterThan(0);
  });

  it('fails closed when the shift does not exist', async () => {
    await seedActivePreset();
    const response = await shiftWorkflowValidator({ shiftId: 'NO-SUCH-SHIFT' });
    expect(response.result).toBe(false);
    expect(response.errorMessage).toContain('SHIFT_NOT_FOUND');
  });

  it('fails closed on an event without a shift id', async () => {
    const response = await shiftWorkflowValidator({});
    expect(response.result).toBe(false);
    expect(response.errorMessage).toContain('PAYLOAD_INVALID');
  });

  it('fails closed when Forge Storage is down', async () => {
    vi.mocked(kvs.get).mockRejectedValueOnce(new Error('kvs unavailable'));
    const response = await shiftWorkflowValidator({ shiftId: SHIFT_ID });
    expect(response.result).toBe(false);
    expect(response.errorMessage).toContain('STORAGE_FAILED');
  });
});

describe('Rovo actions', () => {
  it('rovoRunReadinessCheck returns a ReadinessReport that still needs a human', async () => {
    await seedActivePreset();
    const report = await rovoRunReadinessCheck({ shiftId: SHIFT_ID, assetId: ASSET_ID });
    expect(report).toMatchObject({ shiftId: SHIFT_ID, humanActionRequired: true });
    expect(store.has(`readiness:${SHIFT_ID}`)).toBe(true);
  });

  it('defaults shiftId and assetId from the active preset when Rovo omits them', async () => {
    await seedActivePreset();
    const report = await rovoRunReadinessCheck({});
    expect(report).toMatchObject({ shiftId: SHIFT_ID });
  });

  it('rovoGetDriftHistory returns the C1 assessment for the given or default asset', async () => {
    await seedActivePreset();
    const given = await rovoGetDriftHistory({ assetId: ASSET_ID });
    const defaulted = await rovoGetDriftHistory({});
    expect(given).toMatchObject({ assetId: ASSET_ID });
    expect(defaulted).toEqual(given);
  });

  it('resolves a spoken batch name ("Run 107") to the active shiftId and returns the real ReadinessReport', async () => {
    await seedActivePreset();
    const byName = await rovoRunReadinessCheck({ shiftId: 'run 107', assetId: 'Water Distillation Trainer' });
    const byId = await rovoRunReadinessCheck({ shiftId: SHIFT_ID, assetId: ASSET_ID });
    expect(byName).toMatchObject({ shiftId: SHIFT_ID, humanActionRequired: true });
    expect({ ...byName, evaluatedAtIso: '' }).toEqual({ ...byId, evaluatedAtIso: '' });
  });

  it('resolves an asset display name to its assetId for rovoGetDriftHistory', async () => {
    await seedActivePreset();
    const byName = await rovoGetDriftHistory({ assetId: 'Water Distillation Trainer' });
    expect(byName).toMatchObject({ assetId: ASSET_ID });
    expect(byName).toEqual(await rovoGetDriftHistory({ assetId: ASSET_ID }));
  });

  it('does not silently fall back for an unrecognized shiftId', async () => {
    await seedActivePreset();
    await expect(rovoRunReadinessCheck({ shiftId: 'NON-EXISTENT-999' })).rejects.toMatchObject({ code: 'SHIFT_NOT_FOUND' });
  });

  it('passes an unmatched or ambiguous asset name through unchanged', async () => {
    await seedActivePreset();
    const unknown = await rovoGetDriftHistory({ assetId: 'No Such Asset' });
    expect(unknown).not.toMatchObject({ assetId: ASSET_ID });
    expect(unknown).toMatchObject({ assetId: 'No Such Asset' });
  });

  it('rejects a non-object Rovo payload via the C8 handler', async () => {
    await expect(rovoGetDriftHistory('nope')).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
  });

  it('rejects when defaults are needed but no preset is active', async () => {
    await expect(rovoGetDriftHistory({})).rejects.toMatchObject({ code: 'PRESET_NOT_FOUND' });
  });
});

describe('heartbeatTrigger', () => {
  it('delegates to scheduledHeartbeatAudit: appends the heartbeat history and reports the published page id', async () => {
    await seedActivePreset();
    const outcome = await heartbeatTrigger();
    expect(outcome.publishedPageId).toBe('page-1');
    expect(store.has(`heartbeats:${ASSET_ID}`)).toBe(true);
  });

  it('rejects with PRESET_NOT_FOUND when no preset is active', async () => {
    await expect(heartbeatTrigger()).rejects.toMatchObject({ code: 'PRESET_NOT_FOUND' });
  });

  it('writes shift keys only through the mocked KVS', async () => {
    await seedActivePreset();
    expect(store.has(shiftKey(SHIFT_ID))).toBe(true);
    expect(vi.mocked(kvs.set)).toHaveBeenCalled();
  });
});

describe('live clock on a later UTC day (date alignment, spike isolation, clean baseline)', () => {
  type StepView = { stepId: string; scheduledAtIso: string; completedAtIso: string | null; sensorValue: number | null };
  type StateView = { preset: { sop: { latestApprovedVersion: string }; activeShift: { shiftId: string; sopVersionUsed: string; steps: StepView[] } } };
  const LIVE_NOW = '2026-12-23T10:00:00Z';
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(LIVE_NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('loadDemoPreset moves the active shift onto today UTC date', async () => {
    const state = (await definition('loadDemoPreset')({ payload: { presetId: 'chemical' } })) as StateView;
    expect(state.preset.activeShift.steps.every((s) => s.scheduledAtIso.startsWith('2026-12-23'))).toBe(true);
  });
  it('a SENSOR_SPIKE signs the step on its deadline instead of creating lateness', async () => {
    const loaded = (await definition('loadDemoPreset')({ payload: { presetId: 'chemical' } })) as StateView;
    const { shiftId, steps } = loaded.preset.activeShift;
    const target = steps[1] as StepView;
    const event = { type: 'SENSOR_SPIKE', shiftId, assetId: ASSET_ID, payload: { stepId: target.stepId, sensorValue: 96.5 } };
    const next = (await definition('injectSimulatedEvent')({ payload: { event } })) as StateView;
    const step = next.preset.activeShift.steps.find((s) => s.stepId === target.stepId);
    expect(step?.sensorValue).toBe(96.5);
    expect(step?.completedAtIso).toBe(step?.scheduledAtIso);
  });
  it('loadCleanBaseline matches the SOP version and signs every step on time ahead of the live clock', async () => {
    const state = (await definition('loadCleanBaseline')({})) as StateView;
    const { activeShift, sop } = state.preset;
    expect(activeShift.sopVersionUsed).toBe(sop.latestApprovedVersion);
    const nowMs = Date.parse(LIVE_NOW);
    for (const step of activeShift.steps) {
      expect(Date.parse(step.scheduledAtIso)).toBeGreaterThan(nowMs);
      expect(Date.parse(step.completedAtIso ?? '')).toBeLessThanOrEqual(Date.parse(step.scheduledAtIso));
    }
  });
});
describe('live sensor spike and supervisor drift sign-off through the Forge handler', () => {
  type Report = { status: string; checks: { code: string; status: string; summary: string }[] };
  type StateView = { preset: { activeShift: { shiftId: string; assetId: string; steps: { stepId: string }[] } } };
  const LIVE_NOW = '2026-12-23T10:00:00Z';
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(LIVE_NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const drift = (report: Report) => report.checks.find((c) => c.code === 'DRIFT');
  it('a 96.5 spike on a clean baseline turns the Readiness Check to HOLD, re-logging 22.5 returns it to PASS, and the drift review is refused while the breach is live', async () => {
    const base = (await definition('loadCleanBaseline')({})) as StateView;
    const { shiftId, assetId, steps } = base.preset.activeShift;
    const stepId = steps[1]?.stepId ?? '';
    const check = async () => (await definition('runReadinessCheck')({ payload: { shiftId, assetId } })) as Report;
    expect((await check()).status).toBe('PASS');
    const event = { type: 'SENSOR_SPIKE', shiftId, assetId, payload: { stepId, sensorValue: 96.5 } };
    await definition('injectSimulatedEvent')({ payload: { event } });
    const held = await check();
    expect(held.status).toBe('HOLD');
    expect(drift(held)?.status).toBe('FAIL');
    expect(drift(held)?.summary).toContain(`Live sensor breach: step ${stepId} reading 96.5 exceeds safe limit`);
    await expect(definition('acknowledgeDriftHold')({ payload: { shiftId, reviewerId: 'sup-1', reviewerRoles: ['SAFETY_OFFICER'], reason: 'Looked at it, seems fine' } })).rejects.toMatchObject({ code: 'LIVE_SENSOR_BREACH' });
    await definition('logStepCheck')({ payload: { shiftId, stepId, operatorId: 'op-9', sensorValue: 22.5 } });
    const cleared = await check();
    expect(cleared.status).toBe('PASS');
    expect(drift(cleared)?.status).toBe('PASS');
  });
  it('acknowledgeDriftHold validates its payload', async () => {
    await definition('loadCleanBaseline')({});
    await expect(definition('acknowledgeDriftHold')({ payload: { shiftId: 'x', reviewerId: ' ', reviewerRoles: ['SAFETY_OFFICER'], reason: 'long enough reason' } })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
    await expect(definition('acknowledgeDriftHold')({ payload: { shiftId: 'x', reviewerId: 'sup', reviewerRoles: ['SAFETY_OFFICER'], reason: 'short' } })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
  });
});

describe('custom plant resolvers through the Forge handler', () => {
  const input = {
    facilityName: 'Cold Storage Ammonia Plant',
    batchName: 'Freezer Hall Evening Shift',
    assetId: 'AMM-COMP-02',
    assetName: 'Ammonia Compressor 02',
    sensorName: 'Discharge pressure (psi)',
    sensorUpperLimit: 250,
    sopId: 'AMM-SOP-01',
    sopTitle: 'Ammonia Compressor Shift Check',
    sopVersionUsed: 'v1.0',
    sopLatestVersion: 'v1.0',
    baselineMode: 'CLEAN',
    steps: [
      { stepId: 'S1', title: 'Confirm compressor ID', dueOffsetMinutes: 60 },
      { stepId: 'S2', title: 'Record discharge pressure', dueOffsetMinutes: 120 },
    ],
  };
  it('saves, switches to chemical and back without losing the custom plant, and never stores null', async () => {
    await expect(definition('loadCustomScenario')({})).rejects.toMatchObject({ code: 'CUSTOM_NOT_FOUND' });
    await expect(definition('saveCustomScenario')({ payload: { ...input, assetId: 'bad id' } })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
    const saved = (await definition('saveCustomScenario')({ payload: input })) as { isCustomActive: boolean; preset: { activeShift: { shiftId: string } } };
    expect(saved).toMatchObject({ isCustomActive: true, preset: { activeShift: { shiftId: 'AMM-COMP-02-01' } } });
    const report = (await definition('runReadinessCheck')({ payload: { shiftId: 'AMM-COMP-02-01', assetId: 'AMM-COMP-02' } })) as { status: string };
    expect(report.status).toBe('PASS');
    const chem = (await definition('loadDemoPreset')({ payload: { presetId: 'chemical' } })) as { isCustomActive: boolean; hasCustomScenario: boolean };
    expect(chem).toMatchObject({ isCustomActive: false, hasCustomScenario: true });
    expect(store.has('preset:custom')).toBe(true);
    const back = (await definition('loadCustomScenario')({})) as { isCustomActive: boolean; customStepTitles: Record<string, string> };
    expect(back).toMatchObject({ isCustomActive: true, customStepTitles: { S1: 'Confirm compressor ID' } });
    for (const [, value] of vi.mocked(kvs.set).mock.calls) expect(value ?? null).not.toBeNull();
  });
});

describe('Rovo stage-custom-draft handler', () => {
  const flat = { facilityName: 'Riverside Boiler House', assetName: 'Boiler 3', assetId: 'boiler-3', sensorName: 'Steam pressure (bar)', sensorUpperLimit: 12, sopId: 'sop-boiler-01', sopTitle: 'Boiler Round Checks', step1Title: 'Check water level glass', step2Title: 'Record steam pressure' };
  it('rovoStageCustomDraft stages only custom:draft; getStagedDraft and dismissStagedDraft resolvers read and delete it', async () => {
    await seedActivePreset();
    const activeBefore = structuredClone(store.get('preset:active'));
    const out = (await rovoStageCustomDraft(flat)) as { staged: boolean; summary: string };
    expect(out.staged).toBe(true);
    expect(out.summary).toContain('Approve & Load');
    expect(store.get('preset:active')).toEqual(activeBefore);
    expect(store.has('preset:custom')).toBe(false);
    expect(store.get('custom:draft')).toMatchObject({ source: 'ROVO', draft: { assetId: 'BOILER-3' } });
    await expect(definition('getStagedDraft')({})).resolves.toMatchObject({ source: 'ROVO', draft: { sopId: 'SOP-BOILER-01' } });
    expect(((await definition('getDashboardState')({})) as { stagedDraft?: unknown }).stagedDraft).toBeDefined();
    await expect(definition('dismissStagedDraft')({})).resolves.toEqual({ cleared: true });
    expect(store.has('custom:draft')).toBe(false);
    await expect(definition('getStagedDraft')({})).resolves.toBeNull();
    for (const [, value] of vi.mocked(kvs.set).mock.calls) expect(value ?? null).not.toBeNull();
  });
  it('rejects an incomplete draft loudly and never writes custom:draft', async () => {
    await expect(rovoStageCustomDraft({ ...flat, step2Title: undefined })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
    await expect(rovoStageCustomDraft({ ...flat, assetId: 'NUC-BENCH-01' })).rejects.toMatchObject({ code: 'CUSTOM_ID_RESERVED' });
    expect(store.has('custom:draft')).toBe(false);
  });
});

describe('Rovo log-shift-observation and clearEquipmentHold through the Forge entrypoint', () => {
  const note = 'Operator reported at the floor';
  const statusOfLayer = async (code: string): Promise<string | undefined> => {
    const report = (await definition('runReadinessCheck')({ payload: { shiftId: SHIFT_ID, assetId: ASSET_ID } })) as { checks: { code: string; status: string }[] };
    return report.checks.find((c) => c.code === code)?.status;
  };

  it('exports rovoLogShiftObservation and registers clearEquipmentHold', () => {
    expect(typeof rovoLogShiftObservation).toBe('function');
    expect(typeof definition('clearEquipmentHold')).toBe('function');
  });

  it('records each of the four observation types on the active shift and the Readiness Check shows HOLD', async () => {
    for (const observationType of ['SENSOR_READING', 'LATE_CHECK', 'SOP_UPDATE', 'EQUIPMENT_HOLD']) {
      store.clear();
      await seedActivePreset();
      await definition('loadCleanBaseline')({});
      const out = (await rovoLogShiftObservation({ observationType, note })) as { recorded: boolean; readinessStatus: string; shiftId: string; assetId: string; summary: string };
      expect(out).toMatchObject({ recorded: true, observationType, readinessStatus: 'HOLD', shiftId: SHIFT_ID, assetId: ASSET_ID });
      expect(out.summary).toContain('Run Readiness Check');
      const report = (await definition('runReadinessCheck')({ payload: { shiftId: SHIFT_ID, assetId: ASSET_ID } })) as { status: string };
      expect(report.status).toBe('HOLD');
    }
  });

  it('rovoLogShiftObservation rejects an invalid payload and a missing active preset, and never writes null', async () => {
    await expect(rovoLogShiftObservation({ observationType: 'LATE_CHECK', note: 'no' })).rejects.toMatchObject({ code: 'PAYLOAD_INVALID' });
    await expect(rovoLogShiftObservation({ observationType: 'LATE_CHECK', note })).rejects.toMatchObject({ code: 'PRESET_NOT_FOUND' });
    await seedActivePreset();
    await rovoLogShiftObservation({ observationType: 'EQUIPMENT_HOLD', note });
    for (const [, value] of vi.mocked(kvs.set).mock.calls) expect(value ?? null).not.toBeNull();
  });

  it('clearEquipmentHold resolver blocks a non-Safety-Officer and restores OPERATIONAL / PASS for a Safety Officer', async () => {
    await seedActivePreset();
    await definition('loadCleanBaseline')({});
    await rovoLogShiftObservation({ observationType: 'EQUIPMENT_HOLD', note });
    expect(await statusOfLayer('ASSET')).toBe('FAIL');
    const base = { shiftId: SHIFT_ID, assetId: ASSET_ID, reviewerId: 'op-1', reason: 'Seal replaced and pressure tested' };
    await expect(definition('clearEquipmentHold')({ payload: { ...base, reviewerRoles: ['LINE_OPERATOR'] } })).rejects.toMatchObject({ code: 'ROLE_REQUIRED' });
    expect(await statusOfLayer('ASSET')).toBe('FAIL');
    await expect(definition('clearEquipmentHold')({ payload: { ...base, reviewerRoles: ['SAFETY_OFFICER'], actorMode: 'DEMO_ACTOR' } })).resolves.toMatchObject({ status: 'PASS' });
    expect((store.get(`asset:${ASSET_ID}`) as { operationalState: string }).operationalState).toBe('OPERATIONAL');
  });
});

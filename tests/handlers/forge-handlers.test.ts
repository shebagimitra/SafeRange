// C8 Forge Handlers & Rovo Actions tests (read-only, written before src/handlers/* exists).
// Derived from build guide section 6 (C8), static/dashboard/src/types.ts (ResolverMap), and src/shared/atlassian-clients.ts.
// Assumed handler signatures: every handler is `(deps: HandlerDeps, payload?: unknown) => Promise<...>`.
// Assumed error contract: SafeRangeError('C8', step, code, ...) with steps/codes asserted via expectC8 callers below:
//   validate-payload/PAYLOAD_INVALID, load-shift/SHIFT_NOT_FOUND, load-asset/ASSET_NOT_FOUND, load-asset|load-sop|load-twg/UPSTREAM_FAILED,
//   load-preset/PRESET_NOT_FOUND, load-preset/UPSTREAM_FAILED, log-step/STEP_NOT_FOUND, publish-report/UPSTREAM_FAILED.
import { describe, expect, it, vi } from 'vitest';
import { assessDrift } from '../../src/components/drift-detector/index';
import { evaluateReadiness } from '../../src/components/readiness-engine/index';
import { applySimulatedEvent, parseIndustryPreset } from '../../src/components/seed-sandbox/index';
import { verifySopRevision } from '../../src/components/sop-verifier/index';
import { approveWaiverRequest, createWaiverRequest } from '../../src/components/waiver-manager/index';
import { validateShiftTransition } from '../../src/components/workflow-validator/index';
import { HeartbeatRecordSchema, type HeartbeatRecord } from '../../src/contracts/heartbeat';
import { ReadinessReportSchema } from '../../src/contracts/readiness';
import { IndustryPresetSchema, type IndustryPreset, type SimulatedEvent } from '../../src/contracts/sandbox';
import { ShiftRecordSchema, type ShiftRecord } from '../../src/contracts/shift';
import { WaiverRecordSchema, type WaiverRecord } from '../../src/contracts/waiver';
import { getDriftHistory, runReadinessCheck as rovoRunReadinessCheck } from '../../src/handlers/rovo';
import {
  acknowledgeDriftHold,
  acknowledgeLatestSop,
  approveWaiver,
  checkWorkflowGate,
  clearEquipmentHold,
  dismissStagedDraft,
  getDashboardState,
  getStagedDraft,
  injectSimulatedEvent,
  loadCleanBaseline,
  loadCustomScenario,
  loadDemoPreset,
  logShiftObservation,
  logStepCheck,
  requestWaiver,
  runReadinessCheck,
  saveCustomScenario,
  stageCustomDraft,
  triggerHeartbeatAudit,
} from '../../src/handlers/resolvers';
import { scheduledHeartbeatAudit } from '../../src/handlers/trigger';
import { workflowValidator } from '../../src/handlers/validator';
import {
  assetFallbackKey,
  heartbeatsKey,
  presetActiveKey,
  readinessKey,
  shiftKey,
  sopFallbackKey,
  twgFallbackKey,
  waiversKey,
  type AtlassianClients,
  type HandlerDeps,
  type StorageKey,
} from '../../src/shared/atlassian-clients';
import { SafeRangeError } from '../../src/shared/errors';
import { createSeedLoader } from '../../src/seed/normalize';
import chemicalSeed from '../../seed/chemical.json';
import nuclearSeed from '../../seed/nuclear.json';
import explosivesSeed from '../../seed/explosives.json';
import presetFixture from '../fixtures/preset.fixture.json';
import eventsFixture from '../fixtures/simulated-events.fixture.json';
import waiverFixture from '../fixtures/waiver.fixture.json';

const NOW = '2026-12-20T08:00:00Z';
const NEW_AUDIT_NOW = '2026-12-21T23:59:00Z';
const AUDIT_DATE = '2026-12-21';

const preset: IndustryPreset = IndustryPresetSchema.parse(presetFixture);
const shift: ShiftRecord = ShiftRecordSchema.parse(preset.activeShift);
const asset = preset.assets.find((candidate) => candidate.assetId === shift.assetId);
if (asset === undefined) {
  throw new Error('fixture preset has no asset for its active shift');
}
const waiver: WaiverRecord = WaiverRecordSchema.parse(waiverFixture);
const SHIFT_ID = shift.shiftId;
const ASSET_ID = shift.assetId;

function eventOfType(type: SimulatedEvent['type']): unknown {
  const found = (eventsFixture as Array<Record<string, unknown>>).find((candidate) => candidate['type'] === type);
  if (found === undefined) {
    throw new Error(`missing fixture event ${type}`);
  }
  return structuredClone(found);
}

/** Asserts a rejected promise is SafeRangeError('C8', step, code). */
async function expectC8(promise: Promise<unknown>, step: string, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(SafeRangeError);
  await expect(promise).rejects.toThrow(new RegExp(`^\\[C8:${step}\\] ${code}:`));
}

interface Env {
  deps: HandlerDeps;
  store: Map<StorageKey, unknown>;
  setSpy: ReturnType<typeof vi.fn>;
  deleteSpy: ReturnType<typeof vi.fn>;
  clients: { [K in keyof AtlassianClients]: ReturnType<typeof vi.fn> };
}

/** Fully populated offline environment: storage seeded as after loadDemoPreset, clients return fixture data. */
function makeEnv(options: { seedStorage?: boolean; clients?: Partial<AtlassianClients>; nowIso?: string } = {}): Env {
  const store = new Map<StorageKey, unknown>();
  if (options.seedStorage !== false) {
    store.set(presetActiveKey(), structuredClone(preset));
    store.set(shiftKey(SHIFT_ID), structuredClone(shift));
    store.set(heartbeatsKey(ASSET_ID), structuredClone(preset.heartbeats));
    store.set(waiversKey(SHIFT_ID), [structuredClone(waiver)]);
  }
  const setSpy = vi.fn((key: StorageKey, value: unknown): Promise<void> => {
    if (value === null || value === undefined) throw new TypeError(`refusing to store ${String(value)} at ${key}`);
    store.set(key, structuredClone(value));
    return Promise.resolve();
  });
  const deleteSpy = vi.fn((key: StorageKey): Promise<void> => {
    store.delete(key);
    return Promise.resolve();
  });
  const clients = {
    getAssetStatus: vi.fn((): Promise<typeof asset | null> => Promise.resolve(structuredClone(asset ?? null))),
    getSopMetadata: vi.fn(() => Promise.resolve(structuredClone(preset.sop))),
    getTwgLinks: vi.fn(() => Promise.resolve(structuredClone(preset.twgLinks))),
    publishDailyReport: vi.fn(() => Promise.resolve({ pageId: 'FIXTURE:page-1', url: 'FIXTURE:https://example.atlassian.net/wiki/page-1' })),
    ...options.clients,
  } as Env['clients'];
  const deps: HandlerDeps = {
    storage: { get: (key) => Promise.resolve(structuredClone(store.get(key))), set: setSpy, delete: deleteSpy },
    clients: clients as unknown as AtlassianClients,
    clock: { nowIso: () => options.nowIso ?? NOW },
    ids: { nextId: (prefix) => `${prefix}-1` },
    seeds: { loadPreset: vi.fn((presetId: string) => Promise.resolve(presetId === 'chemical' ? structuredClone(presetFixture) : undefined)) },
  };
  return { deps, store, setSpy, deleteSpy, clients };
}

/** Today's live heartbeat the handler synthesizes from the fixture shift (step-1 signed 10 min late at 72.5, step-2 overdue and unsigned); it replaces the stored same-date entry. */
const liveFixtureBeat: HeartbeatRecord = HeartbeatRecordSchema.parse({
  dateIso: '2026-12-20',
  shiftId: SHIFT_ID,
  assetId: ASSET_ID,
  lateMinutes: 10,
  missingStepIds: ['step-2'],
  maxSensorReading: 72.5,
  sensorUpperLimit: 100,
  activeWaiverCount: 0,
  auditStatus: 'EXCEPTION',
});
/** What C1-C4 must produce for the fixture inputs; handlers have to match it exactly (zero logic in C8). */
function expectedReadiness(): unknown {
  return evaluateReadiness({
    shiftId: SHIFT_ID,
    asset,
    sopCheck: verifySopRevision(shift, preset.sop),
    drift: assessDrift(ASSET_ID, [...preset.heartbeats.filter((beat) => beat.dateIso !== '2026-12-20'), liveFixtureBeat]),
    twgLinks: preset.twgLinks,
    nowIso: NOW,
  });
}

describe('resolvers.runReadinessCheck', () => {
  it('returns exactly what C1/C2/C3 compute for the stored shift and client data, and persists it as lastReadiness', async () => {
    const env = makeEnv();
    const report = await runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID });
    expect(ReadinessReportSchema.parse(report)).toEqual(expectedReadiness());
    expect(report.humanActionRequired).toBe(true);
    expect(env.store.get(readinessKey(SHIFT_ID))).toEqual(report);
  });

  it('uses the Forge Storage fallback registry only when the client reports no record', async () => {
    const env = makeEnv({
      clients: { getAssetStatus: vi.fn(() => Promise.resolve(null)), getSopMetadata: vi.fn(() => Promise.resolve(null)), getTwgLinks: vi.fn(() => Promise.resolve(null)) },
    });
    env.store.set(assetFallbackKey(ASSET_ID), structuredClone(asset));
    env.store.set(sopFallbackKey(shift.sopId), structuredClone(preset.sop));
    env.store.set(twgFallbackKey(ASSET_ID), structuredClone(preset.twgLinks));
    await expect(runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID })).resolves.toEqual(expectedReadiness());
  });

  it('throws SHIFT_NOT_FOUND when the shift is missing from storage', async () => {
    const env = makeEnv({ seedStorage: false });
    await expectC8(runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-shift', 'SHIFT_NOT_FOUND');
  });

  it('throws ASSET_NOT_FOUND when neither the client nor the fallback registry knows the asset', async () => {
    const env = makeEnv({ clients: { getAssetStatus: vi.fn(() => Promise.resolve(null)) } });
    await expectC8(runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-asset', 'ASSET_NOT_FOUND');
  });

  it('surfaces an asset lookup 500 as UPSTREAM_FAILED and does not fall back to stored or fake data', async () => {
    const env = makeEnv({ clients: { getAssetStatus: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    env.store.set(assetFallbackKey(ASSET_ID), structuredClone(asset));
    await expectC8(runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-asset', 'UPSTREAM_FAILED');
    expect(env.store.has(readinessKey(SHIFT_ID))).toBe(false);
  });

  it('surfaces SOP and Teamwork Graph 500s as UPSTREAM_FAILED', async () => {
    const sopDown = makeEnv({ clients: { getSopMetadata: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    await expectC8(runReadinessCheck(sopDown.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-sop', 'UPSTREAM_FAILED');
    const twgDown = makeEnv({ clients: { getTwgLinks: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    await expectC8(runReadinessCheck(twgDown.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-twg', 'UPSTREAM_FAILED');
  });

  it.each([
    ['undefined payload', undefined],
    ['empty shiftId', { shiftId: '', assetId: ASSET_ID }],
    ['missing assetId', { shiftId: SHIFT_ID }],
    ['non-string assetId', { shiftId: SHIFT_ID, assetId: 7 }],
    ['unknown extra key', { shiftId: SHIFT_ID, assetId: ASSET_ID, force: true }],
  ])('rejects an invalid payload at the boundary: %s', async (_label, payload) => {
    const env = makeEnv();
    await expectC8(runReadinessCheck(env.deps, payload), 'validate-payload', 'PAYLOAD_INVALID');
    expect(env.clients.getAssetStatus).not.toHaveBeenCalled();
  });
});

describe('rovo.runReadinessCheck', () => {
  it('runs the same orchestration as the dashboard resolver and yields the identical report', async () => {
    const dashboardEnv = makeEnv();
    const rovoEnv = makeEnv();
    const payload = { shiftId: SHIFT_ID, assetId: ASSET_ID };
    const fromDashboard = await runReadinessCheck(dashboardEnv.deps, payload);
    const fromRovo = await rovoRunReadinessCheck(rovoEnv.deps, payload);
    expect(fromRovo).toEqual(fromDashboard);
    for (const name of ['getAssetStatus', 'getSopMetadata', 'getTwgLinks'] as const) {
      expect(rovoEnv.clients[name].mock.calls).toEqual(dashboardEnv.clients[name].mock.calls);
    }
    expect(rovoEnv.store.get(readinessKey(SHIFT_ID))).toEqual(dashboardEnv.store.get(readinessKey(SHIFT_ID)));
  });

  it('fails exactly like the resolver for a missing shift, an upstream 500, and an invalid payload', async () => {
    await expectC8(rovoRunReadinessCheck(makeEnv({ seedStorage: false }).deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-shift', 'SHIFT_NOT_FOUND');
    const down = makeEnv({ clients: { getAssetStatus: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    await expectC8(rovoRunReadinessCheck(down.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID }), 'load-asset', 'UPSTREAM_FAILED');
    await expectC8(rovoRunReadinessCheck(makeEnv().deps, { shiftId: '' }), 'validate-payload', 'PAYLOAD_INVALID');
  });
});

describe('rovo.getDriftHistory', () => {
  it('returns the C1 assessment of the stored heartbeats:<assetId> history', async () => {
    const env = makeEnv();
    await expect(getDriftHistory(env.deps, { assetId: ASSET_ID })).resolves.toEqual(assessDrift(ASSET_ID, preset.heartbeats));
  });

  it('treats an absent history as empty (C2 reports insufficient history) and rejects an invalid payload', async () => {
    const env = makeEnv({ seedStorage: false });
    await expect(getDriftHistory(env.deps, { assetId: ASSET_ID })).resolves.toEqual(assessDrift(ASSET_ID, []));
    await expectC8(getDriftHistory(env.deps, {}), 'validate-payload', 'PAYLOAD_INVALID');
  });
});

describe('resolvers.getDashboardState', () => {
  it('returns the active preset with lastReadiness null before any check', async () => {
    const env = makeEnv();
    await expect(getDashboardState(env.deps)).resolves.toEqual({ preset, lastReadiness: null, waivers: [waiver] });
  });

  it('returns the stored lastReadiness after a check', async () => {
    const env = makeEnv();
    const report = await runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID });
    await expect(getDashboardState(env.deps)).resolves.toEqual({ preset, lastReadiness: report, waivers: [waiver] });
  });

  it('throws PRESET_NOT_FOUND when no preset is active (no empty default state)', async () => {
    await expectC8(getDashboardState(makeEnv({ seedStorage: false }).deps), 'load-preset', 'PRESET_NOT_FOUND');
  });
});

describe('resolvers.logStepCheck', () => {
  const payload = { shiftId: SHIFT_ID, stepId: 'step-2', operatorId: 'FIXTURE:op-2', sensorValue: 55.5 };

  it('completes the step using the injected clock and persists the updated shift', async () => {
    const env = makeEnv();
    const updated = await logStepCheck(env.deps, payload);
    const step = updated.steps.find((candidate) => candidate.stepId === 'step-2');
    expect(step).toMatchObject({ completedAtIso: NOW, operatorId: 'FIXTURE:op-2', sensorValue: 55.5 });
    expect(updated.steps.find((candidate) => candidate.stepId === 'step-1')).toEqual(shift.steps.find((candidate) => candidate.stepId === 'step-1'));
    expect(ShiftRecordSchema.parse(env.store.get(shiftKey(SHIFT_ID)))).toEqual(updated);
  });

  it('is reflected by getDashboardState: the step is completed in the returned activeShift', async () => {
    const env = makeEnv();
    await logStepCheck(env.deps, payload);
    const state = await getDashboardState(env.deps);
    const step = state.preset.activeShift.steps.find((candidate) => candidate.stepId === 'step-2');
    expect(step).toMatchObject({ completedAtIso: NOW, operatorId: 'FIXTURE:op-2', sensorValue: 55.5 });
  });  it('throws SHIFT_NOT_FOUND, STEP_NOT_FOUND and PAYLOAD_INVALID loudly', async () => {
    await expectC8(logStepCheck(makeEnv({ seedStorage: false }).deps, payload), 'load-shift', 'SHIFT_NOT_FOUND');
    await expectC8(logStepCheck(makeEnv().deps, { ...payload, stepId: 'step-999' }), 'log-step', 'STEP_NOT_FOUND');
    await expectC8(logStepCheck(makeEnv().deps, { shiftId: SHIFT_ID, stepId: 'step-2' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logStepCheck(makeEnv().deps, { ...payload, sensorValue: 'hot' }), 'validate-payload', 'PAYLOAD_INVALID');
  });
});

describe('resolvers.acknowledgeLatestSop', () => {
  it('records the latest approved SOP version on the stored shift and the active preset, and C2 then reports no gap', async () => {
    const env = makeEnv();
    expect(verifySopRevision(shift, preset.sop).revisionGapDetected).toBe(true);
    const state = await acknowledgeLatestSop(env.deps, { shiftId: SHIFT_ID });
    expect(state.preset.activeShift.sopVersionUsed).toBe(preset.sop.latestApprovedVersion);
    const stored = ShiftRecordSchema.parse(env.store.get(shiftKey(SHIFT_ID)));
    expect(stored).toEqual({ ...shift, sopVersionUsed: preset.sop.latestApprovedVersion });
    expect((env.store.get(presetActiveKey()) as IndustryPreset).activeShift.sopVersionUsed).toBe(preset.sop.latestApprovedVersion);
    const report = await runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID });
    expect(report.checks.find((check) => check.code === 'SOP')?.status).toBe('PASS');
  });
  it('does not touch steps or waivers; C4 stops blocking only because C2 now verifies the adopted version', async () => {
    const env = makeEnv();
    const gateBefore = await checkWorkflowGate(env.deps, { shiftId: SHIFT_ID });
    await acknowledgeLatestSop(env.deps, { shiftId: SHIFT_ID });
    const stored = ShiftRecordSchema.parse(env.store.get(shiftKey(SHIFT_ID)));
    expect(stored.steps).toEqual(shift.steps);
    expect(env.store.get(waiversKey(SHIFT_ID))).toEqual([waiver]);
    // C4 itself is unchanged: it only stops blocking because C2 now verifies the adopted version; steps and waivers are as before.
    expect(gateBefore.allowed).toBe(false);
    expect(gateBefore.blockingReasons.join(' ')).toMatch(/SOP|revision|version/i);
    const gateAfter = await checkWorkflowGate(env.deps, { shiftId: SHIFT_ID });
    expect(gateAfter.allowed).toBe(true);
  });
  it('throws PAYLOAD_INVALID, PRESET_NOT_FOUND, SHIFT_NOT_FOUND and SOP_NOT_FOUND loudly', async () => {
    await expectC8(acknowledgeLatestSop(makeEnv().deps, {}), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(acknowledgeLatestSop(makeEnv().deps, { shiftId: SHIFT_ID, extra: 1 }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(acknowledgeLatestSop(makeEnv({ seedStorage: false }).deps, { shiftId: SHIFT_ID }), 'load-preset', 'PRESET_NOT_FOUND');
    await expectC8(acknowledgeLatestSop(makeEnv().deps, { shiftId: 'FIXTURE:missing' }), 'load-shift', 'SHIFT_NOT_FOUND');
    const noSop = makeEnv({ clients: { getSopMetadata: vi.fn(() => Promise.resolve(null)) } });
    await expectC8(acknowledgeLatestSop(noSop.deps, { shiftId: SHIFT_ID }), 'load-sop', 'SOP_NOT_FOUND');
    expect(ShiftRecordSchema.parse(noSop.store.get(shiftKey(SHIFT_ID))).sopVersionUsed).toBe(shift.sopVersionUsed);
  });
});
describe('resolvers.acknowledgeLatestSop revised deadlines (real seeds)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const cases = [
    { presetId: 'chemical', shiftId: 'CHEM-107', stepId: 'C2', before: '2026-12-21T08:30:00Z', after: '2026-12-21T08:20:00Z' },
    { presetId: 'nuclear', shiftId: 'NUC-207', stepId: 'N2', before: '2026-12-21T07:30:00Z', after: '2026-12-21T07:20:00Z' },
    { presetId: 'explosives', shiftId: 'ENG-307', stepId: 'E2', before: '2026-12-21T09:30:00Z', after: '2026-12-21T09:20:00Z' },
  ] as const;
  it.each(cases)('moves $stepId of $shiftId from $before to $after in shift:<id> and preset:active', async ({ presetId, shiftId, stepId, before, after }) => {
    const env = makeEnv({ seedStorage: false });
    Object.assign(env.deps.seeds, seeds);
    const loaded = await loadDemoPreset(env.deps, { presetId });
    env.clients.getSopMetadata.mockResolvedValue(structuredClone(loaded.preset.sop));
    expect(loaded.preset.activeShift.steps.find((step) => step.stepId === stepId)?.scheduledAtIso).toBe(before);
    const state = await acknowledgeLatestSop(env.deps, { shiftId });
    const dueOf = (record: ShiftRecord): string | undefined => record.steps.find((step) => step.stepId === stepId)?.scheduledAtIso;
    expect(dueOf(ShiftRecordSchema.parse(env.store.get(shiftKey(shiftId))))).toBe(after);
    expect(dueOf((env.store.get(presetActiveKey()) as IndustryPreset).activeShift)).toBe(after);
    expect(dueOf(state.preset.activeShift)).toBe(after);
    // Steps whose deadline did not change keep it.
    const unchanged = loaded.preset.activeShift.steps.filter((step) => step.stepId !== stepId);
    expect(state.preset.activeShift.steps.filter((step) => step.stepId !== stepId)).toEqual(unchanged);
  });
});
describe('resolvers.loadDemoPreset', () => {
  it('validates through C7, activates the preset, stores the shift, and returns DashboardState', async () => {
    const env = makeEnv({ seedStorage: false });
    const state = await loadDemoPreset(env.deps, { presetId: 'chemical' });
    expect(state).toEqual({ preset: parseIndustryPreset(structuredClone(presetFixture)), lastReadiness: null, waivers: [] });
    expect(env.store.get(presetActiveKey())).toEqual(state.preset);
    expect(env.store.get(shiftKey(SHIFT_ID))).toEqual(shift);
  });

  it('clears waivers:<shiftId> of the loaded preset so a reload starts with a clean slate', async () => {
    const env = makeEnv();
    expect(env.store.get(waiversKey(SHIFT_ID))).toEqual([waiver]);
    const state = await loadDemoPreset(env.deps, { presetId: 'chemical' });
    expect(env.store.get(waiversKey(SHIFT_ID))).toEqual([]);
    expect(state.waivers).toEqual([]);
  });
  it('seeds heartbeats:<assetId> only when empty and never overwrites existing history', async () => {
    const fresh = makeEnv({ seedStorage: false });
    await loadDemoPreset(fresh.deps, { presetId: 'chemical' });
    expect(fresh.store.get(heartbeatsKey(ASSET_ID))).toEqual(preset.heartbeats);

    const existing: HeartbeatRecord[] = [HeartbeatRecordSchema.parse({ ...preset.heartbeats[0], dateIso: '2026-11-01' })];
    const kept = makeEnv({ seedStorage: false });
    kept.store.set(heartbeatsKey(ASSET_ID), structuredClone(existing));
    await loadDemoPreset(kept.deps, { presetId: 'chemical' });
    expect(kept.store.get(heartbeatsKey(ASSET_ID))).toEqual(existing);
  });

  it('rejects an unknown presetId at the boundary and fails loudly when the seed is absent or the loader fails', async () => {
    await expectC8(loadDemoPreset(makeEnv().deps, { presetId: 'bogus' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(loadDemoPreset(makeEnv().deps, {}), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(loadDemoPreset(makeEnv().deps, { presetId: 'nuclear' }), 'load-preset', 'PRESET_NOT_FOUND');
    const broken = makeEnv();
    const deps: HandlerDeps = { ...broken.deps, seeds: { loadPreset: () => Promise.reject(new Error('disk error')) } };
    await expectC8(loadDemoPreset(deps, { presetId: 'chemical' }), 'load-preset', 'UPSTREAM_FAILED');
  });
});

describe('resolvers.injectSimulatedEvent', () => {
  it('applies the event through C7, persists preset, shift and SOP fallback, and returns DashboardState', async () => {
    const env = makeEnv();
    const event = eventOfType('SOP_VERSION_BUMP');
    const expected = applySimulatedEvent(preset, event);
    const state = await injectSimulatedEvent(env.deps, { event });
    expect(state.preset).toEqual(expected);
    expect(env.store.get(presetActiveKey())).toEqual(expected);
    expect(env.store.get(shiftKey(SHIFT_ID))).toEqual(expected.activeShift);
    expect(env.store.get(sopFallbackKey(expected.sop.sopId))).toEqual(expected.sop);
  });

  it('does not mutate the stored preset when C7 rejects the event, and propagates the C7 error', async () => {
    const env = makeEnv();
    const unknownShift = { ...(eventOfType('MISSED_CHECK') as object), shiftId: 'FIXTURE:SHIFT-UNKNOWN' };
    await expect(injectSimulatedEvent(env.deps, { event: unknownShift })).rejects.toBeInstanceOf(SafeRangeError);
    expect(env.store.get(presetActiveKey())).toEqual(preset);
  });

  it('rejects an invalid payload and a missing active preset loudly', async () => {
    await expectC8(injectSimulatedEvent(makeEnv().deps, { event: { type: 'NOPE' } }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(injectSimulatedEvent(makeEnv().deps, undefined), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(injectSimulatedEvent(makeEnv({ seedStorage: false }).deps, { event: eventOfType('MISSED_CHECK') }), 'load-preset', 'PRESET_NOT_FOUND');
  });
});

describe('trigger.scheduledHeartbeatAudit', () => {
  it('appends the C6 heartbeat to heartbeats:<assetId> keeping all prior history, then publishes the report', async () => {
    const env = makeEnv({ nowIso: NEW_AUDIT_NOW });
    const result = await scheduledHeartbeatAudit(env.deps);
    const stored = (env.store.get(heartbeatsKey(ASSET_ID)) as HeartbeatRecord[]).map((record) => HeartbeatRecordSchema.parse(record));
    expect(stored.slice(0, preset.heartbeats.length)).toEqual(preset.heartbeats);
    expect(stored).toHaveLength(preset.heartbeats.length + 1);
    expect(stored.at(-1)).toMatchObject({ dateIso: AUDIT_DATE, shiftId: SHIFT_ID, assetId: ASSET_ID, auditStatus: 'EXCEPTION', missingStepIds: ['step-2'] });
    expect(env.clients.publishDailyReport).toHaveBeenCalledTimes(1);
    const published = env.clients.publishDailyReport.mock.calls[0]?.[0] as { auditDateIso: string; reportMarkdown: string };
    expect(published.auditDateIso).toBe(AUDIT_DATE);
    expect(published.reportMarkdown).toContain('AUDIT EXCEPTION');
    expect(result).toMatchObject({ auditDateIso: AUDIT_DATE, publishedPageId: 'FIXTURE:page-1' });
  });

  it('never writes a shorter heartbeats list than what was stored, even across repeated runs', async () => {
    const env = makeEnv({ nowIso: NEW_AUDIT_NOW });
    await scheduledHeartbeatAudit(env.deps);
    await scheduledHeartbeatAudit(env.deps);
    const lengths = env.setSpy.mock.calls
      .filter(([key]) => key === heartbeatsKey(ASSET_ID))
      .map(([, value]) => (value as unknown[]).length);
    expect(lengths.length).toBeGreaterThan(0);
    expect(lengths.every((length, index) => length >= (lengths[index - 1] ?? preset.heartbeats.length))).toBe(true);
    expect(lengths.at(-1)).toBeGreaterThanOrEqual(preset.heartbeats.length + 1);
  });

  it('keeps the appended heartbeat and throws UPSTREAM_FAILED when the Confluence publish fails', async () => {
    const env = makeEnv({ nowIso: NEW_AUDIT_NOW, clients: { publishDailyReport: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    await expectC8(scheduledHeartbeatAudit(env.deps), 'publish-report', 'UPSTREAM_FAILED');
    expect(env.store.get(heartbeatsKey(ASSET_ID))).toHaveLength(preset.heartbeats.length + 1);
  });

  it('throws PRESET_NOT_FOUND or SHIFT_NOT_FOUND instead of auditing nothing, and publishes nothing', async () => {
    const noPreset = makeEnv({ seedStorage: false });
    await expectC8(scheduledHeartbeatAudit(noPreset.deps), 'load-preset', 'PRESET_NOT_FOUND');
    const noShift = makeEnv({ nowIso: NEW_AUDIT_NOW });
    noShift.store.delete(shiftKey(SHIFT_ID));
    await expectC8(scheduledHeartbeatAudit(noShift.deps), 'load-shift', 'SHIFT_NOT_FOUND');
    expect(noPreset.clients.publishDailyReport).not.toHaveBeenCalled();
    expect(noShift.clients.publishDailyReport).not.toHaveBeenCalled();
  });
});

describe('resolvers.triggerHeartbeatAudit', () => {
  it('runs the same append-and-publish path for the requested asset and returns a summary message', async () => {
    const env = makeEnv({ nowIso: NEW_AUDIT_NOW });
    const summary = await triggerHeartbeatAudit(env.deps, { assetId: ASSET_ID });
    expect(summary.message.length).toBeGreaterThan(0);
    expect(env.store.get(heartbeatsKey(ASSET_ID))).toHaveLength(preset.heartbeats.length + 1);
    expect(env.clients.publishDailyReport).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid payload and surfaces a Confluence failure loudly', async () => {
    await expectC8(triggerHeartbeatAudit(makeEnv({ nowIso: NEW_AUDIT_NOW }).deps, {}), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(triggerHeartbeatAudit(makeEnv({ nowIso: NEW_AUDIT_NOW }).deps, { assetId: 5 }), 'validate-payload', 'PAYLOAD_INVALID');
    const down = makeEnv({ nowIso: NEW_AUDIT_NOW, clients: { publishDailyReport: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    await expectC8(triggerHeartbeatAudit(down.deps, { assetId: ASSET_ID }), 'publish-report', 'UPSTREAM_FAILED');
  });
});

describe('heartbeat upsert round trip (C1 HEARTBEATS_DUPLICATE)', () => {
  it('upserts by (dateIso, shiftId): a second audit on the same date replaces in place, history never shrinks, and C1 stays clean', async () => {
    const env = makeEnv({ nowIso: NEW_AUDIT_NOW });
    await scheduledHeartbeatAudit(env.deps);
    expect(env.store.get(heartbeatsKey(ASSET_ID))).toHaveLength(preset.heartbeats.length + 1);
    await triggerHeartbeatAudit(env.deps, { assetId: ASSET_ID });
    const stored = env.store.get(heartbeatsKey(ASSET_ID)) as HeartbeatRecord[];
    expect(stored).toHaveLength(preset.heartbeats.length + 1);
    expect(stored.slice(0, preset.heartbeats.length)).toEqual(preset.heartbeats);
    const keys = stored.map((record) => `${record.dateIso}|`);
    expect(new Set(keys).size).toBe(keys.length);
    await expect(runReadinessCheck(env.deps, { shiftId: SHIFT_ID, assetId: ASSET_ID })).resolves.toBeDefined();
    await expect(getDriftHistory(env.deps, { assetId: ASSET_ID })).resolves.toBeDefined();
  });
  it('replaces an existing (dateIso, shiftId) record in place when the audit date is already stored', async () => {
    const env = makeEnv();
    await scheduledHeartbeatAudit(env.deps);
    const stored = env.store.get(heartbeatsKey(ASSET_ID)) as HeartbeatRecord[];
    expect(stored.length).toBeGreaterThanOrEqual(preset.heartbeats.length);
    const keys = stored.map((record) => `${record.dateIso}|`);
    expect(new Set(keys).size).toBe(keys.length);
    await expect(getDriftHistory(env.deps, { assetId: ASSET_ID })).resolves.toBeDefined();
  });
});
describe('validator.workflowValidator', () => {
  it('returns exactly the C4 decision for the stored shift, waivers, latest SOP and injected clock', async () => {
    const env = makeEnv();
    const expected = validateShiftTransition({ shift, latestSop: preset.sop, waivers: [waiver], nowIso: NOW });
    await expect(workflowValidator(env.deps, { shiftId: SHIFT_ID })).resolves.toEqual(expected);
  });

  it('treats an absent waivers:<shiftId> key as no waivers', async () => {
    const env = makeEnv();
    env.store.delete(waiversKey(SHIFT_ID));
    const expected = validateShiftTransition({ shift, latestSop: preset.sop, waivers: [], nowIso: NOW });
    await expect(workflowValidator(env.deps, { shiftId: SHIFT_ID })).resolves.toEqual(expected);
  });

  it('throws SHIFT_NOT_FOUND, UPSTREAM_FAILED and PAYLOAD_INVALID instead of allowing the transition', async () => {
    await expectC8(workflowValidator(makeEnv({ seedStorage: false }).deps, { shiftId: SHIFT_ID }), 'load-shift', 'SHIFT_NOT_FOUND');
    const down = makeEnv({ clients: { getSopMetadata: vi.fn(() => Promise.reject(new Error('HTTP 500'))) } });
    await expectC8(workflowValidator(down.deps, { shiftId: SHIFT_ID }), 'load-sop', 'UPSTREAM_FAILED');
    await expectC8(workflowValidator(makeEnv().deps, { shiftId: '' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(workflowValidator(makeEnv().deps, undefined), 'validate-payload', 'PAYLOAD_INVALID');
  });
});

describe('DashboardState.waivers', () => {
  it('returns stored waivers from injectSimulatedEvent and [] only when the key is absent', async () => {
    const env = makeEnv();
    await expect(injectSimulatedEvent(env.deps, { event: eventOfType('SOP_VERSION_BUMP') })).resolves.toMatchObject({ waivers: [waiver] });
    env.store.delete(waiversKey(SHIFT_ID));
    await expect(injectSimulatedEvent(env.deps, { event: eventOfType('MISSED_CHECK') })).resolves.toMatchObject({ waivers: [] });
  });
});

describe('resolvers.requestWaiver', () => {
  const payload = { shiftId: SHIFT_ID, stepId: 'step-2', reason: 'FIXTURE:Sampling port blocked, manual sample taken', requestedBy: 'FIXTURE:op-1' };

  it('creates a PENDING waiver through C5 and appends it to waivers:<shiftId>', async () => {
    const env = makeEnv();
    const created = await requestWaiver(env.deps, payload);
    expect(created).toEqual(createWaiverRequest({ waiverId: 'WVR-1', ...payload, nowIso: NOW }));
    expect(created.status).toBe('PENDING');
    expect(env.store.get(waiversKey(SHIFT_ID))).toEqual([waiver, created]);
  });

  it('starts the list when waivers:<shiftId> is absent and skips ids that are already stored', async () => {
    const env = makeEnv();
    env.store.delete(waiversKey(SHIFT_ID));
    await requestWaiver(env.deps, payload);
    const counter = { n: 0 };
    const deps: HandlerDeps = { ...env.deps, ids: { nextId: (prefix) => `${prefix}-${(counter.n += 1)}` } };
    const second = await requestWaiver(deps, payload);
    expect(second.waiverId).toBe('WVR-2');
    expect(env.store.get(waiversKey(SHIFT_ID))).toHaveLength(2);
  });

  it('rejects bad payloads, a missing shift, a missing step and C5 input errors without writing', async () => {
    const env = makeEnv();
    await expectC8(requestWaiver(env.deps, { ...payload, extra: 1 }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(requestWaiver(env.deps, undefined), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(requestWaiver(makeEnv({ seedStorage: false }).deps, payload), 'load-shift', 'SHIFT_NOT_FOUND');
    await expectC8(requestWaiver(env.deps, { ...payload, stepId: 'step-999' }), 'request-waiver', 'STEP_NOT_FOUND');
    await expect(requestWaiver(env.deps, { ...payload, reason: 'short' })).rejects.toThrow(/^\[C5:validate\] INPUT_INVALID/);
    expect(env.setSpy).not.toHaveBeenCalled();
  });

  it('fails with WAIVER_ID_CONFLICT when no unused id can be allocated', async () => {
    const env = makeEnv();
    const deps: HandlerDeps = { ...env.deps, ids: { nextId: () => waiver.waiverId } };
    await expectC8(requestWaiver(deps, payload), 'request-waiver', 'WAIVER_ID_CONFLICT');
  });
});

describe('resolvers.approveWaiver', () => {
  const pending = createWaiverRequest({ waiverId: 'WVR-9', shiftId: SHIFT_ID, stepId: 'step-2', reason: 'FIXTURE:Sampling port blocked, manual sample', requestedBy: 'FIXTURE:op-1', nowIso: '2026-12-20T07:00:00Z' });
  const payload = { shiftId: SHIFT_ID, waiverId: 'WVR-9', approverId: 'FIXTURE:so-1', approverRoles: ['SAFETY_OFFICER'], durationMinutes: 60 };
  function pendingEnv(): Env {
    const env = makeEnv();
    env.store.set(waiversKey(SHIFT_ID), [structuredClone(waiver), structuredClone(pending)]);
    return env;
  }

  it('approves through C5, replaces only the matching waiver and persists it', async () => {
    const env = pendingEnv();
    const approved = await approveWaiver(env.deps, payload);
    expect(approved).toEqual(approveWaiverRequest({ waiver: pending, approverId: 'FIXTURE:so-1', approverRoles: ['SAFETY_OFFICER'], durationMinutes: 60, nowIso: NOW }));
    expect(approved).toMatchObject({ status: 'APPROVED', approvedBy: 'FIXTURE:so-1', expiresAtIso: '2026-12-20T09:00:00Z' });
    expect(env.store.get(waiversKey(SHIFT_ID))).toEqual([waiver, approved]);
  });

  it('lets C5 reject self-approval and an unauthorized approver untouched, without writing', async () => {
    const env = pendingEnv();
    await expect(approveWaiver(env.deps, { ...payload, approverId: 'FIXTURE:op-1' })).rejects.toThrow(/^\[C5:self-approval\] SELF_APPROVAL/);
    await expect(approveWaiver(env.deps, { ...payload, approverRoles: ['OPERATOR'] })).rejects.toThrow(/^\[C5:unauthorized\] ROLE_REQUIRED/);
    await expect(approveWaiver(env.deps, { ...payload, durationMinutes: 5 })).rejects.toThrow(/^\[C5:duration\] DURATION_INVALID/);
    expect(env.setSpy).not.toHaveBeenCalled();
  });

  it('throws WAIVER_NOT_FOUND for an unknown waiver or an absent list, and PAYLOAD_INVALID for bad payloads', async () => {
    await expectC8(approveWaiver(pendingEnv().deps, { ...payload, waiverId: 'WVR-404' }), 'load-waiver', 'WAIVER_NOT_FOUND');
    const empty = makeEnv();
    empty.store.delete(waiversKey(SHIFT_ID));
    await expectC8(approveWaiver(empty.deps, payload), 'load-waiver', 'WAIVER_NOT_FOUND');
    await expectC8(approveWaiver(pendingEnv().deps, { ...payload, approverRoles: 'SAFETY_OFFICER' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(approveWaiver(pendingEnv().deps, { ...payload, durationMinutes: '60' }), 'validate-payload', 'PAYLOAD_INVALID');
  });
});

describe('resolvers.checkWorkflowGate', () => {
  it('returns exactly what workflowValidator returns for the stored waivers', async () => {
    const env = makeEnv();
    await expect(checkWorkflowGate(env.deps, { shiftId: SHIFT_ID })).resolves.toEqual(await workflowValidator(env.deps, { shiftId: SHIFT_ID }));
  });

  it('rejects an invalid payload and propagates SHIFT_NOT_FOUND', async () => {
    await expectC8(checkWorkflowGate(makeEnv().deps, { shiftId: '' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(checkWorkflowGate(makeEnv().deps, { shiftId: SHIFT_ID, x: 1 }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(checkWorkflowGate(makeEnv({ seedStorage: false }).deps, { shiftId: SHIFT_ID }), 'load-shift', 'SHIFT_NOT_FOUND');
  });
});

describe('resolvers.loadDemoPreset date alignment (real seeds, live clock on a later day)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const SEED_DAY = '2026-12-21';
  it('shifts step deadlines, heartbeat dates and calibration dates forward by the whole-day offset', async () => {
    const base = makeEnv({ seedStorage: false, nowIso: `${SEED_DAY}T09:00:00Z` });
    Object.assign(base.deps.seeds, seeds);
    const seeded = (await loadDemoPreset(base.deps, { presetId: 'chemical' })).preset;
    const later = makeEnv({ seedStorage: false, nowIso: '2026-12-23T10:00:00Z' });
    Object.assign(later.deps.seeds, seeds);
    const shifted = (await loadDemoPreset(later.deps, { presetId: 'chemical' })).preset;
    const plusTwoDays = (iso: string): string => new Date(Date.parse(iso) + 2 * 86_400_000).toISOString().replace('.000Z', 'Z');
    expect(shifted.activeShift.steps.map((s) => s.scheduledAtIso)).toEqual(seeded.activeShift.steps.map((s) => plusTwoDays(s.scheduledAtIso)));
    expect(shifted.activeShift.steps.every((s) => s.scheduledAtIso.startsWith('2026-12-23'))).toBe(true);
    expect(shifted.heartbeats.map((h) => h.dateIso)).toEqual(seeded.heartbeats.map((h) => plusTwoDays(`${h.dateIso}T00:00:00Z`).slice(0, 10)));
    expect(shifted.assets.map((a) => a.calibrationDueIso)).toEqual(seeded.assets.map((a) => plusTwoDays(a.calibrationDueIso)));
    expect(later.store.get(shiftKey(shifted.activeShift.shiftId))).toEqual(shifted.activeShift);
  });
  it('changes nothing when the clock is on the seed date', async () => {
    const env = makeEnv({ seedStorage: false, nowIso: `${SEED_DAY}T23:30:00Z` });
    Object.assign(env.deps.seeds, seeds);
    const loaded = (await loadDemoPreset(env.deps, { presetId: 'chemical' })).preset;
    expect(loaded).toEqual(parseIndustryPreset(await seeds.loadPreset('chemical')));
  });
  it('keeps a live sign-off on the same UTC day as its deadline instead of ~1420 min late', async () => {
    const env = makeEnv({ seedStorage: false, nowIso: '2026-12-22T00:20:00Z' });
    Object.assign(env.deps.seeds, seeds);
    const loaded = (await loadDemoPreset(env.deps, { presetId: 'chemical' })).preset;
    const first = loaded.activeShift.steps[0];
    expect(first?.scheduledAtIso.slice(0, 10)).toBe('2026-12-22');
    const signed = await logStepCheck(env.deps, { shiftId: loaded.activeShift.shiftId, stepId: first?.stepId, operatorId: 'op-1', sensorValue: null });
    const step = signed.steps[0];
    const lateMin = (Date.parse(step?.completedAtIso ?? '') - Date.parse(step?.scheduledAtIso ?? '')) / 60_000;
    expect(lateMin).toBeLessThan(0);
  });
});

describe('resolvers.injectSimulatedEvent SENSOR_SPIKE isolation', () => {
  const spike = (stepId: string) => ({ event: { type: 'SENSOR_SPIKE', shiftId: SHIFT_ID, assetId: ASSET_ID, payload: { stepId, sensorValue: 96.5 } } });
  it('signs an unsigned step exactly on its deadline so the spike creates no lateness', async () => {
    const env = makeEnv();
    const state = await injectSimulatedEvent(env.deps, spike('step-2'));
    const step = state.preset.activeShift.steps.find((s) => s.stepId === 'step-2');
    expect(step?.sensorValue).toBe(125); // fixture safe limit 100 -> 125% spike
    expect(step?.completedAtIso).toBe(step?.scheduledAtIso);
    expect(step?.operatorId).toBe('sandbox-operator');
    expect(ShiftRecordSchema.parse(env.store.get(shiftKey(SHIFT_ID)))).toEqual(state.preset.activeShift);
  });
  it('leaves an existing sign-off time and operator untouched', async () => {
    const env = makeEnv();
    const before = shift.steps.find((s) => s.stepId === 'step-1');
    const state = await injectSimulatedEvent(env.deps, spike('step-1'));
    const step = state.preset.activeShift.steps.find((s) => s.stepId === 'step-1');
    expect(step?.completedAtIso).toBe(before?.completedAtIso);
    expect(step?.operatorId).toBe(before?.operatorId);
    expect(step?.sensorValue).toBe(125); // fixture safe limit 100 -> 125% spike
  });
});

describe('resolvers.loadCleanBaseline', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const NOW_LIVE = '2026-12-23T10:00:00Z';
  /** Serve the registries loadDemoPreset wrote, as the live clients would. */
  function baselineEnv(): Env {
    const env = makeEnv({ seedStorage: false, nowIso: NOW_LIVE });
    Object.assign(env.deps.seeds, seeds);
    env.clients.getAssetStatus.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(assetFallbackKey(assetId)) ?? null)));
    env.clients.getSopMetadata.mockImplementation((sopId: string) => Promise.resolve(structuredClone(env.store.get(sopFallbackKey(sopId)) ?? null)));
    env.clients.getTwgLinks.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(twgFallbackKey(assetId)) ?? [])));
    return env;
  }
  it('produces a PASS Readiness Check with 4 PASS layers and an ALLOWED Workflow Gate', async () => {
    const env = baselineEnv();
    const state = await loadCleanBaseline(env.deps);
    const { shiftId, assetId } = state.preset.activeShift;
    const report = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(report.status).toBe('PASS');
    expect(report.checks.map((c) => `${c.code}:${c.status}`)).toEqual(['ASSET:PASS', 'SOP:PASS', 'DRIFT:PASS', 'TWG:PASS']);
    const gate = await checkWorkflowGate(env.deps, { shiftId });
    expect(gate.allowed).toBe(true);
    expect(gate.blockingReasons).toEqual([]);
  });
  it('matches the SOP version, clears waivers, writes 6 clean days and schedules steps 1h, 2h, ... ahead and signed on time', async () => {
    const env = baselineEnv();
    env.store.set(waiversKey('CHEM-107'), [structuredClone(waiver)]);
    const state = await loadCleanBaseline(env.deps, { presetId: 'chemical' });
    const { activeShift, sop } = state.preset;
    expect(activeShift.sopVersionUsed).toBe(sop.latestApprovedVersion);
    expect(env.store.get(waiversKey(activeShift.shiftId))).toEqual([]);
    const beats = env.store.get(heartbeatsKey(activeShift.assetId)) as HeartbeatRecord[];
    expect(beats).toHaveLength(6);
    expect(beats.map((b) => b.dateIso)).toEqual(['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']);
    for (const beat of beats) {
      expect(beat).toMatchObject({ lateMinutes: 0, missingStepIds: [], auditStatus: 'OK' });
      expect(beat.sensorUpperLimit).not.toBeNull();
      expect(beat.maxSensorReading).toBeCloseTo((beat.sensorUpperLimit ?? 0) * 0.75, 1);
    }
    const nowMs = Date.parse(NOW_LIVE);
    activeShift.steps.forEach((step, i) => {
      expect(Date.parse(step.scheduledAtIso)).toBe(nowMs + (i + 1) * 3_600_000);
      expect(Date.parse(step.completedAtIso ?? '')).toBeLessThanOrEqual(Date.parse(step.scheduledAtIso));
    });
    expect(env.store.get(shiftKey(activeShift.shiftId))).toEqual(activeShift);
    expect(env.store.get(presetActiveKey())).toEqual(state.preset);
  });
  it('rejects unknown payload keys', async () => {
    await expectC8(loadCleanBaseline(baselineEnv().deps, { presetId: 'chemical', extra: 1 }), 'validate-payload', 'PAYLOAD_INVALID');
  });
});

describe('live sensor spike, re-verification and supervisor drift sign-off (real seeds)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const NOW_LIVE = '2026-12-23T10:00:00Z';
  function liveEnv(): Env {
    const env = makeEnv({ seedStorage: false, nowIso: NOW_LIVE });
    Object.assign(env.deps.seeds, seeds);
    env.clients.getAssetStatus.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(assetFallbackKey(assetId)) ?? null)));
    env.clients.getSopMetadata.mockImplementation((sopId: string) => Promise.resolve(structuredClone(env.store.get(sopFallbackKey(sopId)) ?? null)));
    env.clients.getTwgLinks.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(twgFallbackKey(assetId)) ?? [])));
    return env;
  }
  const drift = (report: { checks: { code: string; status: string; summary: string }[] }) => report.checks.find((c) => c.code === 'DRIFT');
  const spikeEvent = (shiftId: string, assetId: string, stepId: string) => ({ event: { type: 'SENSOR_SPIKE', shiftId, assetId, payload: { stepId, sensorValue: 96.5 } } });
  const review = { reviewerId: 'sup-1', reviewerRoles: ['SAFETY_OFFICER'], reason: 'Reviewed drift trend with the shift lead' };

  it('SENSOR_SPIKE 96.5 on a clean baseline gives HOLD with DRIFT FAIL; re-logging 22.5 returns PASS', async () => {
    const env = liveEnv();
    const { preset: base } = await loadCleanBaseline(env.deps);
    const { shiftId, assetId } = base.activeShift;
    const stepId = base.activeShift.steps[1]?.stepId ?? '';
    const limit = (env.store.get(heartbeatsKey(assetId)) as HeartbeatRecord[])[0]?.sensorUpperLimit ?? 0;
    await injectSimulatedEvent(env.deps, spikeEvent(shiftId, assetId, stepId));
    const held = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(ReadinessReportSchema.parse(held).status).toBe('HOLD');
    expect(drift(held)).toMatchObject({ status: 'FAIL' });
    expect(drift(held)?.summary).toContain(`Live sensor breach: step ${stepId} reading 96.5 exceeds safe limit ${limit}`);
    await logStepCheck(env.deps, { shiftId, stepId, operatorId: 'op-9', sensorValue: 22.5 });
    const cleared = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(cleared.status).toBe('PASS');
    expect(cleared.checks.map((c) => c.status)).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
  });

  it('logStepCheck re-verifies a signed step: overwrites reading and operator, never moves the sign-off time later', async () => {
    const env = liveEnv();
    const { preset: base } = await loadCleanBaseline(env.deps);
    const original = base.activeShift.steps[1];
    const updated = await logStepCheck(env.deps, { shiftId: base.activeShift.shiftId, stepId: original?.stepId, operatorId: 'op-9', sensorValue: 22.5 });
    const step = updated.steps.find((s) => s.stepId === original?.stepId);
    expect(step).toMatchObject({ operatorId: 'op-9', sensorValue: 22.5 });
    expect(Date.parse(step?.completedAtIso ?? '')).toBeLessThanOrEqual(Date.parse(NOW_LIVE));
  });

  it('acknowledgeDriftHold rejects a live breach, clears a historical drift HOLD to PASS keeping history intact, and a new sandbox fault clears the review', async () => {
    const env = liveEnv();
    const { preset: base } = await loadCleanBaseline(env.deps);
    const { shiftId, assetId } = base.activeShift;
    const stepId = base.activeShift.steps[1]?.stepId ?? '';
    const clean = env.store.get(heartbeatsKey(assetId)) as HeartbeatRecord[];
    const creeping = clean.map((beat, i) => (i < 4 ? { ...beat, maxSensorReading: (beat.sensorUpperLimit ?? 0) * 0.95 } : beat));
    env.store.set(heartbeatsKey(assetId), creeping);
    const held = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(held.status).toBe('HOLD');
    expect(drift(held)?.status).toBe('FAIL');

    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...review, reviewerId: ' ' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...review, reason: 'too short' }), 'validate-payload', 'PAYLOAD_INVALID');

    await injectSimulatedEvent(env.deps, spikeEvent(shiftId, assetId, stepId));
    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...review }), 'acknowledge-drift', 'LIVE_SENSOR_BREACH');
    await logStepCheck(env.deps, { shiftId, stepId, operatorId: 'op-9', sensorValue: 22.5 });

    const cleared = await acknowledgeDriftHold(env.deps, { shiftId, ...review });
    expect(ReadinessReportSchema.parse(cleared).status).toBe('PASS');
    expect(drift(cleared)).toMatchObject({ status: 'PASS', summary: `Drift reviewed & cleared by sup-1: ${review.reason}` });
    expect(env.store.get(`drift-review:${shiftId}` as StorageKey)).toMatchObject({ shiftId, reviewerId: 'sup-1', reason: review.reason, reviewedAtIso: NOW_LIVE });
    expect(env.store.get(heartbeatsKey(assetId))).toEqual(creeping);

    await injectSimulatedEvent(env.deps, spikeEvent(shiftId, assetId, stepId));
    expect(env.store.has(`drift-review:${shiftId}`)).toBe(false);
    const again = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(again.status).toBe('HOLD');
    expect(drift(again)?.status).toBe('FAIL');
  });

  it('loadDemoPreset, loadCleanBaseline and injectSimulatedEvent clear the drift review via storage.delete and never write null', async () => {
    const env = liveEnv();
    const { preset: base } = await loadCleanBaseline(env.deps);
    const { shiftId, assetId } = base.activeShift;
    const stepId = base.activeShift.steps[0]?.stepId ?? '';
    const key: StorageKey = `drift-review:${shiftId}`;
    const seedReview = (): void => {
      env.store.set(key, { shiftId, reviewerId: 'sup-1', reason: review.reason, reviewedAtIso: NOW_LIVE });
      env.deleteSpy.mockClear();
    };
    const expectCleared = (): void => {
      expect(env.deleteSpy).toHaveBeenCalledWith(key);
      expect(env.store.has(key)).toBe(false);
    };

    seedReview();
    await loadDemoPreset(env.deps, { presetId: 'chemical' });
    expectCleared();

    seedReview();
    await loadCleanBaseline(env.deps);
    expectCleared();

    seedReview();
    await injectSimulatedEvent(env.deps, spikeEvent(shiftId, assetId, stepId));
    expectCleared();

    for (const [, value] of env.setSpy.mock.calls as [StorageKey, unknown][]) {
      expect(value).not.toBeNull();
      expect(value).not.toBeUndefined();
    }
  });
});

describe('Drift Hold requires SAFETY_OFFICER (real seeds)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const NOW_LIVE = '2026-12-23T10:00:00Z';
  async function heldEnv(): Promise<{ env: Env; shiftId: string }> {
    const env = makeEnv({ seedStorage: false, nowIso: NOW_LIVE });
    Object.assign(env.deps.seeds, seeds);
    env.clients.getAssetStatus.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(assetFallbackKey(assetId)) ?? null)));
    env.clients.getSopMetadata.mockImplementation((sopId: string) => Promise.resolve(structuredClone(env.store.get(sopFallbackKey(sopId)) ?? null)));
    env.clients.getTwgLinks.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(twgFallbackKey(assetId)) ?? [])));
    const { preset: base } = await loadCleanBaseline(env.deps);
    const { shiftId, assetId } = base.activeShift;
    const clean = env.store.get(heartbeatsKey(assetId)) as HeartbeatRecord[];
    env.store.set(heartbeatsKey(assetId), clean.map((beat, i) => (i < 4 ? { ...beat, maxSensorReading: (beat.sensorUpperLimit ?? 0) * 0.95 } : beat)));
    return { env, shiftId };
  }
  const base = { reviewerId: 'op-1', reason: 'Reviewed drift trend with the shift lead' };
  it('rejects [] and [LINE_OPERATOR] with ROLE_REQUIRED, stores nothing, and succeeds with [SAFETY_OFFICER]', async () => {
    const { env, shiftId } = await heldEnv();
    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...base, reviewerRoles: [] }), 'unauthorized', 'ROLE_REQUIRED');
    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...base, reviewerRoles: ['LINE_OPERATOR'] }), 'unauthorized', 'ROLE_REQUIRED');
    await expect(acknowledgeDriftHold(env.deps, { shiftId, ...base, reviewerRoles: [] })).rejects.toThrow('clearing a drift hold requires the SAFETY_OFFICER role');
    expect(env.store.has(`drift-review:${shiftId}`)).toBe(false);
    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...base }), 'validate-payload', 'PAYLOAD_INVALID');
    const cleared = await acknowledgeDriftHold(env.deps, { shiftId, ...base, reviewerId: 'so-1', reviewerRoles: ['SAFETY_OFFICER'] });
    expect(cleared.status).toBe('PASS');
    expect(env.store.get(`drift-review:${shiftId}`)).toMatchObject({ reviewerId: 'so-1' });
  });
  it('keeps the LIVE_SENSOR_BREACH refusal for a Safety Officer', async () => {
    const { env, shiftId } = await heldEnv();
    const state = await getDashboardState(env.deps);
    const stepId = state.preset.activeShift.steps[1]?.stepId ?? '';
    await injectSimulatedEvent(env.deps, { event: { type: 'SENSOR_SPIKE', shiftId, assetId: state.preset.activeShift.assetId, payload: { stepId, sensorValue: 96.5 } } });
    await expectC8(acknowledgeDriftHold(env.deps, { shiftId, ...base, reviewerRoles: ['SAFETY_OFFICER'] }), 'acknowledge-drift', 'LIVE_SENSOR_BREACH');
  });
});

describe('Custom plant onboarding (saveCustomScenario / loadCustomScenario)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const NOW_CUSTOM = '2026-12-23T10:00:00Z';
  const INPUT = {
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
      { stepId: 'S3', title: 'Walk down leak detectors', dueOffsetMinutes: 180 },
    ],
  };
  function customEnv(nowIso = NOW_CUSTOM): Env {
    const env = makeEnv({ seedStorage: false, nowIso });
    Object.assign(env.deps.seeds, seeds);
    env.clients.getAssetStatus.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(assetFallbackKey(assetId)) ?? null)));
    env.clients.getSopMetadata.mockImplementation((sopId: string) => Promise.resolve(structuredClone(env.store.get(sopFallbackKey(sopId)) ?? null)));
    env.clients.getTwgLinks.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(twgFallbackKey(assetId)) ?? [])));
    return env;
  }
  const at = (env: Env, nowIso: string): HandlerDeps => ({ ...env.deps, clock: { nowIso: () => nowIso } });

  it('validates ids, limits, step counts, offsets, text and unknown keys loudly, and writes nothing', async () => {
    const env = customEnv();
    const bad: Array<Record<string, unknown>> = [
      { assetId: 'boiler 3' },
      { assetId: 'a' },
      { assetId: ' -BAD' },
      { sopId: 'sop 1' },
      { sensorUpperLimit: 0 },
      { sensorUpperLimit: -5 },
      { sensorUpperLimit: Number.POSITIVE_INFINITY },
      { sensorUpperLimit: '250' },
      { facilityName: 'ab' },
      { facilityName: 'Caf\u00e9 plant' },
      { sensorName: 'x' },
      { sopVersionUsed: 'latest' },
      { baselineMode: 'RANDOM' },
      { steps: [INPUT.steps[0]] },
      { steps: [...INPUT.steps, ...INPUT.steps, ...INPUT.steps].map((s, i) => ({ ...s, stepId: `S${i + 1}` })) },
      { steps: [{ ...INPUT.steps[0], dueOffsetMinutes: 5 }, INPUT.steps[1]] },
      { steps: [{ ...INPUT.steps[0], dueOffsetMinutes: 721 }, INPUT.steps[1]] },
      { steps: [{ ...INPUT.steps[0], dueOffsetMinutes: 30.5 }, INPUT.steps[1]] },
      { steps: [INPUT.steps[0], { ...INPUT.steps[1], stepId: 'S1' }] },
      { extra: 'nope' },
    ];
    for (const patch of bad) {
      await expectC8(saveCustomScenario(env.deps, { ...INPUT, ...patch }), 'validate-payload', 'PAYLOAD_INVALID');
    }
    await expectC8(saveCustomScenario(env.deps, undefined), 'validate-payload', 'PAYLOAD_INVALID');
    expect(env.setSpy).not.toHaveBeenCalled();
  });

  it('trims the asset id and rejects ids that belong to a demo preset', async () => {
    const env = customEnv();
    const saved = await saveCustomScenario(env.deps, { ...INPUT, assetId: '  AMM-COMP-02  ' });
    expect(saved.preset.activeShift.assetId).toBe('AMM-COMP-02');
    await expectC8(saveCustomScenario(env.deps, { ...INPUT, assetId: 'CHEM-SKID-01' }), 'save-custom', 'CUSTOM_ID_RESERVED');
  });

  it('SENSOR_SPIKE on a custom plant with limit 180 injects 225 (HOLD, DRIFT FAIL); re-verifying S1 with 130 restores PASS', async () => {
    const env = customEnv();
    const saved = await saveCustomScenario(env.deps, { ...INPUT, assetId: 'AMMONIA-01', sensorUpperLimit: 180 });
    const { shiftId, assetId } = saved.preset.activeShift;
    await injectSimulatedEvent(env.deps, { event: { type: 'SENSOR_SPIKE', shiftId, assetId, payload: { stepId: 'S1', sensorValue: 96.5 } } });
    const shiftNow = env.store.get(shiftKey(shiftId)) as ShiftRecord;
    expect(shiftNow.steps.find((s) => s.stepId === 'S1')?.sensorValue).toBe(225);
    const held = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(held.status).toBe('HOLD');
    expect(held.checks.find((c) => c.code === 'DRIFT')).toMatchObject({ status: 'FAIL' });
    await logStepCheck(env.deps, { shiftId, stepId: 'S1', operatorId: 'op-9', sensorValue: 130 });
    expect((await runReadinessCheck(env.deps, { shiftId, assetId })).status).toBe('PASS');
  });

  it('saves and activates a clean plant: PASS readiness, anchored dates, custom meta, demo SOP link, and a working Workflow Gate', async () => {
    const env = customEnv();
    const state = await saveCustomScenario(env.deps, INPUT);
    expect(state).toMatchObject({ isCustomActive: true, hasCustomScenario: true, customFacilityName: INPUT.facilityName, customStepTitles: { S1: 'Confirm compressor ID', S2: 'Record discharge pressure', S3: 'Walk down leak detectors' } });
    const { activeShift } = state.preset;
    expect(activeShift.shiftId).toBe('AMM-COMP-02-01');
    expect(activeShift.steps.map((s) => s.scheduledAtIso)).toEqual(['2026-12-23T11:00:00Z', '2026-12-23T12:00:00Z', '2026-12-23T13:00:00Z']);
    expect(state.preset.assets[0]?.calibrationDueIso).toBe('2027-12-23T10:00:00Z');
    expect(state.preset.twgLinks).toMatchObject([{ targetType: 'CONFLUENCE_SOP', targetId: 'AMM-SOP-01' }]);
    expect(state.preset.heartbeats).toHaveLength(6);
    expect(state.preset.heartbeats.map((h) => h.lateMinutes)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(env.store.get('custom:meta')).toMatchObject({ isCustom: true, isCustomActive: true, facilityName: INPUT.facilityName, sensorName: INPUT.sensorName, stepTitles: { S1: 'Confirm compressor ID' }, customInput: { assetId: 'AMM-COMP-02' } });
    expect(IndustryPresetSchema.parse(env.store.get('preset:custom'))).toEqual(IndustryPresetSchema.parse(env.store.get(presetActiveKey())));

    const report = await runReadinessCheck(env.deps, { shiftId: activeShift.shiftId, assetId: 'AMM-COMP-02' });
    expect(report.status).toBe('PASS');
    expect(report.humanActionRequired).toBe(true);

    const blocked = await checkWorkflowGate(env.deps, { shiftId: activeShift.shiftId });
    expect(blocked.allowed).toBe(false);
    for (const step of activeShift.steps) {
      await logStepCheck(env.deps, { shiftId: activeShift.shiftId, stepId: step.stepId, operatorId: 'op-9', sensorValue: step.stepId === 'S2' ? 180 : null });
    }
    await expect(checkWorkflowGate(env.deps, { shiftId: activeShift.shiftId })).resolves.toMatchObject({ allowed: true });
    for (const [, value] of env.setSpy.mock.calls as [StorageKey, unknown][]) {
      expect(value).not.toBeNull();
      expect(value).not.toBeUndefined();
      expect(JSON.stringify(value)).not.toMatch(/nullundefined|undefinednull/);
    }
  });

  it('DRIFT_WARNING baseline produces rising lateness 0,0,0,15,25,40 and a drift WARN', async () => {
    const env = customEnv();
    const state = await saveCustomScenario(env.deps, { ...INPUT, baselineMode: 'DRIFT_WARNING' });
    expect(state.preset.heartbeats.map((h) => h.lateMinutes)).toEqual([0, 0, 0, 15, 25, 40]);
    const report = await runReadinessCheck(env.deps, { shiftId: state.preset.activeShift.shiftId, assetId: 'AMM-COMP-02' });
    expect(report.checks.find((c) => c.code === 'DRIFT')?.status).toBe('WARN');
    expect(report.status).toBe('REVIEW_REQUIRED');
  });

  it('flags an SOP revision gap when used and latest versions differ', async () => {
    const env = customEnv();
    const state = await saveCustomScenario(env.deps, { ...INPUT, sopLatestVersion: 'v1.1' });
    const report = await runReadinessCheck(env.deps, { shiftId: state.preset.activeShift.shiftId, assetId: 'AMM-COMP-02' });
    expect(report.checks.find((c) => c.code === 'SOP')?.status).not.toBe('PASS');
  });

  it('save resets waivers and the drift review of the shift', async () => {
    const env = customEnv();
    await saveCustomScenario(env.deps, INPUT);
    env.store.set(waiversKey('AMM-COMP-02-01'), [structuredClone(waiver)]);
    env.store.set('drift-review:AMM-COMP-02-01', { shiftId: 'AMM-COMP-02-01', reviewerId: 'so-1', reason: 'Reviewed drift trend', reviewedAtIso: NOW_CUSTOM });
    const again = await saveCustomScenario(env.deps, INPUT);
    expect(again.waivers).toEqual([]);
    expect(env.store.get(waiversKey('AMM-COMP-02-01'))).toEqual([]);
    expect(env.store.has('drift-review:AMM-COMP-02-01')).toBe(false);
  });

  it('keeps preset:custom when switching to chemical and back; loadCustomScenario re-anchors dates and resets state', async () => {
    const env = customEnv();
    await saveCustomScenario(env.deps, INPUT);
    const saved = structuredClone(env.store.get('preset:custom'));
    const chemical = await loadDemoPreset(env.deps, { presetId: 'chemical' });
    expect(chemical).toMatchObject({ isCustomActive: false, hasCustomScenario: true });
    expect(chemical.customStepTitles).toBeUndefined();
    expect(chemical.preset.activeShift.shiftId).toBe('CHEM-107');
    expect(env.store.get('preset:custom')).toEqual(saved);
    expect(env.store.get('custom:meta')).toMatchObject({ isCustomActive: false, customInput: { assetId: 'AMM-COMP-02' } });

    env.store.set(waiversKey('AMM-COMP-02-01'), [structuredClone(waiver)]);
    const back = await loadCustomScenario(at(env, '2026-12-24T08:00:00Z'));
    expect(back).toMatchObject({ isCustomActive: true, hasCustomScenario: true, customFacilityName: INPUT.facilityName, waivers: [] });
    expect(back.preset.activeShift.assetId).toBe('AMM-COMP-02');
    expect(back.preset.activeShift.steps[0]?.scheduledAtIso).toBe('2026-12-24T09:00:00Z');
    expect(back.customStepTitles).toEqual({ S1: 'Confirm compressor ID', S2: 'Record discharge pressure', S3: 'Walk down leak detectors' });
    expect(env.store.get('custom:meta')).toMatchObject({ isCustomActive: true });
    const report = await runReadinessCheck(at(env, '2026-12-24T08:00:00Z'), { shiftId: 'AMM-COMP-02-01', assetId: 'AMM-COMP-02' });
    expect(report.status).toBe('PASS');
    for (const [, value] of env.setSpy.mock.calls as [StorageKey, unknown][]) expect(value ?? null).not.toBeNull();
  });

  it('loadCustomScenario throws CUSTOM_NOT_FOUND before anything is saved', async () => {
    const env = customEnv();
    await expectC8(loadCustomScenario(env.deps), 'load-custom', 'CUSTOM_NOT_FOUND');
    await loadDemoPreset(env.deps, { presetId: 'chemical' });
    expect((await getDashboardState(env.deps)).hasCustomScenario).toBeUndefined();
  });

  it('All-Green Baseline on an active custom plant stays on the custom plant', async () => {
    const env = customEnv();
    await saveCustomScenario(env.deps, { ...INPUT, baselineMode: 'DRIFT_WARNING' });
    const baseline = await loadCleanBaseline(env.deps);
    expect(baseline).toMatchObject({ isCustomActive: true });
    expect(baseline.preset.activeShift.assetId).toBe('AMM-COMP-02');
    const report = await runReadinessCheck(env.deps, { shiftId: 'AMM-COMP-02-01', assetId: 'AMM-COMP-02' });
    expect(report.status).toBe('PASS');
    const demo = await loadCleanBaseline(env.deps, { presetId: 'chemical' });
    expect(demo.isCustomActive).toBe(false);
  });
});

describe('Rovo staged custom draft (stageCustomDraft / getStagedDraft / dismissStagedDraft)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const NOW_STAGE = '2026-12-23T10:00:00Z';
  const FLAT = {
    facilityName: 'Riverside Boiler House',
    assetName: 'Boiler 3',
    assetId: 'boiler 3',
    sensorName: 'Steam pressure (bar)',
    sensorUpperLimit: 12,
    sopId: 'sop boiler/01',
    sopTitle: 'Boiler Round Checks',
    step1Title: 'Check water level glass',
    step2Title: 'Record steam pressure',
  };
  async function stageEnv(): Promise<Env> {
    const env = makeEnv({ seedStorage: false, nowIso: NOW_STAGE });
    Object.assign(env.deps.seeds, seeds);
    env.clients.getAssetStatus.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(assetFallbackKey(assetId)) ?? null)));
    env.clients.getSopMetadata.mockImplementation((sopId: string) => Promise.resolve(structuredClone(env.store.get(sopFallbackKey(sopId)) ?? null)));
    env.clients.getTwgLinks.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(twgFallbackKey(assetId)) ?? [])));
    await loadDemoPreset(env.deps, { presetId: 'chemical' });
    return env;
  }

  it('stages a sanitized, defaulted draft only in custom:draft and leaves preset:active and preset:custom alone', async () => {
    const env = await stageEnv();
    const activeBefore = structuredClone(env.store.get(presetActiveKey()));
    env.setSpy.mockClear();
    const out = await stageCustomDraft(env.deps, FLAT);
    expect(out.staged).toBe(true);
    expect(out.summary).toContain('Approve & Load Into Control Room');
    expect(out.draft).toMatchObject({
      facilityName: 'Riverside Boiler House',
      batchName: 'Riverside Boiler House Shift 01',
      assetId: 'BOILER-3',
      sopId: 'SOP-BOILER-01',
      sopVersionUsed: 'v1.0',
      sopLatestVersion: 'v1.0',
      baselineMode: 'CLEAN',
      steps: [
        { stepId: 'S1', title: 'Check water level glass', dueOffsetMinutes: 60 },
        { stepId: 'S2', title: 'Record steam pressure', dueOffsetMinutes: 120 },
      ],
    });
    expect(env.store.get('custom:draft')).toEqual({ draft: out.draft, stagedAtIso: NOW_STAGE, source: 'ROVO' });
    expect(env.setSpy.mock.calls.map(([key]) => key)).toEqual(['custom:draft']);
    expect(env.store.get(presetActiveKey())).toEqual(activeBefore);
    expect(env.store.has('preset:custom')).toBe(false);
    expect(env.store.has('custom:meta')).toBe(false);
  });

  it('numbers all provided steps, accepts a numeric-string limit, and honours optional fields', async () => {
    const env = await stageEnv();
    const out = await stageCustomDraft(env.deps, { ...FLAT, sensorUpperLimit: '12.5', step3Title: 'Inspect burner flame', step4Title: '  ', batchName: 'Night round', baselineMode: 'DRIFT_WARNING', sopVersionUsed: 'v1.0', sopLatestVersion: 'v1.1' });
    expect(out.draft.sensorUpperLimit).toBe(12.5);
    expect(out.draft.steps.map((s) => [s.stepId, s.dueOffsetMinutes])).toEqual([['S1', 60], ['S2', 120], ['S3', 180]]);
    expect(out.draft).toMatchObject({ batchName: 'Night round', baselineMode: 'DRIFT_WARNING', sopLatestVersion: 'v1.1' });
  });

  it('fails loudly and stores nothing for fewer than 2 steps, bad fields and reserved demo asset ids', async () => {
    const env = await stageEnv();
    env.setSpy.mockClear();
    await expectC8(stageCustomDraft(env.deps, { ...FLAT, step2Title: '' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expect(stageCustomDraft(env.deps, { ...FLAT, step2Title: undefined })).rejects.toThrow(/at least 2 step titles/);
    await expect(stageCustomDraft(env.deps, { ...FLAT, facilityName: undefined })).rejects.toThrow(/facilityName/);
    await expect(stageCustomDraft(env.deps, { ...FLAT, sensorUpperLimit: 0 })).rejects.toThrow(/sensorUpperLimit/);
    await expect(stageCustomDraft(env.deps, { ...FLAT, sensorUpperLimit: 'abc' })).rejects.toThrow(/sensorUpperLimit/);
    await expect(stageCustomDraft(env.deps, { ...FLAT, assetId: '!!' })).rejects.toThrow(/assetId/);
    await expectC8(stageCustomDraft(env.deps, undefined), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(stageCustomDraft(env.deps, { ...FLAT, assetId: 'chem-skid-01' }), 'stage-custom-draft', 'CUSTOM_ID_RESERVED');
    expect(env.setSpy).not.toHaveBeenCalled();
    expect(env.store.has('custom:draft')).toBe(false);
  });

  it('getStagedDraft returns the draft or null, and the dashboard state carries it', async () => {
    const env = await stageEnv();
    await expect(getStagedDraft(env.deps)).resolves.toBeNull();
    expect((await getDashboardState(env.deps)).stagedDraft).toBeUndefined();
    const { draft } = await stageCustomDraft(env.deps, FLAT);
    await expect(getStagedDraft(env.deps)).resolves.toEqual({ draft, stagedAtIso: NOW_STAGE, source: 'ROVO' });
    expect((await getDashboardState(env.deps)).stagedDraft).toMatchObject({ draft, source: 'ROVO' });
  });

  it('dismissStagedDraft deletes custom:draft (never writes null) and leaves active data alone', async () => {
    const env = await stageEnv();
    await stageCustomDraft(env.deps, FLAT);
    const activeBefore = structuredClone(env.store.get(presetActiveKey()));
    env.setSpy.mockClear();
    env.deleteSpy.mockClear();
    await expect(dismissStagedDraft(env.deps)).resolves.toEqual({ cleared: true });
    expect(env.deleteSpy).toHaveBeenCalledWith('custom:draft');
    expect(env.setSpy).not.toHaveBeenCalled();
    expect(env.store.has('custom:draft')).toBe(false);
    expect(env.store.get(presetActiveKey())).toEqual(activeBefore);
    await expect(dismissStagedDraft(env.deps)).resolves.toEqual({ cleared: true });
  });

  it('saveCustomScenario consumes the staged draft via storage.delete and returns state without it', async () => {
    const env = await stageEnv();
    const { draft } = await stageCustomDraft(env.deps, FLAT);
    env.deleteSpy.mockClear();
    const state = await saveCustomScenario(env.deps, draft);
    expect(env.deleteSpy).toHaveBeenCalledWith('custom:draft');
    expect(env.store.has('custom:draft')).toBe(false);
    expect(state.stagedDraft).toBeUndefined();
    expect(state).toMatchObject({ isCustomActive: true, preset: { activeShift: { shiftId: 'BOILER-3-01' } } });
    for (const [, value] of env.setSpy.mock.calls as [StorageKey, unknown][]) expect(value ?? null).not.toBeNull();
  });
});

describe('logShiftObservation and clearEquipmentHold (real seeds, clean baseline)', () => {
  const seeds = createSeedLoader({ chemical: chemicalSeed, nuclear: nuclearSeed, explosives: explosivesSeed });
  const NOW_LIVE = '2026-12-23T10:00:00Z';
  async function baselineEnv(): Promise<{ env: Env; shiftId: string; assetId: string; stepId: string }> {
    const env = makeEnv({ seedStorage: false, nowIso: NOW_LIVE });
    Object.assign(env.deps.seeds, seeds);
    env.clients.getAssetStatus.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(assetFallbackKey(assetId)) ?? null)));
    env.clients.getSopMetadata.mockImplementation((sopId: string) => Promise.resolve(structuredClone(env.store.get(sopFallbackKey(sopId)) ?? null)));
    env.clients.getTwgLinks.mockImplementation((assetId: string) => Promise.resolve(structuredClone(env.store.get(twgFallbackKey(assetId)) ?? [])));
    const { preset } = await loadCleanBaseline(env.deps);
    const { shiftId, assetId } = preset.activeShift;
    expect((await runReadinessCheck(env.deps, { shiftId, assetId })).status).toBe('PASS');
    return { env, shiftId, assetId, stepId: preset.activeShift.steps[0]?.stepId ?? '' };
  }
  const note = 'Operator reported at the floor';
  const statusOf = (report: { checks: { code: string; status: string }[] }, code: string) => report.checks.find((c) => c.code === code)?.status;

  it('SENSOR_READING defaults to the dynamic spike and turns DRIFT to FAIL / HOLD; an explicit in-limit reading stays PASS', async () => {
    const { env, shiftId, assetId, stepId } = await baselineEnv();
    const key: StorageKey = `drift-review:${shiftId}`;
    env.store.set(key, { shiftId, reviewerId: 'sup-1', reason: 'old review text here', reviewedAtIso: NOW_LIVE });
    env.deleteSpy.mockClear();
    const out = await logShiftObservation(env.deps, { observationType: 'SENSOR_READING', note });
    expect(out).toMatchObject({ recorded: true, observationType: 'SENSOR_READING', assetId, shiftId, readinessStatus: 'HOLD' });
    expect(out.summary).toContain('Run Readiness Check');
    expect(env.deleteSpy).toHaveBeenCalledWith(key);
    expect(env.store.has(key)).toBe(false);
    const report = await runReadinessCheck(env.deps, { shiftId, assetId });
    expect(report.status).toBe('HOLD');
    expect(statusOf(report, 'DRIFT')).toBe('FAIL');
    const stored = env.store.get(shiftKey(shiftId)) as { steps: { stepId: string; sensorValue: number | null }[] };
    expect(stored.steps.find((s) => s.stepId === stepId)?.sensorValue).toBeGreaterThanOrEqual(96.5);
    for (const [, value] of env.setSpy.mock.calls as [StorageKey, unknown][]) expect(value ?? null).not.toBeNull();

    const fine = await logShiftObservation(env.deps, { observationType: 'SENSOR_READING', note, numericValue: 22.5, stepId });
    expect(fine.readinessStatus).toBe('PASS');
  });

  it('LATE_CHECK defaults to 50 minutes (FAIL / HOLD); 20 minutes on a flat history stays below the critical threshold (C1 needs a rising trend to WARN)', async () => {
    const { env, shiftId, assetId, stepId } = await baselineEnv();
    const out = await logShiftObservation(env.deps, { observationType: 'LATE_CHECK', note });
    expect(out.readinessStatus).toBe('HOLD');
    const stored = env.store.get(shiftKey(shiftId)) as { steps: { stepId: string; scheduledAtIso: string; completedAtIso: string }[] };
    const step = stored.steps.find((s) => s.stepId === stepId);
    expect(Date.parse(step?.completedAtIso ?? '') - Date.parse(step?.scheduledAtIso ?? '')).toBe(50 * 60_000);
    expect(statusOf(await runReadinessCheck(env.deps, { shiftId, assetId }), 'DRIFT')).toBe('FAIL');
    const warn = await logShiftObservation(env.deps, { observationType: 'LATE_CHECK', note, numericValue: 20, stepId });
    expect(warn.readinessStatus).toBe('PASS');
  });

  it('SOP_UPDATE auto-bumps the minor version (or uses newSopVersion) in sop:<id> and preset:active and gives SOP FAIL / HOLD', async () => {
    const { env, shiftId, assetId } = await baselineEnv();
    const preset = env.store.get(presetActiveKey()) as { sop: { sopId: string; latestApprovedVersion: string } };
    const before = preset.sop.latestApprovedVersion;
    const [major, minor] = before.replace(/^v/i, '').split('.').map(Number);
    const bumped = `${before.startsWith('v') ? 'v' : ''}${major}.${(minor ?? 0) + 1}`;
    const out = await logShiftObservation(env.deps, { observationType: 'SOP_UPDATE', note });
    expect(out.readinessStatus).toBe('HOLD');
    expect((env.store.get(sopFallbackKey(preset.sop.sopId)) as { latestApprovedVersion: string }).latestApprovedVersion).toBe(bumped);
    expect((env.store.get(presetActiveKey()) as { sop: { latestApprovedVersion: string } }).sop.latestApprovedVersion).toBe(bumped);
    expect(statusOf(await runReadinessCheck(env.deps, { shiftId, assetId }), 'SOP')).toBe('FAIL');
    await logShiftObservation(env.deps, { observationType: 'SOP_UPDATE', note, newSopVersion: 'v9.4' });
    expect((env.store.get(sopFallbackKey(preset.sop.sopId)) as { latestApprovedVersion: string }).latestApprovedVersion).toBe('v9.4');
  });

  it('EQUIPMENT_HOLD sets OUT_OF_SERVICE in asset:<id> and preset:active (ASSET FAIL / HOLD); only a Safety Officer restores OPERATIONAL / PASS', async () => {
    const { env, shiftId, assetId } = await baselineEnv();
    const out = await logShiftObservation(env.deps, { observationType: 'EQUIPMENT_HOLD', note });
    expect(out).toMatchObject({ readinessStatus: 'HOLD', assetId, shiftId });
    expect((env.store.get(assetFallbackKey(assetId)) as { operationalState: string }).operationalState).toBe('OUT_OF_SERVICE');
    expect((env.store.get(presetActiveKey()) as { assets: { assetId: string; operationalState: string }[] }).assets.find((a) => a.assetId === assetId)?.operationalState).toBe('OUT_OF_SERVICE');
    expect(statusOf(await runReadinessCheck(env.deps, { shiftId, assetId }), 'ASSET')).toBe('FAIL');

    const base = { shiftId, assetId, reviewerId: 'op-1', reason: 'Seal replaced and pressure tested' };
    await expectC8(clearEquipmentHold(env.deps, { ...base, reviewerRoles: [] }), 'unauthorized', 'ROLE_REQUIRED');
    await expectC8(clearEquipmentHold(env.deps, { ...base, reviewerRoles: ['LINE_OPERATOR'] }), 'unauthorized', 'ROLE_REQUIRED');
    await expectC8(clearEquipmentHold(env.deps, { ...base, reviewerRoles: ['SAFETY_OFFICER'], reason: 'too short' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(clearEquipmentHold(env.deps, { ...base, reviewerRoles: ['SAFETY_OFFICER'], assetId: 'OTHER-1' }), 'load-shift', 'ASSET_MISMATCH');
    expect((env.store.get(assetFallbackKey(assetId)) as { operationalState: string }).operationalState).toBe('OUT_OF_SERVICE');

    const cleared = await clearEquipmentHold(env.deps, { ...base, reviewerId: 'so-1', reviewerRoles: ['SAFETY_OFFICER'] });
    expect(cleared.status).toBe('PASS');
    expect(statusOf(cleared, 'ASSET')).toBe('PASS');
    expect((env.store.get(assetFallbackKey(assetId)) as { operationalState: string }).operationalState).toBe('OPERATIONAL');
    expect((env.store.get(presetActiveKey()) as { assets: { operationalState: string }[] }).assets.every((a) => a.operationalState === 'OPERATIONAL')).toBe(true);
  });

  it('validates the payload (type, note length, numericValue, version format, unknown step)', async () => {
    const { env } = await baselineEnv();
    await expectC8(logShiftObservation(env.deps, { observationType: 'NOPE', note }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logShiftObservation(env.deps, { observationType: 'LATE_CHECK', note: 'tiny' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logShiftObservation(env.deps, { observationType: 'LATE_CHECK', note: 'x'.repeat(241) }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logShiftObservation(env.deps, { observationType: 'SENSOR_READING', note, numericValue: -1 }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logShiftObservation(env.deps, { observationType: 'SENSOR_READING', note, numericValue: Infinity }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logShiftObservation(env.deps, { observationType: 'SOP_UPDATE', note, newSopVersion: '2' }), 'validate-payload', 'PAYLOAD_INVALID');
    await expectC8(logShiftObservation(env.deps, { observationType: 'SENSOR_READING', note, stepId: 'NOPE' }), 'log-observation', 'STEP_NOT_FOUND');
  });
});

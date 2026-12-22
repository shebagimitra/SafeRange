// Vertical slice: raw seed/*.json -> normalizeRawSeed -> C7 -> real C8 handlers -> C1/C2/C3/C4/C6, all on an in-memory HandlerDeps.
// If a seed's expectedAssertions disagree with C1-C4, the normalizer is NOT adjusted; the failing assertion is a VERIFY item.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assessDrift } from '../../src/components/drift-detector/index';
import { evaluateReadiness } from '../../src/components/readiness-engine/index';
import { parseIndustryPreset } from '../../src/components/seed-sandbox/index';
import { verifySopRevision } from '../../src/components/sop-verifier/index';
import { validateShiftTransition } from '../../src/components/workflow-validator/index';
import type { AssetStatus } from '../../src/contracts/asset';
import type { PresetId } from '../../src/contracts/sandbox';
import type { ShiftRecord } from '../../src/contracts/shift';
import type { SopMetadata } from '../../src/contracts/sop';
import type { TwgLink } from '../../src/contracts/twg';
import { getDriftHistory, runReadinessCheck as rovoRunReadinessCheck } from '../../src/handlers/rovo';
import {
  approveWaiver,
  checkWorkflowGate,
  getDashboardState,
  injectSimulatedEvent,
  loadDemoPreset,
  logStepCheck,
  requestWaiver,
  runReadinessCheck,
} from '../../src/handlers/resolvers';
import { scheduledHeartbeatAudit } from '../../src/handlers/trigger';
import { workflowValidator } from '../../src/handlers/validator';
import { createSeedLoader, normalizeRawSeed } from '../../src/seed/normalize';
import {
  assetFallbackKey,
  heartbeatsKey,
  presetActiveKey,
  shiftKey,
  sopFallbackKey,
  twgFallbackKey,
  type HandlerDeps,
  type StorageKey,
} from '../../src/shared/atlassian-clients';

const PRESET_IDS: readonly PresetId[] = ['chemical', 'nuclear', 'explosives'];
const MS_PER_DAY = 86_400_000;

/** The slice of a raw seed the tests read directly to compute expected values independently of the normalizer. */
interface RawView {
  presetId: string;
  evaluationDate: string;
  evaluationRules: { calibrationDueSoonDays: number };
  assets: { id: string; status: string }[];
  sop: { criticalStepId: string; steps: { stepId: string; sensorThreshold?: { readingKey: string; minInclusive: number; maxInclusive: number } }[] };
  historicalHeartbeats: { sensorReadings: Record<string, number> }[];
  activeShift: { shiftId: string; linkedAssetId: string };
  expectedAssertions: {
    driftStepId: string;
    lateMinutesByDay: number[];
    driftDetected: boolean;
    revisionGap: boolean;
    changedStepIds: string[];
    calibrationDueSoonAssetIds: string[];
    historicalSensorThresholdViolations: number;
  };
}

function readSeed(presetId: PresetId): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../../seed/${presetId}.json`, import.meta.url)), 'utf8')) as unknown;
}
const RAW: Record<PresetId, unknown> = { chemical: readSeed('chemical'), nuclear: readSeed('nuclear'), explosives: readSeed('explosives') };
function view(presetId: PresetId): RawView {
  return RAW[presetId] as RawView;
}

interface Harness {
  readonly deps: HandlerDeps;
  readonly store: Map<StorageKey, unknown>;
  readonly published: { auditDateIso: string; reportMarkdown: string }[];
  setNow(iso: string): void;
}

/** In-memory storage, clients that serve what loadDemoPreset registered in storage, a settable clock, and the real seed loader. */
function createHarness(startIso: string): Harness {
  const store = new Map<StorageKey, unknown>();
  const published: { auditDateIso: string; reportMarkdown: string }[] = [];
  let now = startIso;
  const lookup = async <T>(key: StorageKey): Promise<T | null> => {
    const value = store.get(key);
    return value === undefined ? null : (structuredClone(value) as T);
  };
  const deps: HandlerDeps = {
    storage: {
      get: (key) => Promise.resolve(structuredClone(store.get(key))),
      set: (key, value) => {
        if (value === null || value === undefined) throw new TypeError('KVS rejects null/undefined');
        store.set(key, structuredClone(value));
        return Promise.resolve();
      },
      delete: (key) => {
        store.delete(key);
        return Promise.resolve();
      },
    },
    clients: {
      getAssetStatus: (assetId) => lookup<AssetStatus>(assetFallbackKey(assetId)),
      getSopMetadata: (sopId) => lookup<SopMetadata>(sopFallbackKey(sopId)),
      getTwgLinks: (assetId) => lookup<TwgLink[]>(twgFallbackKey(assetId)),
      publishDailyReport: (input) => {
        published.push(input);
        return Promise.resolve({ pageId: `page-${published.length}`, url: `https://saferange-demo.atlassian.net/wiki/reports/${input.auditDateIso}` });
      },
    },
    clock: { nowIso: () => now },
    ids: { nextId: (prefix) => `${prefix}-1` },
    seeds: createSeedLoader(RAW),
  };
  return {
    deps,
    store,
    published,
    setNow: (iso) => {
      now = iso;
    },
  };
}

function firstOf<T>(items: readonly T[]): T {
  const [head] = items;
  if (head === undefined) throw new Error('expected a non-empty list');
  return head;
}

function evaluationNow(presetId: PresetId): string {
  return `${view(presetId).evaluationDate}T09:00:00Z`;
}

describe.each(PRESET_IDS)('seed/%s.json', (presetId) => {
  const raw = view(presetId);
  const expected = raw.expectedAssertions;

  it('normalizes cleanly and passes C7 parseIndustryPreset', () => {
    const preset = normalizeRawSeed(RAW[presetId]);
    expect(preset.presetId).toBe(presetId);
    expect(parseIndustryPreset(preset)).toEqual(preset);
    expect(preset.activeShift.shiftId).toBe(raw.activeShift.shiftId);
    expect(preset.activeShift.assetId).toBe(raw.activeShift.linkedAssetId);
  });

  it('does not mutate the raw input and is deterministic', () => {
    const before = JSON.stringify(RAW[presetId]);
    const first = normalizeRawSeed(RAW[presetId]);
    const second = normalizeRawSeed(structuredClone(RAW[presetId]));
    expect(JSON.stringify(RAW[presetId])).toBe(before);
    expect(second).toEqual(first);
  });

  it('matches expectedAssertions through C1, C2, C3 and C4', () => {
    const preset = normalizeRawSeed(RAW[presetId]);
    const assetId = preset.activeShift.assetId;
    expect(raw.sop.criticalStepId).toBe(expected.driftStepId);
    expect(preset.heartbeats.map((beat) => beat.lateMinutes)).toEqual(expected.lateMinutesByDay);

    const drift = assessDrift(assetId, preset.heartbeats);
    expect(drift.status !== 'NONE').toBe(expected.driftDetected);
    expect(drift.latenessTrendMinutes).toEqual(expected.lateMinutesByDay);

    const sopCheck = verifySopRevision(preset.activeShift, preset.sop);
    expect(sopCheck.revisionGapDetected).toBe(expected.revisionGap);
    expect(sopCheck.affectedStepIds).toEqual(expected.changedStepIds);
    expect(preset.sop.changedStepIds).toEqual(expected.changedStepIds);

    const dueSoon = preset.assets
      .filter((asset) => {
        const days = (Date.parse(asset.calibrationDueIso.slice(0, 10)) - Date.parse(raw.evaluationDate)) / MS_PER_DAY;
        return days >= 0 && days <= raw.evaluationRules.calibrationDueSoonDays;
      })
      .map((asset) => asset.assetId);
    expect(dueSoon).toEqual(expected.calibrationDueSoonAssetIds);

    const thresholds = raw.sop.steps.flatMap((step) => (step.sensorThreshold === undefined ? [] : [step.sensorThreshold]));
    const violations = raw.historicalHeartbeats.flatMap((beat) => thresholds.filter((limit) => {
      const reading = beat.sensorReadings[limit.readingKey];
      return reading === undefined || reading < limit.minInclusive || reading > limit.maxInclusive;
    })).length;
    expect(violations).toBe(expected.historicalSensorThresholdViolations);
    for (const beat of preset.heartbeats) {
      expect(beat.sensorUpperLimit).not.toBeNull();
      expect(beat.maxSensorReading ?? Number.NEGATIVE_INFINITY).toBeLessThanOrEqual(beat.sensorUpperLimit ?? Number.NEGATIVE_INFINITY);
    }

    const asset = preset.assets.find((candidate) => candidate.assetId === assetId);
    const report = evaluateReadiness({
      shiftId: preset.activeShift.shiftId,
      asset,
      sopCheck,
      drift,
      twgLinks: preset.twgLinks.filter((link) => link.sourceAssetId === assetId),
      nowIso: evaluationNow(presetId),
    });
    expect(report.humanActionRequired).toBe(true);
    expect(report.checks.find((check) => check.code === 'SOP')?.status).toBe(expected.revisionGap ? 'FAIL' : 'PASS');
    expect(report.status).toBe('HOLD');

    const decision = validateShiftTransition({ shift: preset.activeShift, latestSop: preset.sop, waivers: [], nowIso: evaluationNow(presetId) });
    expect(decision.allowed).toBe(false);
    expect(decision.blockingReasons.join('\n')).toContain('SOP revision gap');
  });

  it('maps every raw asset status explicitly', () => {
    const preset = normalizeRawSeed(RAW[presetId]);
    for (const rawAsset of raw.assets) {
      const mapped = preset.assets.find((asset) => asset.assetId === rawAsset.id);
      expect(mapped?.operationalState).toBe(rawAsset.status === 'in_service' ? 'OPERATIONAL' : 'MAINTENANCE_OPEN');
    }
  });
});

describe('normalizeRawSeed rejects anything it cannot map', () => {
  const mutate = (change: (seed: Record<string, unknown>) => void): unknown => {
    const copy = structuredClone(RAW.chemical) as Record<string, unknown>;
    change(copy);
    return copy;
  };

  it('throws on an unknown raw presetId', () => {
    expect(() => normalizeRawSeed(mutate((seed) => { seed['presetId'] = 'biotech'; }))).toThrow(/\[SEED:map-preset\] PRESET_ID_UNKNOWN/);
  });

  it('throws on an unmapped asset status', () => {
    expect(() =>
      normalizeRawSeed(mutate((seed) => { firstOf(seed['assets'] as { status: string }[]).status = 'decommissioned'; })),
    ).toThrow(/ASSET_STATUS_UNMAPPED/);
  });

  it('throws on an unmapped heartbeat status', () => {
    expect(() =>
      normalizeRawSeed(mutate((seed) => { firstOf(seed['historicalHeartbeats'] as { status: string }[]).status = 'skipped'; })),
    ).toThrow(/HEARTBEAT_STATUS_UNMAPPED/);
  });

  it('throws on an unmapped ticket status', () => {
    expect(() =>
      normalizeRawSeed(
        mutate((seed) => { firstOf((seed['activeShift'] as { maintenanceTickets: { status: string }[] }).maintenanceTickets).status = 'closed'; }),
      ),
    ).toThrow(/TICKET_UNMAPPED/);
  });

  it('throws when a delay rule text changes, instead of guessing', () => {
    expect(() =>
      normalizeRawSeed(mutate((seed) => { (seed['evaluationRules'] as Record<string, unknown>)['delayCalculation'] = 'Round up to the next 5 minutes.'; })),
    ).toThrow(/RAW_SEED_INVALID/);
  });

  it('throws on a field it does not know', () => {
    expect(() => normalizeRawSeed(mutate((seed) => { seed['surprise'] = true; }))).toThrow(/RAW_SEED_INVALID/);
  });

  it('throws on non-object input', () => {
    expect(() => normalizeRawSeed(null)).toThrow(/RAW_SEED_INVALID/);
  });

  it('seed loader rejects an unknown presetId', async () => {
    await expect(createSeedLoader(RAW).loadPreset('biotech')).rejects.toThrow(/PRESET_ID_UNKNOWN/);
  });

  it('seed loader rejects a source that normalizes to a different preset', async () => {
    await expect(createSeedLoader({ ...RAW, nuclear: RAW.chemical }).loadPreset('nuclear')).rejects.toThrow(/PRESET_ID_MISMATCH/);
  });
});

describe('chemical: five-step flow through the real handlers', () => {
  it('load -> readiness -> validator -> log step -> dashboard -> event -> audits -> readiness and drift history', async () => {
    const env = createHarness('2026-12-21T09:00:00Z');
    const { deps } = env;
    const shiftId = 'CHEM-107';
    const assetId = 'CHEM-SKID-01';
    const normalized = normalizeRawSeed(RAW.chemical);

    // 1. loadDemoPreset
    const loaded = await loadDemoPreset(deps, { presetId: 'chemical' });
    expect(loaded.preset).toEqual(normalized);
    expect(loaded.lastReadiness).toBeNull();

    // 2. runReadinessCheck: dashboard resolver and Rovo action return identical reports
    const dashboardReport = await runReadinessCheck(deps, { shiftId, assetId });
    const rovoReport = await rovoRunReadinessCheck(deps, { shiftId, assetId });
    expect(rovoReport).toEqual(dashboardReport);
    expect(dashboardReport.status).toBe('HOLD');
    expect(dashboardReport.humanActionRequired).toBe(true);
    expect(dashboardReport.checks.map((check) => `${check.code}:${check.status}`)).toEqual(['ASSET:PASS', 'SOP:FAIL', 'DRIFT:WARN', 'TWG:PASS']);

    // 3. workflowValidator blocks: SOP v2.0 used, v2.1 approved, no step signed
    const decision = await workflowValidator(deps, { shiftId });
    expect(decision.allowed).toBe(false);
    expect(decision.blockingReasons.join('\n')).toContain('SOP revision gap');
    expect(decision.blockingReasons.filter((reason) => reason.startsWith('Required step'))).toHaveLength(4);

    // 4. logStepCheck, then the dashboard reflects the completed step
    const updated = await logStepCheck(deps, { shiftId, stepId: 'C1', operatorId: 'operator-1', sensorValue: null });
    expect(updated.steps.find((step) => step.stepId === 'C1')?.completedAtIso).toBe('2026-12-21T09:00:00Z');
    const afterLog = await getDashboardState(deps);
    const c1 = afterLog.preset.activeShift.steps.find((step) => step.stepId === 'C1');
    expect(c1?.completedAtIso).toBe('2026-12-21T09:00:00Z');
    expect(c1?.operatorId).toBe('operator-1');
    expect(afterLog.preset.activeShift.steps.filter((step) => step.completedAtIso !== null)).toHaveLength(1);
    expect(afterLog.lastReadiness).toEqual(dashboardReport);
    // Re-verification of a signed step is allowed: reading and operator are overwritten, the sign-off time never moves later.
    const reVerified = await logStepCheck(deps, { shiftId, stepId: 'C1', operatorId: 'operator-2', sensorValue: null });
    expect(reVerified.steps.find((step) => step.stepId === 'C1')).toMatchObject({ operatorId: 'operator-2', sensorValue: null });

    // 5. injectSimulatedEvent
    const injected = await injectSimulatedEvent(deps, {
      event: { type: 'SENSOR_SPIKE', shiftId, assetId, payload: { stepId: 'C2', sensorValue: 29.5 } },
    });
    expect(injected.preset.activeShift.steps.find((step) => step.stepId === 'C2')?.sensorValue).toBe(29.5);

    // 6. heartbeat audit: twice on the same day, then the next day
    env.setNow('2026-12-21T23:00:00Z');
    const first = await scheduledHeartbeatAudit(deps);
    const second = await scheduledHeartbeatAudit(deps);
    expect(first.auditDateIso).toBe('2026-12-21');
    expect(second).toMatchObject({ auditDateIso: '2026-12-21', assetId, heartbeatCount: 1 });
    expect((env.store.get(heartbeatsKey(assetId)) as unknown[]).length).toBe(normalized.heartbeats.length + 1);
    env.setNow('2026-12-22T23:00:00Z');
    const nextDay = await scheduledHeartbeatAudit(deps);
    expect(nextDay.auditDateIso).toBe('2026-12-22');
    expect((env.store.get(heartbeatsKey(assetId)) as unknown[]).length).toBe(normalized.heartbeats.length + 2);
    expect(env.published).toHaveLength(3);
    expect(env.published[0]?.reportMarkdown).toContain('versioned and auditable');

    // 7. readiness and drift history still work (no HEARTBEATS_DUPLICATE)
    env.setNow('2026-12-23T09:00:00Z');
    const afterAudit = await runReadinessCheck(deps, { shiftId, assetId });
    expect(afterAudit.assetId).toBe(assetId);
    expect(afterAudit.humanActionRequired).toBe(true);
    const history = await getDriftHistory(deps, { assetId });
    expect(history.assetId).toBe(assetId);
    expect(history.windowDays).toBe(7);
  });

  it('injectSimulatedEvent preserves steps already signed via logStepCheck', async () => {
    const env = createHarness('2026-12-21T09:00:00Z');
    const { deps } = env;
    const shiftId = 'CHEM-107';
    const assetId = 'CHEM-SKID-01';
    await loadDemoPreset(deps, { presetId: 'chemical' });
    await logStepCheck(deps, { shiftId, stepId: 'C1', operatorId: 'operator-1', sensorValue: null });
    const injected = await injectSimulatedEvent(deps, {
      event: { type: 'SENSOR_SPIKE', shiftId, assetId, payload: { stepId: 'C2', sensorValue: 29.5 } },
    });
    const steps = injected.preset.activeShift.steps;
    expect(steps.find((step) => step.stepId === 'C1')).toMatchObject({ completedAtIso: '2026-12-21T09:00:00Z', operatorId: 'operator-1' });
    expect(steps.find((step) => step.stepId === 'C2')?.sensorValue).toBe(29.5);
    const stored = env.store.get(shiftKey(shiftId)) as { steps: { stepId: string; operatorId: string | null }[] };
    expect(stored.steps.find((step) => step.stepId === 'C1')?.operatorId).toBe('operator-1');
  });

  it('late sign-off on an unsigned step succeeds through the handler and records the sandbox operator', async () => {
    const env = createHarness('2026-12-21T09:00:00Z');
    const { deps } = env;
    const shiftId = 'CHEM-107';
    await loadDemoPreset(deps, { presetId: 'chemical' });
    const injected = await injectSimulatedEvent(deps, {
      event: { type: 'LATE_SIGN_OFF', shiftId, assetId: 'CHEM-SKID-01', payload: { stepId: 'C1', lateMinutes: 45 } },
    });
    expect(injected.preset.activeShift.steps.find((step) => step.stepId === 'C1')?.operatorId).toBe('sandbox-operator');
  });
  it('rejects an unknown preset payload loudly', async () => {
    const env = createHarness('2026-12-21T09:00:00Z');
    await expect(loadDemoPreset(env.deps, { presetId: 'biotech' })).rejects.toThrow(/PAYLOAD_INVALID/);
  });
});

describe('preset switching chemical -> nuclear -> explosives', () => {
  it('activates each preset, seeds its history, and keeps readiness per preset', async () => {
    const env = createHarness('2026-12-21T09:00:00Z');
    const { deps } = env;
    for (const presetId of PRESET_IDS) {
      const raw = view(presetId);
      const state = await loadDemoPreset(deps, { presetId });
      expect(state.preset.presetId).toBe(presetId);
      expect(state.preset.activeShift.shiftId).toBe(raw.activeShift.shiftId);
      expect(state.lastReadiness).toBeNull();
      expect((await getDashboardState(deps)).preset.presetId).toBe(presetId);
      expect((env.store.get(presetActiveKey()) as { presetId: string }).presetId).toBe(presetId);
      expect((env.store.get(heartbeatsKey(raw.activeShift.linkedAssetId)) as unknown[]).length).toBe(6);
      const report = await runReadinessCheck(deps, { shiftId: raw.activeShift.shiftId, assetId: raw.activeShift.linkedAssetId });
      expect(report.status).toBe('HOLD');
      expect((await getDashboardState(deps)).lastReadiness).toEqual(report);
    }
    const back = await loadDemoPreset(deps, { presetId: 'chemical' });
    expect(back.preset.presetId).toBe('chemical');
    expect((env.store.get(heartbeatsKey('CHEM-SKID-01')) as unknown[]).length).toBe(6);
  });
});

describe('waiver round trip C5 -> C8 -> C4', () => {
  it('blocks an incomplete step, keeps it blocked while PENDING, rejects self-approval, unlocks on Safety Officer approval, and re-blocks at expiry', async () => {
    const env = createHarness('2026-12-21T09:00:00Z');
    const { deps } = env;
    const shiftId = 'CHEM-107';
    await loadDemoPreset(deps, { presetId: 'chemical' });

    // Arrange: current SOP version and every step signed except the last one, so the waiver is the only thing that can open the gate.
    const shift = env.store.get(shiftKey(shiftId)) as ShiftRecord;
    const sop = env.store.get(sopFallbackKey(shift.sopId)) as SopMetadata;
    const target = shift.steps[shift.steps.length - 1];
    if (target === undefined) throw new Error('chemical shift has no steps');
    expect(sop.requiredStepIds).toContain(target.stepId);
    env.store.set(shiftKey(shiftId), {
      ...shift,
      sopVersionUsed: sop.latestApprovedVersion,
      steps: shift.steps.map((step, index) =>
        step.stepId === target.stepId ? step : { ...step, completedAtIso: `2026-12-21T08:00:0${index}Z`, operatorId: 'operator-1', sensorValue: null },
      ),
    });

    // 1. incomplete step blocks
    const blocked = await checkWorkflowGate(deps, { shiftId });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockingReasons).toEqual([`Required step ${target.stepId} is not complete and has no valid approved waiver`]);
    expect(blocked.appliedWaiverIds).toEqual([]);

    // 2. a PENDING waiver does not open the gate
    const pending = await requestWaiver(deps, { shiftId, stepId: target.stepId, reason: 'Sampling port blocked, manual sample taken', requestedBy: 'operator-1' });
    expect(pending).toMatchObject({ status: 'PENDING', approvedBy: null, expiresAtIso: null, createdAtIso: '2026-12-21T09:00:00Z' });
    expect((await getDashboardState(deps)).waivers).toEqual([pending]);
    await expect(checkWorkflowGate(deps, { shiftId })).resolves.toEqual(blocked);

    // 3. self-approval and a non-officer are rejected by C5 and leave the waiver PENDING
    const approval = { shiftId, waiverId: pending.waiverId, durationMinutes: 60 };
    await expect(approveWaiver(deps, { ...approval, approverId: 'operator-1', approverRoles: ['SAFETY_OFFICER'] })).rejects.toThrow(/SELF_APPROVAL/);
    await expect(approveWaiver(deps, { ...approval, approverId: 'operator-2', approverRoles: ['OPERATOR'] })).rejects.toThrow(/ROLE_REQUIRED/);
    await expect(checkWorkflowGate(deps, { shiftId })).resolves.toEqual(blocked);

    // 4. Safety Officer approval unlocks exactly that step
    const approved = await approveWaiver(deps, { ...approval, approverId: 'safety-officer-1', approverRoles: ['SAFETY_OFFICER'] });
    expect(approved).toMatchObject({ status: 'APPROVED', approvedBy: 'safety-officer-1', expiresAtIso: '2026-12-21T10:00:00Z' });
    expect((await getDashboardState(deps)).waivers).toEqual([approved]);
    await expect(checkWorkflowGate(deps, { shiftId })).resolves.toEqual({ allowed: true, blockingReasons: [], appliedWaiverIds: [approved.waiverId] });

    // 5. the waiver is invalid at expiresAtIso (strictly later required) and after it
    env.setNow('2026-12-21T10:00:00Z');
    await expect(checkWorkflowGate(deps, { shiftId })).resolves.toEqual(blocked);
    env.setNow('2026-12-21T10:00:01Z');
    await expect(checkWorkflowGate(deps, { shiftId })).resolves.toEqual(blocked);
  });
});

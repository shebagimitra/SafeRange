// C7 Seed & Judge Sandbox unit tests. Derived from build guide section 6 (C7) and contract 11 (src/contracts/sandbox.ts).
// Assumed error contract: SafeRangeError('C7', step, code, ...) with the steps/codes listed in expectC7Error callers below.
import { describe, expect, it } from 'vitest';
import { applySimulatedEvent, parseIndustryPreset } from '../../src/components/seed-sandbox/index';
import { IndustryPresetSchema, type IndustryPreset } from '../../src/contracts/sandbox';
import { SafeRangeError } from '../../src/shared/errors';
import presetFixture from '../fixtures/preset.fixture.json';
import eventsFixture from '../fixtures/simulated-events.fixture.json';

type Obj = Record<string, unknown>;

function clone<T>(value: T): T {
  return structuredClone(value);
}
function preset(): Obj {
  return clone(presetFixture) as Obj;
}
function loaded(): IndustryPreset {
  return parseIndustryPreset(preset());
}
function event(type: string): Obj {
  const found = (eventsFixture as Obj[]).find((candidate) => candidate['type'] === type);
  if (found === undefined) {
    throw new Error(`missing fixture event ${type}`);
  }
  return clone(found);
}
function expectC7Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C7:${step}\\] ${code}:`));
}

describe('C7 parseIndustryPreset: valid presets', () => {
  it('parses the fixture and the result passes IndustryPresetSchema', () => {
    const result = parseIndustryPreset(preset());
    expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
    expect(result).toEqual(IndustryPresetSchema.parse(presetFixture));
  });
  it.each(['chemical', 'nuclear', 'explosives'])('accepts presetId %s', (presetId) => {
    expect(parseIndustryPreset({ ...preset(), presetId }).presetId).toBe(presetId);
  });
  it('does not mutate or alias the raw input', () => {
    const raw = preset();
    const before = clone(raw);
    const result = parseIndustryPreset(raw);
    expect(raw).toEqual(before);
    expect(result.assets).not.toBe(raw['assets']);
  });
});

describe('C7 parseIndustryPreset: failures throw SafeRangeError(C7, validate, PRESET_INVALID)', () => {
  it('rejects an unknown presetId', () => {
    expectC7Error(() => parseIndustryPreset({ ...preset(), presetId: 'FIXTURE:unknown' }), 'validate', 'PRESET_INVALID');
  });
  it('rejects a dangling activeShift.assetId', () => {
    const raw = preset();
    raw['activeShift'] = { ...(raw['activeShift'] as Obj), assetId: 'FIXTURE:ASSET-GHOST' };
    expectC7Error(() => parseIndustryPreset(raw), 'validate', 'PRESET_INVALID');
  });
  it('rejects a mismatched activeShift.sopId', () => {
    const raw = preset();
    raw['activeShift'] = { ...(raw['activeShift'] as Obj), sopId: 'FIXTURE:SOP-OTHER' };
    expectC7Error(() => parseIndustryPreset(raw), 'validate', 'PRESET_INVALID');
  });
  it('rejects an empty assets array', () => {
    expectC7Error(() => parseIndustryPreset({ ...preset(), assets: [] }), 'validate', 'PRESET_INVALID');
  });
  it('rejects extra top-level keys (strict schema)', () => {
    expectC7Error(() => parseIndustryPreset({ ...preset(), extra: 1 }), 'validate', 'PRESET_INVALID');
  });
  it.each([null, undefined, 42, 'chemical', []])('rejects non-object input %j', (raw) => {
    expectC7Error(() => parseIndustryPreset(raw), 'validate', 'PRESET_INVALID');
  });
});

describe('C7 applySimulatedEvent: each event type changes only its intended fields', () => {
  it('LATE_SIGN_OFF sets step-1 completedAtIso to scheduledAtIso + lateMinutes (06:00 + 45 min)', () => {
    const base = loaded();
    const result = applySimulatedEvent(base, event('LATE_SIGN_OFF'));
    expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
    const expected = clone(base);
    const step = expected.activeShift.steps.find((s) => s.stepId === 'step-1');
    if (step === undefined) {
      throw new Error('fixture step-1 missing');
    }
    step.completedAtIso = '2026-12-20T06:45:00Z';
    expect(result).toEqual(expected);
  });
  it('LATE_SIGN_OFF on an uncompleted step (step-2) sets completedAtIso and a deterministic sandbox operatorId, and passes the schema', () => {
    const base = loaded();
    const target = base.activeShift.steps.find((s) => s.stepId === 'step-2');
    expect(target?.completedAtIso).toBeNull();
    expect(target?.operatorId).toBeNull();
    const result = applySimulatedEvent(base, { ...event('LATE_SIGN_OFF'), payload: { stepId: 'step-2', lateMinutes: 10 } });
    expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
    const step = result.activeShift.steps.find((s) => s.stepId === 'step-2');
    expect(step?.completedAtIso).not.toBeNull();
    expect(step?.operatorId).toBe('sandbox-operator');
    expect(base.activeShift.steps.find((s) => s.stepId === 'step-2')?.operatorId).toBeNull();
  });
  it('LATE_SIGN_OFF on an already signed step keeps its existing operatorId', () => {
    const base = loaded();
    const before = base.activeShift.steps.find((s) => s.stepId === 'step-1')?.operatorId;
    const result = applySimulatedEvent(base, event('LATE_SIGN_OFF'));
    expect(result.activeShift.steps.find((s) => s.stepId === 'step-1')?.operatorId).toBe(before);
  });  it('SENSOR_SPIKE sets step-1 sensorValue to 96.5', () => {
    const base = loaded();
    const result = applySimulatedEvent(base, event('SENSOR_SPIKE'));
    expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
    const expected = clone(base);
    const step = expected.activeShift.steps.find((s) => s.stepId === 'step-1');
    if (step === undefined) {
      throw new Error('fixture step-1 missing');
    }
    step.sensorValue = 96.5;
    expect(result).toEqual(expected);
  });
  it('SOP_VERSION_BUMP sets sop.latestApprovedVersion to 2.2 and sop.changedStepIds to the payload; shift sopVersionUsed stays 2.0', () => {
    const base = loaded();
    const result = applySimulatedEvent(base, event('SOP_VERSION_BUMP'));
    expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
    const expected = clone(base);
    expected.sop.latestApprovedVersion = '2.2';
    expected.sop.changedStepIds = ['step-1'];
    expect(result).toEqual(expected);
    expect(result.activeShift.sopVersionUsed).toBe('2.0');
  });
  it('MISSED_CHECK fixture event (step-2, already incomplete) returns an equal valid preset', () => {
    const base = loaded();
    const result = applySimulatedEvent(base, event('MISSED_CHECK'));
    expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
    const expected = clone(base);
    const step = expected.activeShift.steps.find((s) => s.stepId === 'step-2');
    if (step === undefined) {
      throw new Error('fixture step-2 missing');
    }
    // fixture event targets step-2, which is already incomplete: result must stay identical.
    expect(step.completedAtIso).toBeNull();
    expect(result).toEqual(expected);
  });
  it('MISSED_CHECK on a completed step (step-1) resets completedAtIso, operatorId and sensorValue to null', () => {
    const base = loaded();
    const result = applySimulatedEvent(base, { ...event('MISSED_CHECK'), payload: { stepId: 'step-1' } });
    const expected = clone(base);
    const step = expected.activeShift.steps.find((s) => s.stepId === 'step-1');
    if (step === undefined) {
      throw new Error('fixture step-1 missing');
    }
    step.completedAtIso = null;
    step.operatorId = null;
    step.sensorValue = null;
    expect(result).toEqual(expected);
  });
  it.each(['LATE_SIGN_OFF', 'SENSOR_SPIKE', 'SOP_VERSION_BUMP', 'MISSED_CHECK'])('%s leaves assets, heartbeats and twgLinks untouched', (type) => {
    const base = loaded();
    const result = applySimulatedEvent(base, event(type));
    expect(result.assets).toEqual(base.assets);
    expect(result.heartbeats).toEqual(base.heartbeats);
    expect(result.twgLinks).toEqual(base.twgLinks);
    expect(result.presetId).toBe(base.presetId);
  });
  it('returns a new object and does not mutate the input preset', () => {
    const base = loaded();
    const before = clone(base);
    const result = applySimulatedEvent(base, event('SENSOR_SPIKE'));
    expect(result).not.toBe(base);
    expect(base).toEqual(before);
  });
});

describe('C7 applySimulatedEvent: failures throw SafeRangeError', () => {
  it('unknown event type -> validate-event / EVENT_INVALID', () => {
    expectC7Error(() => applySimulatedEvent(loaded(), { ...event('MISSED_CHECK'), type: 'NOPE' }), 'validate-event', 'EVENT_INVALID');
  });
  it('event targeting a non-existent shiftId -> match-shift / SHIFT_NOT_FOUND', () => {
    expectC7Error(() => applySimulatedEvent(loaded(), { ...event('SENSOR_SPIKE'), shiftId: 'FIXTURE:SHIFT-GHOST' }), 'match-shift', 'SHIFT_NOT_FOUND');
  });
  it('event targeting a non-existent assetId -> match-asset / ASSET_NOT_FOUND', () => {
    expectC7Error(() => applySimulatedEvent(loaded(), { ...event('SENSOR_SPIKE'), assetId: 'FIXTURE:ASSET-GHOST' }), 'match-asset', 'ASSET_NOT_FOUND');
  });
  it('event targeting a non-existent stepId -> match-step / STEP_NOT_FOUND', () => {
    expectC7Error(() => applySimulatedEvent(loaded(), { ...event('SENSOR_SPIKE'), payload: { stepId: 'step-99', sensorValue: 1 } }), 'match-step', 'STEP_NOT_FOUND');
  });
  it('SOP_VERSION_BUMP with a different sopId -> match-sop / SOP_MISMATCH', () => {
    expectC7Error(
      () => applySimulatedEvent(loaded(), { ...event('SOP_VERSION_BUMP'), payload: { sopId: 'FIXTURE:SOP-OTHER', newVersion: '2.2', changedStepIds: [] } }),
      'match-sop',
      'SOP_MISMATCH',
    );
  });
  it('SOP_VERSION_BUMP to the current latestApprovedVersion (2.1) -> apply-event / VERSION_UNCHANGED', () => {
    expectC7Error(
      () => applySimulatedEvent(loaded(), { ...event('SOP_VERSION_BUMP'), payload: { sopId: 'FIXTURE:SOP-403', newVersion: '2.1', changedStepIds: [] } }),
      'apply-event',
      'VERSION_UNCHANGED',
    );
  });
  it('LATE_SIGN_OFF with negative lateMinutes -> validate-event / EVENT_INVALID', () => {
    expectC7Error(() => applySimulatedEvent(loaded(), { ...event('LATE_SIGN_OFF'), payload: { stepId: 'step-1', lateMinutes: -1 } }), 'validate-event', 'EVENT_INVALID');
  });
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('SENSOR_SPIKE with non-finite sensorValue %s -> validate-event / EVENT_INVALID', (sensorValue) => {
    expectC7Error(() => applySimulatedEvent(loaded(), { ...event('SENSOR_SPIKE'), payload: { stepId: 'step-1', sensorValue } }), 'validate-event', 'EVENT_INVALID');
  });
  it('invalid input preset (dangling activeShift.assetId) -> validate-preset / PRESET_INVALID', () => {
    const broken = clone(loaded());
    broken.activeShift.assetId = 'FIXTURE:ASSET-GHOST';
    expectC7Error(() => applySimulatedEvent(broken, event('SENSOR_SPIKE')), 'validate-preset', 'PRESET_INVALID');
  });
});

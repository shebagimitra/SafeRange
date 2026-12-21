// C7 Seed & Judge Sandbox adversarial and property-based tests (fast-check). Derived from build guide section 6 (C7)
// and contract 11 only. These stay permanently in tests/adversarial/.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applySimulatedEvent, parseIndustryPreset } from '../../src/components/seed-sandbox/index';
import { IndustryPresetSchema, SimulatedEventSchema, type IndustryPreset } from '../../src/contracts/sandbox';
import { SafeRangeError } from '../../src/shared/errors';
import presetFixture from '../fixtures/preset.fixture.json';

const SHIFT = 'FIXTURE:SHIFT-403';
const ASSET = 'FIXTURE:ASSET-RB-01';

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}
function fresh(): IndustryPreset {
  return parseIndustryPreset(structuredClone(presetFixture));
}
function expectC7Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C7:${step}\\] ${code}:`));
}
// ---- arbitraries -------------------------------------------------------------------------------------------------
const stepIdArb = fc.constantFrom('step-1', 'step-2');
const lateSignOffArb = fc.record({
  type: fc.constant('LATE_SIGN_OFF'),
  shiftId: fc.constant(SHIFT),
  assetId: fc.constant(ASSET),
  payload: fc.record({ stepId: fc.constant('step-1'), lateMinutes: fc.integer({ min: 0, max: 600 }) }),
});
const sensorSpikeArb = fc.record({
  type: fc.constant('SENSOR_SPIKE'),
  shiftId: fc.constant(SHIFT),
  assetId: fc.constant(ASSET),
  payload: fc.record({ stepId: stepIdArb, sensorValue: fc.double({ min: -1000, max: 1000, noNaN: true }) }),
});
const versionBumpArb = fc.record({
  type: fc.constant('SOP_VERSION_BUMP'),
  shiftId: fc.constant(SHIFT),
  assetId: fc.constant(ASSET),
  payload: fc.record({
    sopId: fc.constant('FIXTURE:SOP-403'),
    newVersion: fc.integer({ min: 22, max: 99 }).map((minor) => `2.${minor}`),
    changedStepIds: fc.subarray(['step-1', 'step-2']),
  }),
});
const missedCheckArb = fc.record({
  type: fc.constant('MISSED_CHECK'),
  shiftId: fc.constant(SHIFT),
  assetId: fc.constant(ASSET),
  payload: fc.record({ stepId: stepIdArb }),
});
const validEventArb = fc.oneof(lateSignOffArb, sensorSpikeArb, versionBumpArb, missedCheckArb);

describe('C7 adversarial: properties over valid events', () => {
  it('every valid event yields a schema-valid preset and the generated events satisfy SimulatedEventSchema', () => {
    fc.assert(
      fc.property(validEventArb, (event) => {
        expect(() => SimulatedEventSchema.parse(event)).not.toThrow();
        expect(() => IndustryPresetSchema.parse(applySimulatedEvent(fresh(), event))).not.toThrow();
      }),
    );
  });
  it('is deterministic: same preset and event give deeply equal results', () => {
    fc.assert(
      fc.property(validEventArb, (event) => {
        expect(applySimulatedEvent(fresh(), event)).toEqual(applySimulatedEvent(fresh(), event));
      }),
    );
  });
  it('never mutates a deep-frozen input preset or a deep-frozen event, and returns a new object', () => {
    fc.assert(
      fc.property(validEventArb, (event) => {
        const frozenPreset = deepFreeze(fresh());
        const snapshot = structuredClone(frozenPreset);
        const frozenEvent = deepFreeze(structuredClone(event));
        const result = applySimulatedEvent(frozenPreset, frozenEvent);
        expect(frozenPreset).toEqual(snapshot);
        expect(result).not.toBe(frozenPreset);
      }),
    );
  });
  it('never touches assets, heartbeats, twgLinks or presetId', () => {
    fc.assert(
      fc.property(validEventArb, (event) => {
        const base = fresh();
        const result = applySimulatedEvent(base, event);
        expect(result.assets).toEqual(base.assets);
        expect(result.heartbeats).toEqual(base.heartbeats);
        expect(result.twgLinks).toEqual(base.twgLinks);
        expect(result.presetId).toBe(base.presetId);
      }),
    );
  });
  it('SENSOR_SPIKE only changes the targeted step sensorValue (negative values included, allowed by schema)', () => {
    fc.assert(
      fc.property(sensorSpikeArb, (event) => {
        const base = fresh();
        const result = applySimulatedEvent(base, event);
        const expected = structuredClone(base);
        const step = expected.activeShift.steps.find((s) => s.stepId === event.payload.stepId);
        if (step === undefined) {
          throw new Error('step missing');
        }
        step.sensorValue = event.payload.sensorValue;
        expect(result).toEqual(expected);
      }),
    );
  });
});

describe('C7 adversarial: empty heartbeats', () => {
  it('parseIndustryPreset accepts empty heartbeats', () => {
    expect(parseIndustryPreset({ ...structuredClone(presetFixture), heartbeats: [] }).heartbeats).toEqual([]);
  });
  it('applySimulatedEvent handles empty heartbeats for every event type and keeps them empty', () => {
    fc.assert(
      fc.property(validEventArb, (event) => {
        const base = parseIndustryPreset({ ...structuredClone(presetFixture), heartbeats: [] });
        const result = applySimulatedEvent(deepFreeze(base), event);
        expect(result.heartbeats).toEqual([]);
        expect(() => IndustryPresetSchema.parse(result)).not.toThrow();
      }),
    );
  });
});

describe('C7 adversarial: invalid events are rejected loudly', () => {
  it.each([null, undefined, 0, 'LATE_SIGN_OFF', [], {}])('non-event value %j -> validate-event / EVENT_INVALID', (bad) => {
    expectC7Error(() => applySimulatedEvent(fresh(), bad), 'validate-event', 'EVENT_INVALID');
  });
  it('random arbitrary values never succeed silently and always throw SafeRangeError', () => {
    fc.assert(
      fc.property(fc.anything(), (junk) => {
        expectC7Error(() => applySimulatedEvent(fresh(), junk), 'validate-event', 'EVENT_INVALID');
      }),
    );
  });
  it('unknown event type strings -> validate-event / EVENT_INVALID', () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !['LATE_SIGN_OFF', 'SENSOR_SPIKE', 'SOP_VERSION_BUMP', 'MISSED_CHECK'].includes(s)),
        (type) => {
          expectC7Error(
            () => applySimulatedEvent(fresh(), { type, shiftId: SHIFT, assetId: ASSET, payload: { stepId: 'step-1' } }),
            'validate-event',
            'EVENT_INVALID',
          );
        },
      ),
    );
  });
  it('extra keys on event or payload are rejected (strict schema)', () => {
    expectC7Error(
      () => applySimulatedEvent(fresh(), { type: 'MISSED_CHECK', shiftId: SHIFT, assetId: ASSET, payload: { stepId: 'step-1' }, extra: true }),
      'validate-event',
      'EVENT_INVALID',
    );
    expectC7Error(
      () => applySimulatedEvent(fresh(), { type: 'MISSED_CHECK', shiftId: SHIFT, assetId: ASSET, payload: { stepId: 'step-1', extra: true } }),
      'validate-event',
      'EVENT_INVALID',
    );
  });
  it('negative lateMinutes always rejected -> validate-event / EVENT_INVALID', () => {
    fc.assert(
      fc.property(fc.double({ max: -1e-9, noNaN: true, noDefaultInfinity: true }), (lateMinutes) => {
        expectC7Error(
          () => applySimulatedEvent(fresh(), { type: 'LATE_SIGN_OFF', shiftId: SHIFT, assetId: ASSET, payload: { stepId: 'step-1', lateMinutes } }),
          'validate-event',
          'EVENT_INVALID',
        );
      }),
    );
  });
  it('non-finite sensor values always rejected -> validate-event / EVENT_INVALID', () => {
    fc.assert(
      fc.property(fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY), (sensorValue) => {
        expectC7Error(
          () => applySimulatedEvent(fresh(), { type: 'SENSOR_SPIKE', shiftId: SHIFT, assetId: ASSET, payload: { stepId: 'step-1', sensorValue } }),
          'validate-event',
          'EVENT_INVALID',
        );
      }),
    );
  });
  it('unknown shiftId -> match-shift / SHIFT_NOT_FOUND; unknown assetId -> match-asset / ASSET_NOT_FOUND', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0 && s !== SHIFT && s !== ASSET),
        (id) => {
          expectC7Error(
            () => applySimulatedEvent(fresh(), { type: 'MISSED_CHECK', shiftId: id, assetId: ASSET, payload: { stepId: 'step-1' } }),
            'match-shift',
            'SHIFT_NOT_FOUND',
          );
          expectC7Error(
            () => applySimulatedEvent(fresh(), { type: 'MISSED_CHECK', shiftId: SHIFT, assetId: id, payload: { stepId: 'step-1' } }),
            'match-asset',
            'ASSET_NOT_FOUND',
          );
        },
      ),
    );
  });
  it('SOP_VERSION_BUMP to the same version -> apply-event / VERSION_UNCHANGED, input untouched', () => {
    const frozen = deepFreeze(fresh());
    expectC7Error(
      () =>
        applySimulatedEvent(frozen, {
          type: 'SOP_VERSION_BUMP',
          shiftId: SHIFT,
          assetId: ASSET,
          payload: { sopId: 'FIXTURE:SOP-403', newVersion: frozen.sop.latestApprovedVersion, changedStepIds: [] },
        }),
      'apply-event',
      'VERSION_UNCHANGED',
    );
  });
  it('unknown stepId -> match-step / STEP_NOT_FOUND', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0 && s !== 'step-1' && s !== 'step-2'),
        (stepId) => {
          expectC7Error(
            () => applySimulatedEvent(fresh(), { type: 'MISSED_CHECK', shiftId: SHIFT, assetId: ASSET, payload: { stepId } }),
            'match-step',
            'STEP_NOT_FOUND',
          );
        },
      ),
    );
  });
});

describe('C7 adversarial: parseIndustryPreset rejects junk', () => {
  it('arbitrary values never parse and always throw validate / PRESET_INVALID', () => {
    fc.assert(
      fc.property(fc.anything(), (junk) => {
        expectC7Error(() => parseIndustryPreset(junk), 'validate', 'PRESET_INVALID');
      }),
    );
  });
  it('any presetId outside chemical/nuclear/explosives is rejected', () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !['chemical', 'nuclear', 'explosives'].includes(s)),
        (presetId) => {
          expectC7Error(() => parseIndustryPreset({ ...structuredClone(presetFixture), presetId }), 'validate', 'PRESET_INVALID');
        },
      ),
    );
  });
  it('parsing a deep-frozen raw preset does not throw and does not mutate it', () => {
    const frozen = deepFreeze(structuredClone(presetFixture));
    expect(() => parseIndustryPreset(frozen)).not.toThrow();
    expect(frozen).toEqual(presetFixture);
  });
});

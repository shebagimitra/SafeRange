/**
 * PURPOSE: C7 Seed & Judge Sandbox. Validates industry preset JSON and deterministically applies Judge Sandbox simulated events to a preset copy.
 * INPUT: unknown preset data (seed JSON via C8), a validated IndustryPreset, and an unknown simulated event (from C9 via C8).
 * OUTPUT: validated IndustryPreset; applying an event returns a new preset and never mutates the input.
 * CALLED BY: src/handlers/* (C8: loadDemoPreset, injectSimulatedEvent).
 * CALLS: zod, src/contracts/sandbox.ts, src/shared/errors.ts, src/shared/logger.ts.
 * IF IT BREAKS CHECK: tests/components/seed-sandbox.test.ts, tests/adversarial/seed-sandbox.adv.test.ts, and the 'C7' log lines.
 */
import { z } from 'zod';
import {
  IndustryPresetSchema,
  SimulatedEventSchema,
  type IndustryPreset,
  type SimulatedEvent,
} from '../../contracts/sandbox';
import type { ShiftStep } from '../../contracts/shift';
import { SafeRangeError } from '../../shared/errors';
import { createLogger } from '../../shared/logger';

const logger = createLogger('C7');

const MS_PER_MINUTE = 60_000;
/** Deterministic operator recorded when a simulated late sign-off lands on a step nobody has signed. */
const SANDBOX_OPERATOR_ID = 'sandbox-operator';

/**
 * Validate raw seed data as a complete industry preset (chemical, nuclear, explosives).
 * Rejects unknown presetId, empty assets, extra keys, a dangling activeShift.assetId, and an activeShift.sopId that differs from sop.sopId.
 * IN: raw: unknown (seed JSON or Forge Storage payload).
 * OUT: IndustryPreset validated against IndustryPresetSchema; a new object that does not alias raw.
 * FAILS-WITH: SafeRangeError('C7', 'validate', 'PRESET_INVALID').
 */
export function parseIndustryPreset(raw: unknown): IndustryPreset {
  const parsed = IndustryPresetSchema.safeParse(raw);
  if (!parsed.success) {
    throw fail('validate', 'PRESET_INVALID', z.prettifyError(parsed.error), parsed.error);
  }
  logger.info('validate', 'industry preset loaded', { presetId: parsed.data.presetId, assetCount: parsed.data.assets.length });
  return parsed.data;
}

/**
 * Apply one Judge Sandbox event to a copy of the preset and return the copy.
 * LATE_SIGN_OFF sets the step completedAtIso to scheduledAtIso + lateMinutes; a step with no operatorId gets 'sandbox-operator'.
 * SENSOR_SPIKE sets the step sensorValue.
 * SOP_VERSION_BUMP sets sop.latestApprovedVersion and sop.changedStepIds; the shift's sopVersionUsed is left unchanged.
 * MISSED_CHECK resets the step completedAtIso, operatorId and sensorValue to null.
 * IN: preset: IndustryPreset (re-validated, never mutated); event: unknown (parsed as SimulatedEvent).
 * OUT: new IndustryPreset validated against IndustryPresetSchema.
 * FAILS-WITH: SafeRangeError('C7', 'validate-preset', 'PRESET_INVALID'); ('C7', 'validate-event', 'EVENT_INVALID');
 *             ('C7', 'match-shift', 'SHIFT_NOT_FOUND'); ('C7', 'match-asset', 'ASSET_NOT_FOUND'); ('C7', 'match-step', 'STEP_NOT_FOUND');
 *             ('C7', 'match-sop', 'SOP_MISMATCH'); ('C7', 'apply-event', 'VERSION_UNCHANGED' | 'TIMESTAMP_INVALID');
 *             ('C7', 'validate-output', 'OUTPUT_INVALID') if the result breaks the contract.
 */
export function applySimulatedEvent(preset: IndustryPreset, event: unknown): IndustryPreset {
  const presetParsed = IndustryPresetSchema.safeParse(preset);
  if (!presetParsed.success) {
    throw fail('validate-preset', 'PRESET_INVALID', z.prettifyError(presetParsed.error), presetParsed.error);
  }
  const eventParsed = SimulatedEventSchema.safeParse(event);
  if (!eventParsed.success) {
    throw fail('validate-event', 'EVENT_INVALID', z.prettifyError(eventParsed.error), eventParsed.error);
  }
  const next = presetParsed.data;
  const valid = eventParsed.data;
  logger.info('apply-event', 'applying simulated event', { type: valid.type, shiftId: valid.shiftId, assetId: valid.assetId });

  matchTargets(next, valid);
  applyEvent(next, valid);

  const output = IndustryPresetSchema.safeParse(next);
  if (!output.success) {
    throw fail('validate-output', 'OUTPUT_INVALID', z.prettifyError(output.error), output.error);
  }
  logger.info('apply-event', 'simulated event applied', { type: valid.type });
  return output.data;
}

/** The event must target the preset's active shift and that shift's asset. */
function matchTargets(preset: IndustryPreset, event: SimulatedEvent): void {
  if (event.shiftId !== preset.activeShift.shiftId) {
    throw fail('match-shift', 'SHIFT_NOT_FOUND', `shift ${event.shiftId} is not the active shift ${preset.activeShift.shiftId}`);
  }
  if (event.assetId !== preset.activeShift.assetId) {
    throw fail('match-asset', 'ASSET_NOT_FOUND', `asset ${event.assetId} is not the active shift asset ${preset.activeShift.assetId}`);
  }
}

/** Mutates `preset`, which is always the private copy produced by Zod parsing, never the caller's object. */
function applyEvent(preset: IndustryPreset, event: SimulatedEvent): void {
  switch (event.type) {
    case 'LATE_SIGN_OFF': {
      const step = findStep(preset, event.payload.stepId);
      const completedMs = Date.parse(step.scheduledAtIso) + event.payload.lateMinutes * MS_PER_MINUTE;
      const completed = new Date(completedMs);
      if (Number.isNaN(completed.getTime())) {
        throw fail('apply-event', 'TIMESTAMP_INVALID', `late sign-off of ${event.payload.lateMinutes} min is outside the representable date range`);
      }
      step.completedAtIso = completed.toISOString().replace('.000Z', 'Z');
      // A signed step needs an operator (ShiftRecordSchema); a simulated sign-off on an unsigned step gets a fixed sandbox operator.
      step.operatorId ??= SANDBOX_OPERATOR_ID;
      return;
    }
    case 'SENSOR_SPIKE': {
      findStep(preset, event.payload.stepId).sensorValue = event.payload.sensorValue;
      return;
    }
    case 'SOP_VERSION_BUMP': {
      const { sopId, newVersion, changedStepIds } = event.payload;
      if (sopId !== preset.sop.sopId) {
        throw fail('match-sop', 'SOP_MISMATCH', `event sopId ${sopId} does not match preset sop ${preset.sop.sopId}`);
      }
      for (const stepId of changedStepIds) {
        findStep(preset, stepId);
      }
      if (newVersion === preset.sop.latestApprovedVersion) {
        throw fail('apply-event', 'VERSION_UNCHANGED', `SOP ${sopId} is already at version ${newVersion}`);
      }
      preset.sop.latestApprovedVersion = newVersion;
      preset.sop.changedStepIds = [...changedStepIds];
      return;
    }
    case 'MISSED_CHECK': {
      const step = findStep(preset, event.payload.stepId);
      step.completedAtIso = null;
      step.operatorId = null;
      step.sensorValue = null;
      return;
    }
  }
}

function findStep(preset: IndustryPreset, stepId: string): ShiftStep {
  const step = preset.activeShift.steps.find((candidate) => candidate.stepId === stepId);
  if (step === undefined) {
    throw fail('match-step', 'STEP_NOT_FOUND', `step ${stepId} is not in shift ${preset.activeShift.shiftId}`);
  }
  return step;
}

function fail(step: string, code: string, message: string, cause?: unknown): SafeRangeError {
  logger.error(step, message, { code });
  return new SafeRangeError('C7', step, code, message, cause === undefined ? {} : { cause });
}

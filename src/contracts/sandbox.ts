/**
 * PURPOSE: Contract 11 SimulatedEvent and IndustryPreset: judge-sandbox events and complete demo presets.
 * INPUT: unknown data from the Judge Sandbox UI (C9) or seed/*.json.
 * OUTPUT: SimulatedEventSchema, IndustryPresetSchema and inferred types.
 * CALLED BY: C7 Seed & Sandbox, C8, C9.
 * CALLS: zod, src/contracts/common.ts, asset.ts, sop.ts, heartbeat.ts, shift.ts, twg.ts.
 * IF IT BREAKS CHECK: tests/contracts.test.ts
 */
import { z } from 'zod';
import { AssetStatusSchema } from './asset';
import { FiniteNumber, NonEmptyString } from './common';
import { HeartbeatRecordSchema } from './heartbeat';
import { ShiftRecordSchema } from './shift';
import { SopMetadataSchema } from './sop';
import { TwgLinkSchema } from './twg';

const EventBase = {
  shiftId: NonEmptyString,
  assetId: NonEmptyString,
};

export const LateSignOffEventSchema = z.strictObject({
  ...EventBase,
  type: z.literal('LATE_SIGN_OFF'),
  payload: z.strictObject({ stepId: NonEmptyString, lateMinutes: FiniteNumber.nonnegative() }),
});

export const SensorSpikeEventSchema = z.strictObject({
  ...EventBase,
  type: z.literal('SENSOR_SPIKE'),
  payload: z.strictObject({ stepId: NonEmptyString, sensorValue: FiniteNumber }),
});

export const SopVersionBumpEventSchema = z.strictObject({
  ...EventBase,
  type: z.literal('SOP_VERSION_BUMP'),
  payload: z.strictObject({ sopId: NonEmptyString, newVersion: NonEmptyString, changedStepIds: z.array(NonEmptyString) }),
});

export const MissedCheckEventSchema = z.strictObject({
  ...EventBase,
  type: z.literal('MISSED_CHECK'),
  payload: z.strictObject({ stepId: NonEmptyString }),
});

export const SimulatedEventSchema = z.discriminatedUnion('type', [
  LateSignOffEventSchema,
  SensorSpikeEventSchema,
  SopVersionBumpEventSchema,
  MissedCheckEventSchema,
]);
export type SimulatedEvent = z.infer<typeof SimulatedEventSchema>;

export const PresetIdSchema = z.enum(['chemical', 'nuclear', 'explosives']);
export type PresetId = z.infer<typeof PresetIdSchema>;

export const IndustryPresetSchema = z
  .strictObject({
    presetId: PresetIdSchema,
    assets: z.array(AssetStatusSchema).min(1),
    sop: SopMetadataSchema,
    heartbeats: z.array(HeartbeatRecordSchema),
    activeShift: ShiftRecordSchema,
    twgLinks: z.array(TwgLinkSchema),
  })
  .superRefine((preset, ctx) => {
    if (!preset.assets.some((asset) => asset.assetId === preset.activeShift.assetId)) {
      ctx.addIssue({ code: 'custom', path: ['activeShift', 'assetId'], message: 'activeShift.assetId must exist in assets' });
    }
    if (preset.activeShift.sopId !== preset.sop.sopId) {
      ctx.addIssue({ code: 'custom', path: ['activeShift', 'sopId'], message: 'activeShift.sopId must match sop.sopId' });
    }
  });
export type IndustryPreset = z.infer<typeof IndustryPresetSchema>;

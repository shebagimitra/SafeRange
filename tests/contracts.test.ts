import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  AssetStatusSchema,
  DriftAssessmentSchema,
  HeartbeatRecordSchema,
  IndustryPresetSchema,
  ReadinessReportSchema,
  ShiftRecordSchema,
  SimulatedEventSchema,
  SopCheckResultSchema,
  SopMetadataSchema,
  TwgLinkSchema,
  ValidationDecisionSchema,
  WaiverRecordSchema,
} from '../src/contracts';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));

function loadFixture(fileName: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, fileName), 'utf8'));
}

/** Every fixture file must be listed here; the coverage test below fails on any unlisted file. */
const FIXTURE_SCHEMAS: Record<string, z.ZodType> = {
  'asset.fixture.json': AssetStatusSchema,
  'sop.fixture.json': SopMetadataSchema,
  'shift.fixture.json': ShiftRecordSchema,
  'heartbeats.fixture.json': HeartbeatRecordSchema.array().length(6),
  'drift.fixture.json': DriftAssessmentSchema,
  'sop-check.fixture.json': SopCheckResultSchema,
  'twg.fixture.json': TwgLinkSchema.array().min(1),
  'readiness.fixture.json': ReadinessReportSchema,
  'waiver.fixture.json': WaiverRecordSchema,
  'validation.fixture.json': ValidationDecisionSchema,
  'simulated-events.fixture.json': SimulatedEventSchema.array().min(1),
  'preset.fixture.json': IndustryPresetSchema,
};

/**
 * String fields exempt from the FIXTURE: prefix: enum values, ISO timestamps/dates (schema-constrained formats),
 * SOP version strings and step ids (kept literal as specified in build_guide.md Section 1, e.g. "2.1", "step-1").
 */
const PREFIX_EXEMPT_KEYS = new Set([
  'operationalState', 'stage', 'auditStatus', 'status', 'targetType', 'code', 'type', 'presetId',
  'latestApprovedVersion', 'sopVersionUsed', 'usedVersion', 'newVersion',
  'stepId', 'requiredStepIds', 'changedStepIds', 'affectedStepIds', 'missingStepIds',
]);

function unprefixedStrings(value: unknown, key: string, path: string): string[] {
  if (typeof value === 'string') {
    if (PREFIX_EXEMPT_KEYS.has(key) || key.endsWith('Iso')) return [];
    return value.startsWith('FIXTURE:') ? [] : [`${path} = ${JSON.stringify(value)}`];
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => unprefixedStrings(item, key, `${path}[${index}]`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([childKey, child]) => unprefixedStrings(child, childKey, `${path}.${childKey}`));
  }
  return [];
}

describe('fixtures', () => {
  it('every fixture file in tests/fixtures/ has a schema mapping', () => {
    const files = readdirSync(FIXTURE_DIR).filter((name) => name.endsWith('.json')).sort();
    expect(files).toEqual(Object.keys(FIXTURE_SCHEMAS).sort());
  });

  it.each(Object.entries(FIXTURE_SCHEMAS))('%s validates against its Zod schema', (fileName, schema) => {
    const result = schema.safeParse(loadFixture(fileName));
    expect(result.error?.issues ?? []).toEqual([]);
    expect(result.success).toBe(true);
  });

  it.each(Object.keys(FIXTURE_SCHEMAS))('%s prefixes every free-text field with FIXTURE:', (fileName) => {
    expect(unprefixedStrings(loadFixture(fileName), '', '$')).toEqual([]);
  });
});

type Json = Record<string, unknown>;
const fixtureObject = (fileName: string): Json => structuredClone(loadFixture(fileName)) as Json;

/** One mutated fixture per contract invariant; each must be rejected. */
const INVARIANT_VIOLATIONS: Array<[string, z.ZodType, () => unknown]> = [
  ['AssetStatus: non-ISO calibrationDueIso', AssetStatusSchema, () => ({ ...fixtureObject('asset.fixture.json'), calibrationDueIso: '30/06/2027' })],
  ['AssetStatus: unknown field rejected (strict)', AssetStatusSchema, () => ({ ...fixtureObject('asset.fixture.json'), extra: 1 })],
  ['SopMetadata: duplicate requiredStepIds', SopMetadataSchema, () => ({ ...fixtureObject('sop.fixture.json'), requiredStepIds: ['step-1', 'step-1'] })],
  ['SopMetadata: changedStepIds not a subset', SopMetadataSchema, () => ({ ...fixtureObject('sop.fixture.json'), changedStepIds: ['step-9'] })],
  ['SopMetadata: empty version', SopMetadataSchema, () => ({ ...fixtureObject('sop.fixture.json'), latestApprovedVersion: ' ' })],
  ['ShiftRecord: order not starting at 1', ShiftRecordSchema, () => {
    const shift = fixtureObject('shift.fixture.json');
    const steps = shift['steps'] as Json[];
    return { ...shift, steps: steps.map((step, index) => ({ ...step, order: index + 2 })) };
  }],
  ['ShiftRecord: duplicate stepId', ShiftRecordSchema, () => {
    const shift = fixtureObject('shift.fixture.json');
    const steps = shift['steps'] as Json[];
    return { ...shift, steps: steps.map((step) => ({ ...step, stepId: 'step-1' })) };
  }],
  ['ShiftRecord: completed step without operator', ShiftRecordSchema, () => {
    const shift = fixtureObject('shift.fixture.json');
    const steps = shift['steps'] as Json[];
    return { ...shift, steps: steps.map((step) => ({ ...step, operatorId: null })) };
  }],
  ['HeartbeatRecord: missing steps but OK', HeartbeatRecordSchema, () => ({ ...(loadFixture('heartbeats.fixture.json') as Json[])[0], missingStepIds: ['step-2'] })],
  ['HeartbeatRecord: negative lateMinutes', HeartbeatRecordSchema, () => ({ ...(loadFixture('heartbeats.fixture.json') as Json[])[0], lateMinutes: -1 })],
  ['DriftAssessment: drift without reasons', DriftAssessmentSchema, () => ({ ...fixtureObject('drift.fixture.json'), reasons: [] })],
  ['DriftAssessment: windowDays 0 with drift', DriftAssessmentSchema, () => ({ ...fixtureObject('drift.fixture.json'), windowDays: 0 })],
  ['SopCheckResult: gap flag disagrees with versions', SopCheckResultSchema, () => ({ ...fixtureObject('sop-check.fixture.json'), revisionGapDetected: false })],
  ['TwgLink: http url', TwgLinkSchema, () => ({ ...(loadFixture('twg.fixture.json') as Json[])[0], url: 'http://example.com' })],
  ['ReadinessReport: FAIL check but REVIEW_REQUIRED', ReadinessReportSchema, () => ({ ...fixtureObject('readiness.fixture.json'), status: 'REVIEW_REQUIRED' })],
  ['ReadinessReport: humanActionRequired false', ReadinessReportSchema, () => ({ ...fixtureObject('readiness.fixture.json'), humanActionRequired: false })],
  ['WaiverRecord: self-approval', WaiverRecordSchema, () => ({ ...fixtureObject('waiver.fixture.json'), approvedBy: 'FIXTURE:op-1' })],
  ['WaiverRecord: APPROVED without expiry', WaiverRecordSchema, () => ({ ...fixtureObject('waiver.fixture.json'), expiresAtIso: null })],
  ['WaiverRecord: expiry not after creation', WaiverRecordSchema, () => ({ ...fixtureObject('waiver.fixture.json'), expiresAtIso: '2026-12-20T06:30:00Z' })],
  ['WaiverRecord: reason under 10 chars', WaiverRecordSchema, () => ({ ...fixtureObject('waiver.fixture.json'), reason: 'FIXTURE:' })],
  ['ValidationDecision: blocked but allowed', ValidationDecisionSchema, () => ({ ...fixtureObject('validation.fixture.json'), allowed: true })],
  ['SimulatedEvent: unknown type', SimulatedEventSchema, () => ({ ...(loadFixture('simulated-events.fixture.json') as Json[])[0], type: 'EXPLODE' })],
  ['IndustryPreset: activeShift asset not in assets', IndustryPresetSchema, () => {
    const preset = fixtureObject('preset.fixture.json');
    return { ...preset, activeShift: { ...(preset['activeShift'] as Json), assetId: 'FIXTURE:ASSET-XX' } };
  }],
  ['IndustryPreset: activeShift sopId mismatch', IndustryPresetSchema, () => {
    const preset = fixtureObject('preset.fixture.json');
    return { ...preset, activeShift: { ...(preset['activeShift'] as Json), sopId: 'FIXTURE:SOP-999' } };
  }],
];

describe('contract invariants reject violations', () => {
  it.each(INVARIANT_VIOLATIONS)('%s', (_label, schema, build) => {
    expect(schema.safeParse(build()).success).toBe(false);
  });
});

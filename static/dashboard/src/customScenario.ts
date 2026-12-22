/**
 * Client-side helpers for Custom mode: asset id suggestion, the example plant, the Rovo setup prompt and an input pre-check.
 * The pre-check only gives instant feedback. The backend (saveCustomScenario, CustomScenarioInputSchema) is the authority and validates again.
 */
import type { CustomScenarioInput } from './types';

export const MAX_STEPS = 6;
export const MIN_STEPS = 2;
const SAFE_ID = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;
const STEP_ID = /^[A-Z][A-Z0-9_-]{0,15}$/;
const VERSION = /^v?\d+(\.\d+){0,2}$/i;
const PRINTABLE = /^[\x20-\x7E]+$/;

/** "Boiler 3" -> "BOILER-03"; always upper-case, hyphen separated, at most 32 characters. */
export function suggestAssetId(name: string): string {
  const base = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-(\d)$/, '-0$1')
    .slice(0, 32)
    .replace(/-+$/, '');
  return base;
}

export const EXAMPLE_PLANT: CustomScenarioInput = {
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
    { stepId: 'S1', title: 'Confirm compressor ID on the shift record', dueOffsetMinutes: 60 },
    { stepId: 'S2', title: 'Record discharge pressure', dueOffsetMinutes: 120 },
    { stepId: 'S3', title: 'Walk down ammonia leak detectors', dueOffsetMinutes: 180 },
  ],
};

/** Prompt that makes Rovo interview the user and answer with only the JSON SafeRange imports. */
export const ROVO_SETUP_PROMPT = `You are helping me set up my own plant in SafeRange (a drift-aware safety compliance dashboard). A human supervisor always makes the final safety decision; you only draft the setup data.
Interview me with short plain-English questions, one or two at a time: facility, batch or shift, the main piece of equipment, its key sensor and safe upper limit, the SOP and its versions, whether I want a clean starting history or a sample rising drift, and 2 to 6 checklist steps with how many minutes from now each is due.
When you have everything, reply with ONLY one JSON object in a code block, no other text, exactly in this shape:
{
  "facilityName": "3-80 printable ASCII characters",
  "batchName": "3-80 characters",
  "assetId": "UPPERCASE letters, digits, - or _ (2-32 chars, e.g. BOILER-03)",
  "assetName": "3-80 characters",
  "sensorName": "2-50 characters, e.g. Discharge pressure (psi)",
  "sensorUpperLimit": 250,
  "sopId": "UPPERCASE letters, digits, - or _ (2-32 chars, e.g. SOP-BOILER-01)",
  "sopTitle": "3-100 characters",
  "sopVersionUsed": "v1.0",
  "sopLatestVersion": "v1.0",
  "baselineMode": "CLEAN",
  "steps": [
    { "stepId": "S1", "title": "3-80 characters", "dueOffsetMinutes": 60 }
  ]
}
Rules: sensorUpperLimit is a positive number. baselineMode is "CLEAN" (all-green history) or "DRIFT_WARNING" (sample rising lateness). steps has 2 to 6 items with stepId S1, S2, ... and dueOffsetMinutes as a whole number from 15 to 720. Use plain ASCII only.`;

export interface Validation {
  input: CustomScenarioInput | null;
  errors: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const TOP_KEYS = ['facilityName', 'batchName', 'assetId', 'assetName', 'sensorName', 'sensorUpperLimit', 'sopId', 'sopTitle', 'sopVersionUsed', 'sopLatestVersion', 'baselineMode', 'steps'];

function text(raw: Record<string, unknown>, key: string, min: number, max: number, errors: string[], prefix = ''): string {
  const value = raw[key];
  if (typeof value !== 'string') {
    errors.push(`${prefix}${key}: required text`);
    return '';
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) errors.push(`${prefix}${key}: ${min}-${max} characters`);
  else if (!PRINTABLE.test(trimmed)) errors.push(`${prefix}${key}: plain ASCII characters only`);
  return trimmed;
}

/** Instant pre-check of raw (form or pasted JSON) data. Missing step ids are filled as S1..S6 in order. */
export function validateCustomInput(raw: unknown): Validation {
  if (!isRecord(raw)) return { input: null, errors: ['Expected a JSON object.'] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (!TOP_KEYS.includes(key)) errors.push(`${key}: unknown field`);
  const facilityName = text(raw, 'facilityName', 3, 80, errors);
  const batchName = text(raw, 'batchName', 3, 80, errors);
  const assetId = text(raw, 'assetId', 2, 32, errors);
  if (assetId !== '' && !SAFE_ID.test(assetId)) errors.push('assetId: use A-Z, 0-9, - or _ (2-32 chars), e.g. BOILER-03');
  const assetName = text(raw, 'assetName', 3, 80, errors);
  const sensorName = text(raw, 'sensorName', 2, 50, errors);
  const limit = raw['sensorUpperLimit'];
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) errors.push('sensorUpperLimit: a positive number');
  const sopId = text(raw, 'sopId', 2, 32, errors);
  if (sopId !== '' && !SAFE_ID.test(sopId)) errors.push('sopId: use A-Z, 0-9, - or _ (2-32 chars), e.g. SOP-BOILER-01');
  const sopTitle = text(raw, 'sopTitle', 3, 100, errors);
  const used = text(raw, 'sopVersionUsed', 1, 20, errors);
  const latest = text(raw, 'sopLatestVersion', 1, 20, errors);
  if (used !== '' && !VERSION.test(used)) errors.push('sopVersionUsed: a version such as v1.0');
  if (latest !== '' && !VERSION.test(latest)) errors.push('sopLatestVersion: a version such as v1.1');
  const baselineMode = raw['baselineMode'];
  if (baselineMode !== 'CLEAN' && baselineMode !== 'DRIFT_WARNING') errors.push('baselineMode: CLEAN or DRIFT_WARNING');
  const stepsRaw = raw['steps'];
  const steps: CustomScenarioInput['steps'] = [];
  if (!Array.isArray(stepsRaw) || stepsRaw.length < MIN_STEPS || stepsRaw.length > MAX_STEPS) {
    errors.push(`steps: ${MIN_STEPS} to ${MAX_STEPS} checklist steps`);
  } else {
    stepsRaw.forEach((entry: unknown, index) => {
      if (!isRecord(entry)) {
        errors.push(`steps[${index}]: expected an object`);
        return;
      }
      const id = typeof entry['stepId'] === 'string' && entry['stepId'].trim() !== '' ? entry['stepId'].trim() : `S${index + 1}`;
      if (!STEP_ID.test(id)) errors.push(`steps[${index}].stepId: a short id such as S1`);
      const title = text(entry, 'title', 3, 80, errors, `steps[${index}].`);
      const due = entry['dueOffsetMinutes'];
      if (typeof due !== 'number' || !Number.isInteger(due) || due < 15 || due > 720) errors.push(`steps[${index}].dueOffsetMinutes: whole minutes from 15 to 720`);
      steps.push({ stepId: id, title, dueOffsetMinutes: typeof due === 'number' ? due : 0 });
    });
    if (new Set(steps.map((s) => s.stepId)).size !== steps.length) errors.push('steps: step ids must be unique');
  }
  if (errors.length > 0) return { input: null, errors };
  return {
    input: {
      facilityName,
      batchName,
      assetId,
      assetName,
      sensorName,
      sensorUpperLimit: limit as number,
      sopId,
      sopTitle,
      sopVersionUsed: used,
      sopLatestVersion: latest,
      baselineMode: baselineMode as 'CLEAN' | 'DRIFT_WARNING',
      steps,
    },
    errors: [],
  };
}

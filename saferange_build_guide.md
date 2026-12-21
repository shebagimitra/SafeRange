# SafeRange Build Guide (Kiro-Aligned)

> **Framework:** Modular Build Framework v3  
> **Source Blueprint:** `saferange_blueprint.md`  
> **Stack:** Atlassian Forge (Node.js 20+ / TypeScript), Forge Storage, Forge Custom UI (React + Vite + TypeScript), Vitest + `fast-check`  
> **Environment:** Kiro IDE + Kiro CLI (`npm run verify`, Git-tracked `.kiro/` folder)  
> **Rule:** Do NOT write application code until the Data Contracts and Component Cards below are approved.

---

## 0. Unverified Items Register (`VERIFY`)

Do not assume or invent behavior for any item below. Confirm each during Day-1 tests before wiring live calls in `C8`:

1. **`[VERIFY]` JSM Assets API access on provisioned Codegeist site:** Confirm whether `forge site provision` includes JSM Assets REST endpoints and required OAuth scopes. Fallback: structured asset registry in Forge Storage.
2. **`[VERIFY]` Teamwork Graph (TWG) API endpoint & schema in Forge:** Confirm exact GraphQL/REST query shape, required `manifest.yml` scopes, and whether seeded JSM Assets appear in TWG within demo latency.
3. **`[VERIFY]` Confluence page creation/update format:** Confirm whether the target Confluence REST v2 endpoint expects Atlassian Document Format (ADF) or storage XHTML for the Daily Safety Report.
4. **`[VERIFY]` Forge `rovo:action` payload & timeout limits:** Confirm exact input/output schema constraints in `manifest.yml` for `runReadinessCheck`, `getDriftHistory`, and `createSafetyIncident`.
5. **`[VERIFY]` Seed JSON files (`seed/chemical.json`, `seed/nuclear.json`, `seed/explosives.json`):** Currently `[PENDING]` from builder. Until provided, all components build and test against `tests/fixtures/` (`FIXTURE:`-prefixed data).
6. **`[VERIFY]` Role/group lookup API for Waivers (`C5`):** Confirm exact Jira/Forge API call to check whether an `accountId` belongs to the `safety-officers` group.

---

## 1. Data Contracts & Fixture Specs

All contracts are implemented as strict **Zod schemas + inferred TypeScript types** in `src/contracts/`. Every text field in `tests/fixtures/` **MUST** start with `FIXTURE:` so fixture data can never be mistaken for real plant data. A contract validation test in `tests/contracts.test.ts` asserts that every fixture passes its schema.

### Contract 1: `AssetStatus`
- **Producer:** `C8` (JSM Assets client / Storage fallback) or `C7` (Seed loader)
- **Consumer:** `C3` (Readiness Engine), `C9` (Dashboard UI)
- **File:** `src/contracts/asset.ts`
- **Fields:**
  - `assetId: string` (non-empty)
  - `name: string` (non-empty)
  - `operationalState: "OPERATIONAL" | "DEGRADED" | "MAINTENANCE_OPEN" | "OUT_OF_SERVICE"`
  - `calibrationDueIso: string` (ISO-8601 UTC timestamp)
  - `openMaintenanceIssueKeys: string[]`
- **Invariant:** `calibrationDueIso` must be a valid ISO-8601 date string; `operationalState === "OUT_OF_SERVICE"` must always force `HOLD` in `C3`.
- **Fixture (`tests/fixtures/asset.fixture.json`):** `assetId: "FIXTURE:ASSET-RB-01"`, `name: "FIXTURE:Reactor B"`, `operationalState: "DEGRADED"`, `openMaintenanceIssueKeys: ["FIXTURE:MAINT-12"]`.

### Contract 2: `SopMetadata`
- **Producer:** `C8` (Confluence API wrapper) or `C7` (Seed loader)
- **Consumer:** `C2` (SOP Verifier), `C4` (Workflow Validator)
- **File:** `src/contracts/sop.ts`
- **Fields:**
  - `sopId: string` (non-empty)
  - `title: string`
  - `latestApprovedVersion: string` (e.g., `"2.1"`)
  - `requiredStepIds: string[]` (non-empty, unique)
  - `changedStepIds: string[]` (subset of `requiredStepIds`)
- **Invariant:** Every `id` in `changedStepIds` must exist in `requiredStepIds`; `requiredStepIds` must contain no duplicates.
- **Fixture (`tests/fixtures/sop.fixture.json`):** `sopId: "FIXTURE:SOP-403"`, `title: "FIXTURE:TCP Distillation SOP"`, `latestApprovedVersion: "2.1"`, `requiredStepIds: ["step-1", "step-2"]`, `changedStepIds: ["step-2"]`.

### Contract 3: `ShiftRecord`
- **Producer:** `C7` (Seed/Sandbox), `C8` (Jira/Storage resolver)
- **Consumer:** `C2`, `C4`, `C6`, `C9`
- **File:** `src/contracts/shift.ts`
- **Fields:**
  - `shiftId: string` (non-empty)
  - `batchName: string`
  - `assetId: string`
  - `sopId: string`
  - `sopVersionUsed: string`
  - `stage: "PRE_SHIFT" | "ACTIVE" | "SHUTDOWN" | "CLOSED"`
  - `steps: Array<{ stepId: string; order: number; completedAtIso: string | null; operatorId: string | null; sensorValue: number | null; scheduledAtIso: string }>`
- **Invariant:** `steps` must have unique `stepId` and strictly increasing `order` starting at `1`. If `completedAtIso !== null`, `operatorId` must be non-null and non-empty.
- **Fixture (`tests/fixtures/shift.fixture.json`):** `shiftId: "FIXTURE:SHIFT-403"`, `batchName: "FIXTURE:Batch #403"`, `sopVersionUsed: "2.0"`.

### Contract 4: `HeartbeatRecord`
- **Producer:** `C6` (Heartbeat Auditor), `C7` (Seed loader)
- **Consumer:** `C1` (Drift Detector), `C9` (Dashboard UI)
- **File:** `src/contracts/heartbeat.ts`
- **Fields:**
  - `dateIso: string` (`YYYY-MM-DD`)
  - `shiftId: string`
  - `assetId: string`
  - `lateMinutes: number` (`>= 0`)
  - `missingStepIds: string[]`
  - `maxSensorReading: number | null`
  - `sensorUpperLimit: number | null`
  - `activeWaiverCount: number` (`>= 0`)
  - `auditStatus: "OK" | "EXCEPTION"`
- **Invariant:** If `missingStepIds.length > 0`, `auditStatus` **MUST** be `"EXCEPTION"`. `lateMinutes` and `activeWaiverCount` are never negative.
- **Fixture (`tests/fixtures/heartbeats.fixture.json`):** Array of 6 daily records for `FIXTURE:ASSET-RB-01` (Days 1–3 `lateMinutes: 0`, Days 4–6 `lateMinutes: 15, 25, 40`).

### Contract 5: `DriftAssessment`
- **Producer:** `C1` (Drift Detector)
- **Consumer:** `C3` (Readiness Engine), `C9` (Dashboard UI)
- **File:** `src/contracts/drift.ts`
- **Fields:**
  - `assetId: string`
  - `windowDays: number` (`>= 0`)
  - `status: "NONE" | "DRIFT_WARNING" | "DRIFT_CRITICAL"`
  - `latenessTrendMinutes: number[]`
  - `sensorCreepDetected: boolean`
  - `reasons: string[]`
- **Invariant:** If `status !== "NONE"`, `reasons` must be non-empty. If `windowDays === 0`, `status` must be `"NONE"` with a reason noting insufficient history (never silently fabricated).
- **Fixture (`tests/fixtures/drift.fixture.json`):** `assetId: "FIXTURE:ASSET-RB-01"`, `status: "DRIFT_WARNING"`, `reasons: ["FIXTURE:Progressive lateness detected over 3 consecutive shifts"]`.

### Contract 6: `SopCheckResult`
- **Producer:** `C2` (SOP Verifier)
- **Consumer:** `C3` (Readiness Engine)
- **File:** `src/contracts/sop-check.ts`
- **Fields:**
  - `sopId: string`
  - `usedVersion: string`
  - `latestApprovedVersion: string`
  - `revisionGapDetected: boolean`
  - `affectedStepIds: string[]`
- **Invariant:** `revisionGapDetected === true` if and only if `usedVersion !== latestApprovedVersion`.
- **Fixture (`tests/fixtures/sop-check.fixture.json`):** `sopId: "FIXTURE:SOP-403"`, `usedVersion: "2.0"`, `latestApprovedVersion: "2.1"`, `revisionGapDetected: true`.

### Contract 7: `TwgLink`
- **Producer:** `C8` (Teamwork Graph wrapper) or `C7` (Seed loader)
- **Consumer:** `C3` (Readiness Engine), `C9` (Dashboard UI)
- **File:** `src/contracts/twg.ts`
- **Fields:**
  - `sourceAssetId: string`
  - `targetType: "JIRA_ISSUE" | "JSM_INCIDENT" | "CONFLUENCE_SOP"`
  - `targetId: string`
  - `title: string`
  - `url: string`
- **Invariant:** `url` must start with `https://` (or `FIXTURE:https://` in fixtures).
- **Fixture (`tests/fixtures/twg.fixture.json`):** Array with 1 `JSM_INCIDENT` (`FIXTURE:MAINT-12`) and 1 `CONFLUENCE_SOP`.

### Contract 8: `ReadinessReport`
- **Producer:** `C3` (Readiness Engine)
- **Consumer:** `C8` (Dashboard resolver & Rovo `runReadinessCheck` action), `C9` (Dashboard UI)
- **File:** `src/contracts/readiness.ts`
- **Fields:**
  - `shiftId: string`
  - `assetId: string`
  - `evaluatedAtIso: string`
  - `status: "PASS" | "REVIEW_REQUIRED" | "HOLD"`
  - `checks: Array<{ code: "ASSET" | "SOP" | "DRIFT" | "TWG"; status: "PASS" | "WARN" | "FAIL"; summary: string }>`
  - `twgLinks: TwgLink[]`
  - `humanActionRequired: true` (literal `true` — AI never clears a shift)
- **Invariant:** If any check has `status === "FAIL"`, overall `status` **MUST** be `"HOLD"`. If no `"FAIL"` and at least one `"WARN"`, overall `status` **MUST** be `"REVIEW_REQUIRED"`. `humanActionRequired` is always `true`.
- **Fixture (`tests/fixtures/readiness.fixture.json`):** `shiftId: "FIXTURE:SHIFT-403"`, `status: "HOLD"`, `humanActionRequired: true`.

### Contract 9: `WaiverRecord`
- **Producer:** `C5` (Waiver Manager)
- **Consumer:** `C4` (Workflow Validator), `C6` (Heartbeat Auditor), `C9` (UI)
- **File:** `src/contracts/waiver.ts`
- **Fields:**
  - `waiverId: string`
  - `shiftId: string`
  - `stepId: string`
  - `requestedBy: string`
  - `approvedBy: string | null`
  - `reason: string` (min 10 chars)
  - `createdAtIso: string`
  - `expiresAtIso: string | null`
  - `status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED"`
- **Invariant:** `approvedBy` can **NEVER** equal `requestedBy` (no self-approval). If `status === "APPROVED"`, `approvedBy` and `expiresAtIso` must be non-null and `expiresAtIso > createdAtIso`.
- **Fixture (`tests/fixtures/waiver.fixture.json`):** `waiverId: "FIXTURE:WVR-01"`, `requestedBy: "FIXTURE:op-1"`, `approvedBy: "FIXTURE:safety-officer-1"`, `status: "APPROVED"`.

### Contract 10: `ValidationDecision`
- **Producer:** `C4` (Workflow Validator)
- **Consumer:** `C8` (Forge `jira:workflowValidator` handler)
- **File:** `src/contracts/validation.ts`
- **Fields:**
  - `allowed: boolean`
  - `blockingReasons: string[]`
  - `appliedWaiverIds: string[]`
- **Invariant:** `allowed === false` if and only if `blockingReasons.length > 0`.
- **Fixture (`tests/fixtures/validation.fixture.json`):** `allowed: false`, `blockingReasons: ["FIXTURE:Revision gap detected: used 2.0, latest 2.1"]`.

### Contract 11: `SimulatedEvent` & `IndustryPreset`
- **Producer:** `C9` (Judge Sandbox) / `seed/*.json`
- **Consumer:** `C7` (Seed & Sandbox)
- **File:** `src/contracts/sandbox.ts`
- **Fields:**
  - `SimulatedEvent`: discriminated union on `type`: `"LATE_SIGN_OFF" | "SENSOR_SPIKE" | "SOP_VERSION_BUMP" | "MISSED_CHECK"` with `shiftId`, `assetId`, and typed payload.
  - `IndustryPreset`: `{ presetId: "chemical" | "nuclear" | "explosives"; assets: AssetStatus[]; sop: SopMetadata; heartbeats: HeartbeatRecord[]; activeShift: ShiftRecord; twgLinks: TwgLink[] }`.
- **Invariant:** Every `activeShift.assetId` must exist in `assets`; `activeShift.sopId` must match `sop.sopId`.
- **Fixture (`tests/fixtures/preset.fixture.json`):** Complete `chemical` preset with `FIXTURE:`-prefixed strings.

---

## 2. The Relay Table

Build strictly in this order. Do not start a component until the previous row passes `npm run verify`.

| Order | ID | Name | Tier | Rigor | Golden? | Hands Off To |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | P3 | Foundation (`src/contracts/`, `src/shared/`, `tests/fixtures/`) | YOU | FULL | — | P3.5 |
| 1 | P3.5 | Guardrails (ESLint, `tsc`, secret scan, header check, `npm run verify`) | YOU | FULL | — | C1 |
| 2 | **C1** | **Drift Detector** (`src/components/drift-detector/`) | MEDIUM | FULL | **YES (Golden)** | C3 |
| 3 | C2 | SOP Revision Verifier (`src/components/sop-verifier/`) | LIGHT | FULL | — | C3 |
| 4 | C3 | Readiness Check Engine (`src/components/readiness-engine/`) | HEAVY | FULL | — | C8 |
| 5 | C4 | Workflow Validator (`src/components/workflow-validator/`) | MEDIUM | FULL | — | C8 |
| 6 | C6 | Heartbeat Auditor (`src/components/heartbeat-auditor/`) | MEDIUM | STANDARD | — | C8 |
| 7 | C7 | Seed & Judge Sandbox (`src/components/seed-sandbox/`) | MEDIUM | STANDARD | — | C8 |
| 8 | C8 | Forge Handlers & Rovo Actions (`src/handlers/`) | HEAVY | STANDARD | — | C9 |
| 9 | C9 | Dashboard Custom UI & Shift Panel (`static/dashboard/`) | LIGHT | LIGHT | — | P7 Eval |
| 10 | C5 | Time-Limited Waiver Manager (`src/components/waiver-manager/`) *(Stretch)* | MEDIUM | FULL | — | C4, C8 |

*(Note: `C5` is ordered last per the Blueprint's scope rule: Time-Limited Waivers are a stretch goal after the core 5-step workflow works end-to-end. `C4` accepts `waivers: WaiverRecord[]` from day one so `C5` plugs in with zero refactoring.)*

---

## 3. Guardrails List (Phase P3.5)

Put all of these in place **before** building `C1`, and prove they work by creating a deliberately bad file (`src/components/_bad_probe.ts` with a hard-coded API key, an empty `catch {}`, a `process.env.X` read, and a missing header) and confirming `npm run verify` fails. Delete the probe file once proven.

1. **Git Repository & Ignore Rules:** Initialize Git (`git init`) before building `C1`. `.gitignore` must exclude `.env*`, `*.key`, `*.pem`, `node_modules/`, and **never** ignore `.kiro/`.
2. **Strict TypeScript (`tsconfig.json`):** `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitReturns": true`, `"exactOptionalPropertyTypes": true`.
3. **ESLint Rules (`eslint.config.mjs`):**
   - Ban empty/swallowed `catch` blocks (`no-empty` + custom rule forbidding catch without rethrow or `SafeRangeError` return). Message: *"Do not swallow errors. Wrap in SafeRangeError(component, step, cause) and rethrow."*
   - Ban `process.env` outside `src/shared/config.ts` (`no-restricted-properties`). Message: *"Read settings through src/shared/config.ts; do not access process.env directly."*
   - Ban cross-component imports (`no-restricted-imports` / `eslint-plugin-boundaries`): files in `src/components/<X>/**` may import only `src/contracts/**`, `src/shared/**`, and their own folder. Only `src/handlers/**` may import multiple components. Message: *"Components cannot import each other. Pass data via src/contracts/ and wire in src/handlers/."*
   - Ban `any` (`@typescript-eslint/no-explicit-any: "error"`).
4. **Header & Docstring Checker (`scripts/check-headers.mjs`):** Fails if any `.ts` file under `src/components/` or `src/handlers/` lacks the required header block (`PURPOSE:`, `INPUT:`, `OUTPUT:`, `CALLED BY:`, `CALLS:`, `IF IT BREAKS CHECK:`) or exported functions lack `IN:` / `OUT:` / `FAILS-WITH:` JSDoc tags.
5. **Secret Scanner (`gitleaks`):** Runs as a pre-commit hook and inside `npm run verify`.
6. **Typed Errors (`src/shared/errors.ts`):** `SafeRangeError` requires `{ component: string, step: string, code: string, message: string }`.
7. **Single Verification Command (`package.json`):**
   ```json
   {
     "scripts": {
       "verify": "npx tsc --noEmit && npx eslint src tests && node scripts/check-headers.mjs && gitleaks detect --no-git --source . --redact && npx vitest run"
     }
   }
   ```
   Every component is accepted **only** when `npm run verify` exits `0` and its output is pasted verbatim.

---

## 4. Kiro Build Loop (Per Component)

Follow this exact loop for every component in the Relay Table:

1. **Git Snapshot:** Commit or branch cleanly before starting (`git status --porcelain` must be empty).
2. **Write Tests First:** Write the unit tests and 5 adversarial cases (in `tests/components/` and `tests/adversarial/`). These are read-only for the builder.
3. **Populate the Kiro Spec:** Create/fill `.kiro/specs/<component>/` with:
   - `requirements.md` (EARS notation: `WHEN ... THE SYSTEM SHALL ...`)
   - `design.md` (the Component Card + relevant contracts from Section 1)
   - `tasks.md` (discrete implementation steps)
4. **Parallel-Wave Gate:** Before running `tasks.md`, inspect the task list and confirm no two tasks editing the same file can land in the same parallel wave.
5. **Build with Custom Agent:** Run the spec using `component-builder` (or `ui-builder` for `C9`). The `.kiro/hooks/` hook automatically runs `npm run verify` on agent edits.
6. **Verify (`FULL`-Rigor Components `C1`–`C5`):**
   - Run **Kiro IDE Correctness (PBT)** against the EARS requirements to generate/run `fast-check` property tests, and keep them in `tests/adversarial/`.
   - Run the `trust-verifier` custom agent (allowlisted `shell` permissions). Immediately after it finishes, run `git status --porcelain` to prove the verifier modified zero files in `src/`.
7. **Accept & Snapshot:** Paste the verbatim `npm run verify` output, commit the passing component, and update `handoff_state.md`.

---

## 5. Shared Preamble

Paste this exact block at the top of every component agent prompt (or into `.kiro/specs/<component>/design.md`):

```text
You are building ONE component of SafeRange, a modular Atlassian Forge safety system.

SCOPE: Create only the files listed. Do not modify other files. Use only listed
dependencies. Do not invent facts about Atlassian APIs; if a fact is missing,
STOP and ask. Do not edit the provided tests.
Follow the structure of the golden component C1 (src/components/drift-detector/).

QUALITY: Fix root causes. Do not add workarounds or silent fallbacks. Do not
write comments that justify shortcuts.

DONE MEANS: `npm run verify` passes. Paste its output verbatim.

REPORTING (max 15 lines): files created, assumptions, anything not done,
and any VERIFY items.
```

**Enforced by tooling (do not repeat in prose):** no hard-coded secrets (`gitleaks`), no swallowed errors or `any` (ESLint), no `process.env` reads outside `src/shared/config.ts` (ESLint), no cross-component imports (ESLint), required file headers and `IN/OUT/FAILS-WITH` docstrings (`scripts/check-headers.mjs`), strict types (`tsc --noEmit`), and all unit + adversarial tests (`vitest`).

---

## 6. Component Cards & Agent Prompts

> **Rule:** For every component, write the tests (including the 5 adversarial cases) **before** opening the builder session. Tests are read-only for the builder.

---

### C1: Drift Detector (**GOLDEN COMPONENT**)
- **ID and name:** `C1 — Drift Detector`
- **Tier:** `MEDIUM`
- **Rigor:** `FULL` *(run Kiro IDE Correctness PBT + `trust-verifier`)*
- **What it is:** Pure deterministic analyzer that detects progressive sign-off lateness and sensor creep across structured daily heartbeat records.
- **Connects to blueprint:** Sections 2.2, 4 (Step 1), 5 (Rules 1–3)
- **Input:** `assetId: string`, `heartbeats: HeartbeatRecord[]`
- **Output:** `DriftAssessment`
- **Hands off to:** `C3` (via `C8`)
- **Invariants:**
  1. Never mutates the input array.
  2. Sorts records by `dateIso` ascending before computing trends; ignores records for other `assetId`s.
  3. 3+ consecutive increases in `lateMinutes` (with latest `>= 15`) triggers `DRIFT_WARNING`; latest `>= 45` or sensor `>= 90%` of `sensorUpperLimit` for 2+ consecutive days triggers `DRIFT_CRITICAL`.
  4. Empty history returns `status: "NONE"`, `windowDays: 0`, and an explicit reason—never fabricates data.
- **Tests (`tests/components/drift-detector.test.ts` & `tests/adversarial/drift-detector.adv.test.ts`):**
  - Normal: flat `lateMinutes: [0, 0, 0]` → `NONE`.
  - Progressive drift: `[0, 0, 15, 25, 40]` → `DRIFT_WARNING`.
  - Critical drift: `[15, 30, 50]` → `DRIFT_CRITICAL`.
  - Failure cases: invalid `HeartbeatRecord` throws `SafeRangeError`; empty array returns `NONE` with `windowDays: 0`.
  - Adversarial (5): (1) unsorted dates, (2) mixed `assetId`s in array, (3) negative `lateMinutes` rejected by schema, (4) `sensorUpperLimit === 0` (no divide-by-zero), (5) property-based test (`fast-check`): `status !== "NONE"` always has `reasons.length > 0`.
- **Fail check:** `npm run verify`

**Agent Prompt (C1):**
```text
[Shared Preamble — omit "Follow C1" line since this IS C1]
TASK: Build golden component C1 in src/components/drift-detector/index.ts.
Dependencies: src/contracts/heartbeat.ts, src/contracts/drift.ts, src/shared/errors.ts, src/shared/logger.ts, zod.
CONTEXT: Detects normalization of deviance from Forge Storage heartbeat history for Readiness Engine (C3).
Implement:
- export function assessDrift(assetId: string, heartbeats: unknown): DriftAssessment
  1. Validate assetId (non-empty) and parse heartbeats with HeartbeatRecordSchema.array(); throw SafeRangeError("C1", "validate", ...) on failure.
  2. Filter to matching assetId, sort copy by dateIso ascending, take last 7 records.
  3. Evaluate consecutive lateMinutes increases and sensor creep (>= 90% of sensorUpperLimit).
  4. Return validated DriftAssessment.
HARD RULES: Never mutate input; never divide by zero when sensorUpperLimit is 0 or null; never fabricate history when empty.
TESTS: Provided read-only in tests/components/drift-detector.test.ts and tests/adversarial/drift-detector.adv.test.ts.
```

---

### C2: SOP Revision Verifier
- **ID and name:** `C2 — SOP Revision Verifier`
- **Tier:** `LIGHT`
- **Rigor:** `FULL` *(run Kiro IDE Correctness PBT + `trust-verifier`)*
- **What it is:** Compares a shift's referenced SOP version against the latest approved Confluence SOP metadata to flag revision gaps.
- **Connects to blueprint:** Sections 3, 4 (Step 1), 8
- **Input:** `shift: ShiftRecord`, `latestSop: SopMetadata`
- **Output:** `SopCheckResult`
- **Hands off to:** `C3` (via `C8`)
- **Invariants:**
  1. `shift.sopId` must equal `latestSop.sopId`; mismatch throws `SafeRangeError("C2", "match-sop", ...)`.
  2. Exact string match after trimming; `"2.0"` vs `"2.1"` always sets `revisionGapDetected: true` and populates `affectedStepIds` from `latestSop.changedStepIds`.
- **Tests (`tests/components/sop-verifier.test.ts` & `tests/adversarial/sop-verifier.adv.test.ts`):**
  - Match: `"2.1"` vs `"2.1"` → `revisionGapDetected: false`, `affectedStepIds: []`.
  - Gap: `"2.0"` vs `"2.1"` → `revisionGapDetected: true`, `affectedStepIds: latestSop.changedStepIds`.
  - Failure cases: mismatched `sopId` throws `SafeRangeError`; empty version string rejected.
  - Adversarial (5): (1) whitespace padding `" 2.1 "` vs `"2.1"`, (2) `"2.10"` vs `"2.1"` (must not float-parse), (3) `sopId` mismatch, (4) empty `changedStepIds` on gap, (5) `fast-check` property: `revisionGapDetected === (used !== latest)`.
- **Fail check:** `npm run verify`

**Agent Prompt (C2):**
```text
[Shared Preamble]
TASK: Build component C2 in src/components/sop-verifier/index.ts.
Dependencies: src/contracts/shift.ts, src/contracts/sop.ts, src/contracts/sop-check.ts, src/shared/errors.ts, src/shared/logger.ts.
CONTEXT: Verifies Jira shift SOP revision against latest approved Confluence SOP.
Implement:
- export function verifySopRevision(shift: unknown, latestSop: unknown): SopCheckResult
  1. Validate both inputs with Zod schemas; throw SafeRangeError("C2", "validate", ...) on failure.
  2. Assert shift.sopId === latestSop.sopId; throw SafeRangeError("C2", "sop-mismatch", ...) if different.
  3. Compare trimmed versions strictly as strings; return validated SopCheckResult.
HARD RULES: Never parse versions as numbers; never silently ignore sopId mismatch.
TESTS: Provided read-only in tests/components/sop-verifier.test.ts and tests/adversarial/sop-verifier.adv.test.ts.
```

---

### C3: Readiness Check Engine
- **ID and name:** `C3 — Readiness Check Engine`
- **Tier:** `HEAVY` *(run Alignment Check before building)*
- **Rigor:** `FULL` *(run Kiro IDE Correctness PBT + `trust-verifier`)*
- **What it is:** Pure deterministic aggregator that combines Asset status, SOP check, Drift assessment, and Teamwork Graph links into a `PASS / REVIEW_REQUIRED / HOLD` Readiness Report.
- **Connects to blueprint:** Sections 4 (Step 1), 5 (Rule 1), 6.3
- **Input:** `shiftId: string`, `asset: AssetStatus`, `sopCheck: SopCheckResult`, `drift: DriftAssessment`, `twgLinks: TwgLink[]`, `nowIso: string`
- **Output:** `ReadinessReport`
- **Hands off to:** `C8` (Dashboard resolver & Rovo `runReadinessCheck` action)
- **Invariants:**
  1. Zero LLM calls; 100% deterministic.
  2. `FAIL` conditions (force `HOLD`): `asset.operationalState === "OUT_OF_SERVICE"`, expired calibration (`calibrationDueIso < nowIso`), `sopCheck.revisionGapDetected === true`, or `drift.status === "DRIFT_CRITICAL"`.
  3. `WARN` conditions (force `REVIEW_REQUIRED` if no `FAIL`): `asset.operationalState !== "OPERATIONAL"`, `asset.openMaintenanceIssueKeys.length > 0`, or `drift.status === "DRIFT_WARNING"`.
  4. `humanActionRequired` is **always** `true`.
  5. `asset.assetId` must match `drift.assetId`; mismatch throws `SafeRangeError`.
- **Tests (`tests/components/readiness-engine.test.ts` & `tests/adversarial/readiness-engine.adv.test.ts`):**
  - All green → `PASS`.
  - Drift warning only → `REVIEW_REQUIRED`.
  - Revision gap → `HOLD`.
  - Failure cases: invalid `nowIso` throws `SafeRangeError`; `assetId` mismatch throws `SafeRangeError`.
  - Adversarial (5): (1) calibration expired by 1 second → `HOLD`, (2) `OUT_OF_SERVICE` + clean SOP + clean drift → `HOLD`, (3) `fast-check` property: any `FAIL` check always yields `HOLD`, (4) `fast-check` property: `humanActionRequired` is always `true`, (5) empty `twgLinks` does not crash.
- **Fail check:** `npm run verify`

**Agent Prompt (C3):**
```text
[Shared Preamble]
TASK: Build component C3 in src/components/readiness-engine/index.ts.
Dependencies: src/contracts/asset.ts, src/contracts/sop-check.ts, src/contracts/drift.ts, src/contracts/twg.ts, src/contracts/readiness.ts, src/shared/errors.ts, src/shared/logger.ts.
CONTEXT: Core trust-layer decision engine shared by the Dashboard and Rovo Agent.
Implement:
- export function evaluateReadiness(input: { shiftId: string; asset: unknown; sopCheck: unknown; drift: unknown; twgLinks: unknown; nowIso: string }): ReadinessReport
  1. Validate all inputs via Zod; assert asset.assetId === drift.assetId.
  2. Compute ASSET, SOP, DRIFT, and TWG check statuses deterministically.
  3. Derive overall status (HOLD if any FAIL, REVIEW_REQUIRED if any WARN, else PASS).
  4. Set humanActionRequired: true and return validated ReadinessReport.
HARD RULES: No network calls, no Date.now() (use injected nowIso), no silent fallbacks.
TESTS: Provided read-only in tests/components/readiness-engine.test.ts and tests/adversarial/readiness-engine.adv.test.ts.
```

---

### C4: Workflow Validator
- **ID and name:** `C4 — Workflow Validator`
- **Tier:** `MEDIUM`
- **Rigor:** `FULL` *(run Kiro IDE Correctness PBT + `trust-verifier`)*
- **What it is:** Deterministic gatekeeper for Jira workflow transitions that blocks progression if required steps are incomplete, out of order, or bound to an outdated SOP (unless covered by an active, unexpired waiver).
- **Connects to blueprint:** Sections 4 (Steps 3–4), 6.2
- **Input:** `shift: ShiftRecord`, `latestSop: SopMetadata`, `waivers: WaiverRecord[]`, `nowIso: string`
- **Output:** `ValidationDecision`
- **Hands off to:** `C8` (Forge `jira:workflowValidator`)
- **Invariants:**
  1. Blocks if `shift.sopVersionUsed !== latestSop.latestApprovedVersion`.
  2. Blocks if any `requiredStepId` is incomplete AND has no matching `APPROVED` waiver with `expiresAtIso > nowIso`.
  3. Blocks if completed steps were executed out of `order` (step `n+1` completed before step `n` without a waiver on step `n`).
  4. Expired waivers (`expiresAtIso <= nowIso`) never unlock a step.
- **Tests (`tests/components/workflow-validator.test.ts` & `tests/adversarial/workflow-validator.adv.test.ts`):**
  - All steps complete in order + latest SOP → `allowed: true`.
  - Missing step + active waiver → `allowed: true`, `appliedWaiverIds` populated.
  - Missing step + expired waiver → `allowed: false`.
  - Failure cases: invalid `nowIso` throws `SafeRangeError`; `sopId` mismatch throws `SafeRangeError`.
  - Adversarial (5): (1) waiver expiring at exact `nowIso` is rejected, (2) `PENDING` or `REJECTED` waiver never unlocks, (3) out-of-order completion (`step-2` done before `step-1`), (4) waiver for `step-1` cannot unlock `step-2`, (5) `fast-check` property: `allowed === (blockingReasons.length === 0)`.
- **Fail check:** `npm run verify`

**Agent Prompt (C4):**
```text
[Shared Preamble]
TASK: Build component C4 in src/components/workflow-validator/index.ts.
Dependencies: src/contracts/shift.ts, src/contracts/sop.ts, src/contracts/waiver.ts, src/contracts/validation.ts, src/shared/errors.ts, src/shared/logger.ts.
CONTEXT: Enforces Swiss Cheese step sequencing and SOP binding on Jira transitions.
Implement:
- export function validateShiftTransition(input: { shift: unknown; latestSop: unknown; waivers: unknown; nowIso: string }): ValidationDecision
  1. Validate inputs with Zod; assert shift.sopId === latestSop.sopId.
  2. Check SOP revision match.
  3. Check every required step for completion or valid, unexpired APPROVED waiver matching shiftId and stepId.
  4. Check completion timestamp ordering for non-waived steps.
  5. Return validated ValidationDecision.
HARD RULES: Never use Date.now() (use nowIso); expired/pending/rejected waivers must never allow transition.
TESTS: Provided read-only in tests/components/workflow-validator.test.ts and tests/adversarial/workflow-validator.adv.test.ts.
```

---

### C6: Heartbeat Auditor
- **ID and name:** `C6 — Heartbeat Auditor`
- **Tier:** `MEDIUM`
- **Rigor:** `STANDARD`
- **What it is:** Evaluates end-of-day shifts to produce structured `HeartbeatRecord`s for Forge Storage, a Confluence Daily Report payload, and handover carryovers for unresolved gaps.
- **Connects to blueprint:** Sections 3, 4 (Step 5), 5 (Rules 2, 3, 7)
- **Input:** `shifts: ShiftRecord[]`, `waiversByShift: Record<string, WaiverRecord[]>`, `sensorUpperLimits: Record<string, number | null>`, `auditDateIso: string`
- **Output:** `{ heartbeats: HeartbeatRecord[]; reportMarkdown: string; carryovers: Array<{ shiftId: string; assetId: string; missingStepIds: string[] }> }`
- **Hands off to:** `C8` (Forge `scheduledTrigger`)
- **Invariants:**
  1. Any shift with missing steps produces `auditStatus: "EXCEPTION"`, stamps `"AUDIT EXCEPTION"` at the top of `reportMarkdown`, and creates a `carryover` entry.
  2. Never claims the Confluence report is "immutable" (uses "versioned and auditable").
  3. Computes `lateMinutes` deterministically from `completedAtIso - scheduledAtIso` (clamped at `>= 0`).
- **Tests (`tests/components/heartbeat-auditor.test.ts` & `tests/adversarial/heartbeat-auditor.adv.test.ts`):**
  - All complete on time → `auditStatus: "OK"`, no exception banner.
  - Missing step → `auditStatus: "EXCEPTION"`, `"AUDIT EXCEPTION"` in report, carryover created.
  - Failure cases: empty `shifts` array returns empty heartbeats and valid "no active shifts" report; invalid `auditDateIso` throws `SafeRangeError`.
  - Adversarial (5): (1) early completion (`completedAt < scheduledAt`) yields `lateMinutes: 0`, (2) all steps missing, (3) report text never contains the word `"immutable"`, (4) null sensor readings handled cleanly, (5) multiple shifts with mixed OK/EXCEPTION statuses.
- **Fail check:** `npm run verify`

**Agent Prompt (C6):**
```text
[Shared Preamble]
TASK: Build component C6 in src/components/heartbeat-auditor/index.ts.
Dependencies: src/contracts/shift.ts, src/contracts/waiver.ts, src/contracts/heartbeat.ts, src/shared/errors.ts, src/shared/logger.ts.
CONTEXT: Pure end-of-day audit logic invoked by Forge scheduledTrigger.
Implement:
- export function runHeartbeatAudit(input: { shifts: unknown; waiversByShift: unknown; sensorUpperLimits: Record<string, number | null>; auditDateIso: string })
  1. Validate inputs with Zod.
  2. For each shift, compute missingStepIds, max lateMinutes (>= 0), maxSensorReading, activeWaiverCount, and auditStatus.
  3. Build reportMarkdown with "AUDIT EXCEPTION" banner if any shift has auditStatus === "EXCEPTION".
  4. Build carryovers for shifts with missingStepIds.length > 0.
HARD RULES: Never write "immutable" in report text; never mutate inputs; never silently drop a shift.
TESTS: Provided read-only in tests/components/heartbeat-auditor.test.ts and tests/adversarial/heartbeat-auditor.adv.test.ts.
```

---

### C7: Seed & Judge Sandbox
- **ID and name:** `C7 — Seed & Judge Sandbox`
- **Tier:** `MEDIUM`
- **Rigor:** `STANDARD`
- **What it is:** Validates industry preset JSON payloads (`chemical`, `nuclear`, `explosives`) and deterministically applies Judge Sandbox simulated events to state snapshots.
- **Connects to blueprint:** Sections 6.3, 7.1, 7.2
- **Input:** `rawPreset: unknown` (for loader); `state: IndustryPreset`, `event: SimulatedEvent` (for sandbox)
- **Output:** Validated `IndustryPreset`
- **Hands off to:** `C8` (`loadDemoPreset`, `injectSimulatedEvent`)
- **Invariants:**
  1. Rejects any preset with dangling `assetId` or `sopId` references.
  2. Applying a `SimulatedEvent` returns a new validated `IndustryPreset` without mutating the input.
- **Tests (`tests/components/seed-sandbox.test.ts` & `tests/adversarial/seed-sandbox.adv.test.ts`):**
  - Valid preset loads cleanly.
  - Each of the 4 `SimulatedEvent` types mutates only the intended field in the returned copy.
  - Failure cases: unknown `presetId` throws `SafeRangeError`; dangling `assetId` throws `SafeRangeError`.
  - Adversarial (5): (1) negative sensor spike, (2) event targeting non-existent `shiftId`, (3) `SOP_VERSION_BUMP` to same version rejected, (4) empty `heartbeats` array, (5) input immutability check.
- **Fail check:** `npm run verify`

**Agent Prompt (C7):**
```text
[Shared Preamble]
TASK: Build component C7 in src/components/seed-sandbox/index.ts.
Dependencies: src/contracts/sandbox.ts, src/shared/errors.ts, src/shared/logger.ts.
CONTEXT: Powers one-click industry preset switching and the Judge Sandbox.
Implement:
- export function parseIndustryPreset(raw: unknown): IndustryPreset
- export function applySimulatedEvent(preset: IndustryPreset, event: unknown): IndustryPreset
HARD RULES: Fail loudly on invalid presets or unknown IDs; never mutate input preset.
TESTS: Provided read-only in tests/components/seed-sandbox.test.ts and tests/adversarial/seed-sandbox.adv.test.ts.
```

---

### C8: Forge Handlers & Rovo Actions
- **ID and name:** `C8 — Forge Handlers & Rovo Actions`
- **Tier:** `HEAVY` *(run Alignment Check before building)*
- **Rigor:** `STANDARD`
- **What it is:** Thin Atlassian Forge integration layer wiring `@forge/resolver`, `@forge/storage`, `@forge/api`, `scheduledTrigger`, `jira:workflowValidator`, and `rovo:action` to components `C1`–`C7`.
- **Connects to blueprint:** Sections 5 (Rules 1–8), 6.2, 6.3, 6.4
- **Input:** Forge resolver payloads, Rovo action payloads, scheduled trigger events, workflow validator events
- **Output:** Typed JSON responses matching Section 6.3 resolver contract
- **Hands off to:** `C9` (Custom UI via `@forge/bridge`) and Rovo Agent
- **Invariants:**
  1. Contains **zero** safety math or decision logic—all logic delegates to `C1`–`C7`.
  2. Never wipes `heartbeats:<assetId>` in Forge Storage during scheduled runs.
  3. All external API calls (`@forge/api`) go through injected client wrappers in `src/shared/atlassian-clients.ts` so `C8` is testable offline with mocks.
  4. `runReadinessCheck` resolver and `runReadinessCheck` Rovo action call the **exact same** handler function.
- **Tests (`tests/handlers/forge-handlers.test.ts`):**
  - Mocked storage + mocked Atlassian clients: `runReadinessCheck`, `triggerHeartbeatAudit`, `loadDemoPreset`, `injectSimulatedEvent`, workflow validator.
  - Failure cases: missing shift in storage throws `SafeRangeError`; Atlassian API 500 surfaces loud `SafeRangeError` (no silent fallback to fake data).
- **Fail check:** `npm run verify && forge lint`

**Agent Prompt (C8):**
```text
[Shared Preamble]
TASK: Build component C8 in src/handlers/resolvers.ts, src/handlers/rovo.ts, src/handlers/trigger.ts, src/handlers/validator.ts.
Dependencies: src/contracts/*, src/shared/*, src/components/drift-detector, src/components/sop-verifier, src/components/readiness-engine, src/components/workflow-validator, src/components/heartbeat-auditor, src/components/seed-sandbox.
CONTEXT: Thin Forge glue layer. Rovo and Dashboard must share the exact same runReadinessCheck function.
Implement:
- Resolver functions matching Blueprint Section 6.3 (getDashboardState, runReadinessCheck, logStepCheck, triggerHeartbeatAudit, loadDemoPreset, injectSimulatedEvent).
- Rovo action handler delegating to runReadinessCheck.
- Scheduled trigger handler delegating to C6 and appending (never wiping) Forge Storage.
- Workflow validator handler delegating to C4.
HARD RULES: Zero business logic in handlers; never wipe Forge Storage heartbeats; never swallow API errors.
TESTS: Provided read-only in tests/handlers/forge-handlers.test.ts.
```

---

### C9: Dashboard Custom UI & Shift Panel
- **ID and name:** `C9 — Dashboard Custom UI & Shift Panel`
- **Tier:** `LIGHT`
- **Rigor:** `LIGHT` *(build with `ui-builder` agent)*
- **What it is:** Minimal, swappable React + Vite + TypeScript Control Dashboard (`static/dashboard/`) and Jira Shift Panel communicating strictly through `@forge/bridge` (`invoke(...)`), with a built-in fixture mock mode.
- **Connects to blueprint:** Sections 4 (Steps 1–3), 5 (Rule 6), 6.1, 7.2
- **Input:** `@forge/bridge` resolver responses (or `tests/fixtures/` when `VITE_MOCK_MODE=true`)
- **Output:** Interactive UI rendering Readiness Card (`PASS / REVIEW_REQUIRED / HOLD`), Preset Switcher, Judge Sandbox, and Shift Checklist
- **Hands off to:** Human Shift Supervisor / Judge
- **Invariants:**
  1. Never calls Atlassian APIs directly—only `invoke(...)` via `@forge/bridge` (or mock adapter).
  2. Never labels a Readiness Check as "AI Clearance".
  3. Renders cleanly in mock mode without a live Forge backend.
- **Tests (`tests/ui/dashboard.smoke.test.tsx`):**
  - Mock-mode smoke test: renders Dashboard, clicks **Run Readiness Check**, asserts `HOLD` badge and evidence list appear.
  - Failure case: resolver rejection displays a loud error banner (never blank screen).
- **Fail check:** `npm run verify && npm --prefix static/dashboard run build`

**Agent Prompt (C9):**
```text
[Shared Preamble]
TASK: Build component C9 in static/dashboard/src/App.tsx and static/dashboard/src/bridge.ts.
Dependencies: react, @forge/bridge, src/contracts/readiness.ts, src/contracts/sandbox.ts.
CONTEXT: Minimal swappable Custom UI for SafeRange Control Dashboard.
Implement:
- bridge.ts: wraps invoke(...) with a mock-mode switch (VITE_MOCK_MODE) using tests/fixtures/.
- App.tsx: Preset Switcher, Run Readiness Check button + structured result card, Judge Sandbox event buttons, and "Ask SafeRange" Rovo hint.
HARD RULES: Never use "AI Clearance"; never swallow bridge errors; keep styling minimal and clean for future UI swap.
TESTS: Provided read-only in tests/ui/dashboard.smoke.test.tsx.
```

---

### C5: Time-Limited Waiver Manager *(Stretch — build after C1–C9 vertical slice)*
- **ID and name:** `C5 — Time-Limited Waiver Manager`
- **Tier:** `MEDIUM`
- **Rigor:** `FULL` *(run Kiro IDE Correctness PBT + `trust-verifier`)*
- **What it is:** Role-checked request and approval logic for temporary, expiring workflow waivers.
- **Connects to blueprint:** Sections 3, 4 (Step 4), 6.3
- **Input:** `requestWaiver(shiftId, stepId, reason, actorId, nowIso)` / `approveWaiver(waiver, approverId, approverRoles, durationMinutes, nowIso)`
- **Output:** `WaiverRecord`
- **Hands off to:** `C4` (Workflow Validator) via `C8`
- **Invariants:**
  1. `approverId === waiver.requestedBy` **ALWAYS** throws `SafeRangeError("C5", "self-approval", ...)`.
  2. `approverRoles` must include `"SAFETY_OFFICER"`; otherwise throws `SafeRangeError("C5", "unauthorized", ...)`.
  3. `durationMinutes` must be `>= 15` and `<= 240` (4 hours max).
- **Tests (`tests/components/waiver-manager.test.ts` & `tests/adversarial/waiver-manager.adv.test.ts`):**
  - Valid request + Safety Officer approval → `APPROVED` with exact `expiresAtIso`.
  - Failure cases: self-approval blocked; line operator blocked; reason < 10 chars rejected.
  - Adversarial (5): (1) self-approval even when requester has `SAFETY_OFFICER` role, (2) `durationMinutes: 0` or `-30`, (3) `durationMinutes: 9999`, (4) approving an already `REJECTED` waiver, (5) `fast-check` property: `approvedBy !== requestedBy` always holds.
- **Fail check:** `npm run verify`

**Agent Prompt (C5):**
```text
[Shared Preamble]
TASK: Build component C5 in src/components/waiver-manager/index.ts.
Dependencies: src/contracts/waiver.ts, src/shared/errors.ts, src/shared/logger.ts.
CONTEXT: Permission-aware temporary bypass for faulty sensors.
Implement:
- export function createWaiverRequest(input: { waiverId: string; shiftId: string; stepId: string; reason: string; requestedBy: string; nowIso: string }): WaiverRecord
- export function approveWaiverRequest(input: { waiver: unknown; approverId: string; approverRoles: string[]; durationMinutes: number; nowIso: string }): WaiverRecord
HARD RULES: Block self-approval unconditionally; require SAFETY_OFFICER role; clamp duration to 15..240 minutes (reject outside range).
TESTS: Provided read-only in tests/components/waiver-manager.test.ts and tests/adversarial/waiver-manager.adv.test.ts.
```

---

## 7. Failure Localization Map

Update this table whenever a new failure mode is discovered. Every component has at least one entry.

| Symptom | Look at | First check |
| --- | --- | --- |
| `npm run verify` fails on schema or fixture mismatch | P3 (`src/contracts/`) | `npx vitest run tests/contracts.test.ts` |
| `npm run verify` fails on missing header or forbidden import | P3.5 (Guardrails) | `node scripts/check-headers.mjs` or `npx eslint src` |
| Verifier agent modified files unexpectedly | `.kiro/agents/trust-verifier.md` | `git status --porcelain` and inspect `permissions` allowlist |
| Progressive lateness or sensor creep not flagged (or false positive) | `C1` (`drift-detector`) | Check `[C1]` log line and `npx vitest run tests/components/drift-detector.test.ts` |
| Outdated SOP version (`v2.0` vs `v2.1`) not flagged as Revision Gap | `C2` (`sop-verifier`) | Check `[C2]` log line and `shift.sopVersionUsed` vs `latestSop.latestApprovedVersion` |
| Readiness card shows `PASS` despite a `FAIL` check or expired calibration | `C3` (`readiness-engine`) | Check `ReadinessReport.checks` array and `npx vitest run tests/adversarial/readiness-engine.adv.test.ts` |
| Jira transition allowed with incomplete step or expired waiver | `C4` (`workflow-validator`) | Check `[C4]` log line and `ValidationDecision.blockingReasons` |
| Line operator able to self-approve a waiver | `C5` (`waiver-manager`) | Check `[C5]` log line and `tests/adversarial/waiver-manager.adv.test.ts` |
| Daily Confluence report missing `AUDIT EXCEPTION` banner or missing history | `C6` (`heartbeat-auditor`) | Check `[C6]` log line and `heartbeats:<assetId>` in Forge Storage |
| Preset switch fails or Judge Sandbox event has no effect | `C7` (`seed-sandbox`) | Check `[C7]` log line and `npx vitest run tests/components/seed-sandbox.test.ts` |
| Rovo Agent returns different result than Dashboard, or API 403/500 | `C8` (`src/handlers/`) | Check `forge logs` for `[C8]` tag and verify `manifest.yml` scopes |
| Dashboard blank screen or broken `@forge/bridge` call | `C9` (`static/dashboard/`) | Run `VITE_MOCK_MODE=true npm --prefix static/dashboard run dev` and browser console |
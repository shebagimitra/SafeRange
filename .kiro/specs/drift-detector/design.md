# Design: Drift Detector (C1)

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

### C1: Drift Detector (**GOLDEN COMPONENT**)
- **ID and name:** `C1 — Drift Detector`
- **Tier:** `MEDIUM`
- **Rigor:** `FULL`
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
- **Fail check:** `npm run verify` (scoped: `npx vitest run tests/components/drift-detector.test.ts tests/adversarial/drift-detector.adv.test.ts && npm run verify`)

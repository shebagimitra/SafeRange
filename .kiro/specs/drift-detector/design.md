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
  3. 3 consecutive shifts with strictly increasing `lateMinutes` (2 strict increases, latest `>= 15`) triggers `DRIFT_WARNING`; latest `>= 45` or sensor `>= 90%` of a positive `sensorUpperLimit` for 2+ consecutive records triggers `DRIFT_CRITICAL`. See "Confirmed decisions (C1)" below.
  4. Empty history returns `status: "NONE"`, `windowDays: 0`, and an explicit reason—never fabricates data.
- **Tests (`tests/components/drift-detector.test.ts` & `tests/adversarial/drift-detector.adv.test.ts`):**
  - Normal: flat `lateMinutes: [0, 0, 0]` → `NONE`.
  - Progressive drift: `[0, 0, 15, 25, 40]` → `DRIFT_WARNING`.
  - Critical drift: `[15, 30, 50]` → `DRIFT_CRITICAL`.
  - Failure cases: invalid `HeartbeatRecord` throws `SafeRangeError`; empty array returns `NONE` with `windowDays: 0`.
  - Adversarial (5): (1) unsorted dates, (2) mixed `assetId`s in array, (3) negative `lateMinutes` rejected by schema, (4) `sensorUpperLimit === 0` (no divide-by-zero), (5) property-based test (`fast-check`): `status !== "NONE"` always has `reasons.length > 0`.
- **Fail check:** `npm run verify` (scoped: `npx vitest run tests/components/drift-detector.test.ts tests/adversarial/drift-detector.adv.test.ts && npm run verify`)

### Confirmed decisions (C1)
- **Warning lateness:** 3 consecutive shifts with strictly increasing `lateMinutes` (2 strict increases) and latest `>= 15` -> `DRIFT_WARNING`. Examples: `[15, 25, 40]` and `[0, 15, 25, 40]` -> warning. Equal values break the run.
- **Critical lateness:** latest `lateMinutes >= 45` -> `DRIFT_CRITICAL`, even without a rising trend. Example: `[15, 30, 50]` -> critical.
- **Sensor creep:** 2+ consecutive records with `maxSensorReading >= 0.9 * sensorUpperLimit` where the limit is positive (checked by multiplication, no division) -> `sensorCreepDetected: true` and `DRIFT_CRITICAL`. A limit `<= 0` skips the check for that record (it breaks any run) and adds a reason string naming the record. A null reading or null limit breaks a run without a reason.
- **Window:** records for other `assetId`s are ignored; the rest are sorted by `dateIso` then `shiftId` on a copy; only the last 7 are analysed. `windowDays` is the number of distinct `dateIso` values in that window. No records for the asset -> `NONE`, `windowDays: 0`, insufficient-history reason.
- **Duplicates:** two records for the asset with the same (`dateIso`, `shiftId`) throw `SafeRangeError('C1', 'validate', 'HEARTBEATS_DUPLICATE')`.
- **Other errors:** blank `assetId` -> `ASSET_ID_INVALID`; heartbeats failing `HeartbeatRecordSchema` (negative, NaN or Infinity numbers, bad dates, non-array) -> `HEARTBEATS_INVALID`. Both use component `C1`, step `validate`.

# Requirements: Drift Detector (C1)

- WHEN `assessDrift` receives an empty heartbeat array, THE SYSTEM SHALL return `status: "NONE"`, `windowDays: 0`, and a non-empty reason stating insufficient history.
- WHEN `assessDrift` receives 3 or more consecutive shifts with increasing `lateMinutes` ending at `>= 15`, THE SYSTEM SHALL return `status: "DRIFT_WARNING"` or `"DRIFT_CRITICAL"`.
- WHEN `assessDrift` receives invalid heartbeat data, THE SYSTEM SHALL throw a `SafeRangeError` naming component `C1`.
- WHEN `assessDrift` executes, THE SYSTEM SHALL NOT mutate the input array.

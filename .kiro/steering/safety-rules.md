---
inclusion: manual
---
# SafeRange Trust-Layer Invariants

1. `ReadinessReport.humanActionRequired` is always `true`.
2. Any `FAIL` check (out-of-service asset, expired calibration, SOP revision gap, critical drift) must force `HOLD`.
3. `WaiverRecord.approvedBy` can never equal `requestedBy`.
4. Expired, pending, or rejected waivers must never unlock `workflow-validator`.
5. No silent fallbacks or swallowed errors anywhere in `src/`.

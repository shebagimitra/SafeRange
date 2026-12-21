---
name: adversarial-pbt
description: How to write fast-check property-based and adversarial tests in tests/adversarial/.
---
# Adversarial & Property-Based Testing
1. Identify the 5 rules that would hurt most if broken.
2. Write explicit failing-edge tests (empty inputs, boundary timestamps, division by zero, mismatched IDs).
3. Add at least one `fast-check` (`fc.assert(fc.property(...))`) invariant test per FULL-rigor component.
4. Keep all adversarial tests permanently in `tests/adversarial/` so `npm run verify` runs them every time.

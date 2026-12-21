---
name: forge-component-pattern
description: Standard file header, IN/OUT/FAILS-WITH docstrings, Zod boundary validation, and SafeRangeError pattern for SafeRange components.
---
# SafeRange Component Pattern (Golden C1)
1. Start every file in `src/components/` with the 6-line header:
   `PURPOSE`, `INPUT`, `OUTPUT`, `CALLED BY`, `CALLS`, `IF IT BREAKS CHECK`.
2. Add `IN:`, `OUT:`, `FAILS-WITH:` JSDoc tags on every exported function.
3. Parse all `unknown` inputs once at the boundary with Zod; throw `SafeRangeError(component, step, code, message)` on failure.
4. Create a component logger once with `const logger = createLogger('<component-name>')` from `src/shared/logger.ts`, then log entry and exit with `logger.info(step, message, meta?)`.
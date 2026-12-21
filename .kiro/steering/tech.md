---
inclusion: always
---
# SafeRange Technical Rules

- **Runtime:** Native Atlassian Forge (Node.js 20+ / TypeScript). No external Python/FastAPI servers.
- **Deterministic First:** Never put safety pass/fail math in an LLM prompt. All safety logic lives in pure TypeScript components validated by Zod (`src/contracts/`).
- **Source of Truth:** Forge Storage (`@forge/storage`) is the structured source of truth. Never wipe `heartbeats:<assetId>` nightly. Render Confluence reports *from* Forge Storage; never parse HTML back out of Confluence.
- **Verification:** Done means `npm run verify` passes (`tsc --noEmit`, `eslint`, `check-headers.mjs`, `gitleaks`, `vitest`).

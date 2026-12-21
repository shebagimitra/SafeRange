---
inclusion: always
---
# SafeRange Directory & Boundary Rules

- `src/contracts/`: Zod schemas and TypeScript types (shared by all).
- `src/shared/`: `SafeRangeError`, `config.ts`, `logger.ts`, Atlassian client wrappers.
- `src/components/<name>/`: Independent, pure components (`C1`–`C7`). **Components must never import each other.**
- `src/handlers/`: Thin Forge glue (`C8`) wiring resolvers, triggers, validators, and Rovo actions to components.
- `static/dashboard/`: Swappable React + Vite Custom UI (`C9`) talking strictly via `@forge/bridge`.
- `tests/fixtures/`: All fixture text fields must start with `FIXTURE:`.

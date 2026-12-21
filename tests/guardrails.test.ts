// Permanent proof that the P3.5 ESLint guardrails fire. Lints in-memory snippets at virtual src/ paths.
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint();

async function ruleIdsFor(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((message) => message.ruleId ?? 'parse-error');
}

describe('ESLint guardrails', () => {
  it('bans cross-component imports', async () => {
    const ids = await ruleIdsFor('src/components/drift-detector/index.ts', "import { x } from '../sop-verifier/index';\nexport const y = x;\n");
    expect(ids).toContain('saferange/component-boundaries');
  });

  it('bans components importing handlers', async () => {
    const ids = await ruleIdsFor('src/components/drift-detector/index.ts', "export * from '../../handlers/index';\n");
    expect(ids).toContain('saferange/component-boundaries');
  });

  it('allows components to import contracts, shared, and their own folder', async () => {
    const code = [
      "import { HeartbeatRecordSchema } from '../../contracts/heartbeat';",
      "import { SafeRangeError } from '../../shared/errors';",
      "import { helper } from './helper';",
      'export const all = [HeartbeatRecordSchema, SafeRangeError, helper];',
      '',
    ].join('\n');
    expect(await ruleIdsFor('src/components/drift-detector/index.ts', code)).toEqual([]);
  });

  it('bans src/shared importing a component (no back door)', async () => {
    const ids = await ruleIdsFor('src/shared/logger.ts', "import { x } from '../components/drift-detector/index';\nexport const y = x;\n");
    expect(ids).toContain('saferange/component-boundaries');
  });

  it('bans process.env outside src/shared/config.ts', async () => {
    expect(await ruleIdsFor('src/components/c/index.ts', 'export const k = process.env.KEY;\n')).toContain('no-restricted-properties');
    expect(await ruleIdsFor('src/components/c/index.ts', 'const { env } = process;\nexport const k = env;\n')).toContain('no-restricted-properties');
    expect(await ruleIdsFor('src/components/c/index.ts', "import { env } from 'node:process';\nexport const k = env;\n")).toContain('no-restricted-imports');
    expect(await ruleIdsFor('src/shared/config.ts', 'export const k = process.env.KEY;\n')).toEqual([]);
  });

  it('bans empty and swallowed catches', async () => {
    expect(await ruleIdsFor('src/x.ts', 'try { JSON.parse("x"); } catch { }\n')).toContain('saferange/no-swallowed-catch');
    expect(await ruleIdsFor('src/x.ts', 'export function f() { try { return 1; } catch { return null; } }\n')).toContain('saferange/no-swallowed-catch');
    expect(await ruleIdsFor('src/x.ts', 'export const p = Promise.resolve().catch(() => undefined);\n')).toContain('saferange/no-swallowed-catch');
  });

  it('accepts catches that rethrow or return a SafeRangeError', async () => {
    const code = [
      "import { SafeRangeError } from './shared/errors';",
      'export function f() { try { return 1; } catch (cause) { throw new SafeRangeError("C1", "s", "E", "m", { cause }); } }',
      'export function g() { try { return 1; } catch { return new SafeRangeError("C1", "s", "E", "m"); } }',
      '',
    ].join('\n');
    expect(await ruleIdsFor('src/x.ts', code)).toEqual([]);
  });

  it('bans explicit any', async () => {
    expect(await ruleIdsFor('src/x.ts', 'export const v: any = 1;\n')).toContain('@typescript-eslint/no-explicit-any');
  });
});

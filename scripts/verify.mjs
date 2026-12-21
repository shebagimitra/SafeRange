import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const require = createRequire(import.meta.url);

function packageFile(name, relative) {
  try {
    return join(require.resolve(`${name}/package.json`), '..', relative);
  } catch {
    return null;
  }
}

function executable(name) {
  const suffixes = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const folder of (process.env.PATH || '').split(delimiter)) {
    for (const suffix of suffixes) {
      const candidate = join(folder, name + suffix.toLowerCase());
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function hasTests(directory) {
  if (!existsSync(directory)) return false;
  return readdirSync(directory, { withFileTypes: true }).some((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name !== 'node_modules' && hasTests(path);
    return entry.isFile() && /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name);
  });
}

const tsc = packageFile('typescript', 'bin/tsc');
const eslint = packageFile('eslint', 'bin/eslint.js');
const vitest = packageFile('vitest', 'vitest.mjs');
// Prefer the checksum-verified project-local binary (tools/gitleaks/, git-ignored), else gitleaks on PATH.
const localGitleaks = join('tools', 'gitleaks', process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks');
const gitleaks = existsSync(localGitleaks) ? localGitleaks : executable('gitleaks');
const eslintConfigs = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts'];
const checks = [
  { name: 'TypeScript', missing: [!tsc && 'local typescript package', !existsSync('tsconfig.json') && 'tsconfig.json'], command: process.execPath, args: [tsc, '--noEmit'] },
  { name: 'ESLint', missing: [!eslint && 'local eslint package', !eslintConfigs.some(existsSync) && 'ESLint flat config'], command: process.execPath, args: [eslint, '--max-warnings', '0', 'src', 'tests'] },
  { name: 'Headers and docstrings', missing: [!existsSync('scripts/check-headers.mjs') && 'scripts/check-headers.mjs'], command: process.execPath, args: ['scripts/check-headers.mjs'] },
  { name: 'Gitleaks', missing: [!gitleaks && 'gitleaks executable on PATH'], command: gitleaks, args: ['dir', '.', '--config', '.gitleaks.toml', '--redact', '--no-banner', '--verbose'] },
  { name: 'Vitest', missing: [!vitest && 'local vitest package', !hasTests('tests') && 'test files under tests/'], command: process.execPath, args: [vitest, 'run'] },
  // C9 dashboard runs in its own DOM (jsdom) environment, separate from root Node-environment Vitest.
  { name: 'Dashboard smoke (C9)', missing: [!existsSync('static/dashboard/package.json') && 'static/dashboard/package.json', !existsSync('static/dashboard/node_modules') && 'static/dashboard dependencies (npm --prefix static/dashboard install)'], command: 'npm', args: ['--prefix', 'static/dashboard', 'test'], shell: process.platform === 'win32' },
];

let failed = false;
for (const check of checks) {
  const missing = check.missing.filter(Boolean);
  if (missing.length) {
    console.error(`MISSING ${check.name}: ${missing.join(', ')}`);
    failed = true;
    continue;
  }
  console.log(`\nRUN ${check.name}`);
  const result = spawnSync(check.command, check.args, { stdio: 'inherit', shell: check.shell === true });
  if (result.error || result.status !== 0) {
    console.error(`FAIL ${check.name}: ${result.error?.message || `exit ${result.status ?? result.signal}`}`);
    failed = true;
  } else {
    console.log(`PASS ${check.name}`);
  }
}
if (failed) {
  console.error('\nVerification failed or could not run. Install and configure the missing checks before relying on this result.');
  process.exitCode = 1;
} else {
  console.log('\nAll verification checks passed.');
}

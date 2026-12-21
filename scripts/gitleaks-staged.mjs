// Runs gitleaks on staged changes only. Used by the git pre-commit hook; exits non-zero on a finding.
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
function onPath(name) {
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const folder of (process.env.PATH || '').split(delimiter)) {
    for (const suffix of suffixes) {
      const candidate = join(folder, name + suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
const local = join('tools', 'gitleaks', process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks');
const gitleaks = existsSync(local) ? local : onPath('gitleaks');
if (!gitleaks) {
  console.error('pre-commit: gitleaks not found (tools/gitleaks/ or PATH). Commit blocked.');
  process.exit(1);
}
const result = spawnSync(gitleaks, ['git', '--pre-commit', '--staged', '--config', '.gitleaks.toml', '--redact', '--no-banner'], { stdio: 'inherit' });
if (result.error || result.status !== 0) {
  console.error('pre-commit: gitleaks check failed. Commit blocked.');
  process.exit(1);
}

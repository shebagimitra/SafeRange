// Installs .git/hooks/pre-commit, which runs scripts/gitleaks-staged.mjs. Run once per clone: npm run setup-hooks
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const gitDir = join(root, '.git');
if (!existsSync(gitDir)) {
  console.error('setup-hooks: .git directory not found; run `git init` first.');
  process.exit(1);
}
const hooksDir = join(gitDir, 'hooks');
mkdirSync(hooksDir, { recursive: true });
const hook = join(hooksDir, 'pre-commit');
const body = `#!/bin/sh
# Installed by scripts/setup-hooks.mjs: block commits that contain secrets.
root="$(git rev-parse --show-toplevel)"
exec node "$root/scripts/gitleaks-staged.mjs"
`;
writeFileSync(hook, body, { mode: 0o755 });
chmodSync(hook, 0o755);
console.log(`setup-hooks: installed ${hook}`);

/**
 * PURPOSE: Single accessor for runtime settings; the only file allowed to read process.env.
 * INPUT: process.env (Forge variables) or an explicit env record in tests.
 * OUTPUT: validated, frozen SafeRangeConfig.
 * CALLED BY: src/shared/*, src/handlers/* (components receive settings as arguments, never read config).
 * CALLS: zod, src/shared/errors.ts.
 * IF IT BREAKS CHECK: tests/shared/config.test.ts
 */
import { z } from 'zod';
import { SafeRangeError } from './errors';

const ConfigSchema = z.strictObject({
  logLevel: z.enum(['debug', 'info', 'warn', 'error']),
});

export type SafeRangeConfig = Readonly<z.infer<typeof ConfigSchema>>;

type EnvRecord = Readonly<Record<string, string | undefined>>;

/**
 * Parse settings from an env record. Unset optional settings use documented defaults; set-but-invalid values throw.
 * IN: env: Record<string, string | undefined>.
 * OUT: frozen SafeRangeConfig.
 * FAILS-WITH: SafeRangeError('SHARED', 'load-config', 'CONFIG_INVALID').
 */
export function loadConfig(env: EnvRecord): SafeRangeConfig {
  const parsed = ConfigSchema.safeParse({
    // LOG_LEVEL default 'info' is documented, not a fallback for invalid input.
    logLevel: env['LOG_LEVEL'] ?? 'info',
  });
  if (!parsed.success) {
    throw new SafeRangeError('SHARED', 'load-config', 'CONFIG_INVALID', z.prettifyError(parsed.error), { cause: parsed.error });
  }
  return Object.freeze(parsed.data);
}

let cached: SafeRangeConfig | undefined;

/**
 * Process-wide config, read from process.env once and cached.
 * IN: none.
 * OUT: frozen SafeRangeConfig.
 * FAILS-WITH: SafeRangeError('SHARED', 'load-config', 'CONFIG_INVALID').
 */
export function getConfig(): SafeRangeConfig {
  cached ??= loadConfig(process.env);
  return cached;
}

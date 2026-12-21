import { describe, expect, it } from 'vitest';
import { getConfig, loadConfig } from '../../src/shared/config';
import { SafeRangeError } from '../../src/shared/errors';

describe('config', () => {
  it('reads LOG_LEVEL and returns a frozen object', () => {
    const config = loadConfig({ LOG_LEVEL: 'debug' });
    expect(config).toEqual({ logLevel: 'debug' });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('uses the documented default when LOG_LEVEL is unset', () => {
    expect(loadConfig({}).logLevel).toBe('info');
  });

  it('throws SafeRangeError on an invalid value instead of falling back', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(SafeRangeError);
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(/\[SHARED:load-config\] CONFIG_INVALID/);
  });

  it('getConfig caches a single instance', () => {
    expect(getConfig()).toBe(getConfig());
  });
});

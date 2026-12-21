import { describe, expect, it } from 'vitest';
import { isSafeRangeError, SafeRangeError } from '../../src/shared/errors';

describe('SafeRangeError', () => {
  it('names component, step, and code in fields and message', () => {
    const cause = new Error('root');
    const error = new SafeRangeError('C1', 'validate', 'INVALID_HEARTBEAT', 'lateMinutes must be >= 0', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(isSafeRangeError(error)).toBe(true);
    expect(error.name).toBe('SafeRangeError');
    expect(error.component).toBe('C1');
    expect(error.step).toBe('validate');
    expect(error.code).toBe('INVALID_HEARTBEAT');
    expect(error.message).toBe('[C1:validate] INVALID_HEARTBEAT: lateMinutes must be >= 0');
    expect(error.cause).toBe(cause);
    expect(error.toJSON()).toEqual({ component: 'C1', step: 'validate', code: 'INVALID_HEARTBEAT', message: error.message });
  });

  it('does not treat plain errors as SafeRangeError', () => {
    expect(isSafeRangeError(new Error('x'))).toBe(false);
    expect(isSafeRangeError('x')).toBe(false);
  });
});

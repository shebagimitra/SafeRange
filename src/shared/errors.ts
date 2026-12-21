/**
 * PURPOSE: Typed SafeRange error that names the failing component, step, and machine-readable code.
 * INPUT: component id, step name, error code, human message, optional underlying cause.
 * OUTPUT: SafeRangeError instances (thrown by every component, handler, and shared module).
 * CALLED BY: src/shared/config.ts, src/components/*, src/handlers/*.
 * CALLS: nothing (no dependencies).
 * IF IT BREAKS CHECK: tests/shared/errors.test.ts
 */

/** Every module allowed to raise a SafeRangeError. */
export const SAFERANGE_COMPONENTS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'SEED', 'SHARED'] as const;
export type SafeRangeComponent = (typeof SAFERANGE_COMPONENTS)[number];

export interface SafeRangeErrorOptions {
  readonly cause?: unknown;
}

export class SafeRangeError extends Error {
  override readonly name = 'SafeRangeError';
  readonly component: SafeRangeComponent;
  readonly step: string;
  readonly code: string;

  constructor(component: SafeRangeComponent, step: string, code: string, message: string, options: SafeRangeErrorOptions = {}) {
    super(`[${component}:${step}] ${code}: ${message}`, 'cause' in options ? { cause: options.cause } : undefined);
    this.component = component;
    this.step = step;
    this.code = code;
  }

  /**
   * Serialisable view for logs and resolver responses (never includes the stack).
   * IN: none.
   * OUT: plain object with component, step, code, message.
   * FAILS-WITH: never throws.
   */
  toJSON(): { component: SafeRangeComponent; step: string; code: string; message: string } {
    return { component: this.component, step: this.step, code: this.code, message: this.message };
  }
}

/**
 * Narrow an unknown caught value to SafeRangeError.
 * IN: value: unknown (typically a caught error).
 * OUT: true when value is a SafeRangeError.
 * FAILS-WITH: never throws.
 */
export function isSafeRangeError(value: unknown): value is SafeRangeError {
  return value instanceof SafeRangeError;
}

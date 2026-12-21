/**
 * PURPOSE: Component-tagged structured logger that emits one JSON line per event.
 * INPUT: component name at creation; step, message, and optional meta per call.
 * OUTPUT: JSON lines {level, component, step, message, meta?, timestamp} written to a sink (console by default).
 * CALLED BY: src/components/*, src/handlers/*, src/shared/*.
 * CALLS: nothing (no dependencies).
 * IF IT BREAKS CHECK: tests/shared/logger.test.ts
 */
export type LogLevel = 'info' | 'warn' | 'error';
export type LogMeta = Readonly<Record<string, unknown>>;
/** Receives the already-serialised JSON line. */
export type LogSink = (level: LogLevel, line: string) => void;
export interface Logger {
  readonly component: string;
  info(step: string, message: string, meta?: LogMeta): void;
  warn(step: string, message: string, meta?: LogMeta): void;
  error(step: string, message: string, meta?: LogMeta): void;
}
const consoleSink: LogSink = (level, line) => {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};
/** JSON.stringify replacer that never throws: bigint, Error, and circular references become plain values. */
function safeReplacer(): (key: string, value: unknown) => unknown {
  const ancestors: unknown[] = [];
  return function (this: unknown, _key: string, value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Error) {
      return { name: value.name, message: value.message, cause: value.cause };
    }
    if (typeof value !== 'object' || value === null) return value;
    // `this` is the object holding `value`; drop ancestors that are no longer on the current path.
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.includes(value)) return '[Circular]';
    ancestors.push(value);
    return value;
  };
}
/**
 * Create a logger whose every line carries the given component tag. Never log secrets or tokens in message or meta.
 * IN: component: string (non-empty, e.g. 'C1'); sink?: LogSink (defaults to console, used by tests).
 * OUT: Logger with info, warn, and error methods taking (step, message, meta?).
 * FAILS-WITH: TypeError when component is empty or blank; logging itself never throws.
 */
export function createLogger(component: string, sink: LogSink = consoleSink): Logger {
  if (component.trim() === '') {
    throw new TypeError('createLogger: component must be a non-empty string');
  }
  const emit = (level: LogLevel, step: string, message: string, meta?: LogMeta): void => {
    const entry = {
      level,
      component,
      step,
      message,
      ...(meta === undefined ? {} : { meta }),
      timestamp: new Date().toISOString(),
    };
    sink(level, JSON.stringify(entry, safeReplacer()));
  };
  return {
    component,
    info: (step, message, meta) => {
      emit('info', step, message, meta);
    },
    warn: (step, message, meta) => {
      emit('warn', step, message, meta);
    },
    error: (step, message, meta) => {
      emit('error', step, message, meta);
    },
  };
}

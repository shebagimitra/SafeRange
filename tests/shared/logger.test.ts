import { describe, expect, it } from 'vitest';
import { createLogger, type LogLevel } from '../../src/shared/logger';
function capture(): { lines: { level: LogLevel; line: string }[]; sink: (level: LogLevel, line: string) => void } {
  const lines: { level: LogLevel; line: string }[] = [];
  return {
    lines,
    sink: (level, line) => {
      lines.push({ level, line });
    },
  };
}
describe('logger', () => {
  it('emits JSON with component, step, message, level, and timestamp', () => {
    const { lines, sink } = capture();
    createLogger('C1', sink).info('parse', 'FIXTURE: started');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]?.line ?? '') as Record<string, unknown>;
    expect(parsed).toMatchObject({ level: 'info', component: 'C1', step: 'parse', message: 'FIXTURE: started' });
    expect(parsed).not.toHaveProperty('meta');
    expect(Number.isNaN(Date.parse(String(parsed['timestamp'])))).toBe(false);
  });
  it('routes each method to its level and includes meta', () => {
    const { lines, sink } = capture();
    const log = createLogger('C2', sink);
    log.info('a', 'm');
    log.warn('b', 'm', { assetId: 'FIXTURE-1' });
    log.error('c', 'm');
    expect(lines.map((entry) => entry.level)).toEqual(['info', 'warn', 'error']);
    expect(JSON.parse(lines[1]?.line ?? '')).toMatchObject({ meta: { assetId: 'FIXTURE-1' } });
  });
  it('never throws on circular, bigint, or Error meta', () => {
    const { lines, sink } = capture();
    const circular: Record<string, unknown> = { id: 1 };
    circular['self'] = circular;
    createLogger('C3', sink).error('x', 'boom', { circular, big: 10n, err: new Error('bad') });
    const meta = (JSON.parse(lines[0]?.line ?? '') as { meta: Record<string, unknown> }).meta;
    expect(meta['circular']).toEqual({ id: 1, self: '[Circular]' });
    expect(meta['big']).toBe('10');
    expect(meta['err']).toMatchObject({ name: 'Error', message: 'bad' });
  });
  it('allows the same object twice when it is not circular', () => {
    const { lines, sink } = capture();
    const shared = { n: 1 };
    createLogger('C4', sink).info('x', 'm', { a: shared, b: shared });
    expect(JSON.parse(lines[0]?.line ?? '')).toMatchObject({ meta: { a: { n: 1 }, b: { n: 1 } } });
  });
  it('rejects a blank component', () => {
    expect(() => createLogger('  ')).toThrow(TypeError);
  });
});

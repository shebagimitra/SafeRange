import { useState } from 'react';
import type { DashboardState } from '../types';

type Heartbeat = DashboardState['preset']['heartbeats'][number];

export const WARN_MIN = 15;
export const CRIT_MIN = 45;
const SENSOR_WARN_RATIO = 0.9;

const W = 640;
const H = 220;
const PAD = { l: 44, r: 16, t: 14, b: 34 };

interface ChartProps {
  heartbeats: Heartbeat[];
  highlightKey: string | null;
  /** Today's live shift readings; undefined (or null fields) when nothing has been signed or measured yet. */
  live?: LiveToday | undefined;
}

/** Today's live numbers computed from the active shift's steps (display only; safety verdicts stay in the backend). */
export interface LiveToday {
  /** Largest minutes any signed step was past its deadline, or null when no step is signed off. */
  lateMinutes: number | null;
  /** Highest sensor reading on any step, or null when none. */
  sensorReading: number | null;
  /** Safe limit from the most recent heartbeat that recorded one. */
  sensorLimit: number | null;
}

export function liveToday(state: DashboardState): LiveToday | undefined {
  const steps = state.preset.activeShift.steps;
  const signed = steps.filter((s) => s.completedAtIso !== null);
  const readings = steps.map((s) => s.sensorValue).filter((v): v is number => v !== null);
  if (signed.length === 0 && readings.length === 0) return undefined;
  const late = signed.map((s) => Math.max(0, Math.floor((Date.parse(s.completedAtIso as string) - Date.parse(s.scheduledAtIso)) / 60000)));
  const limit = [...state.preset.heartbeats].reverse().find((hb) => hb.sensorUpperLimit !== null)?.sensorUpperLimit ?? null;
  return { lateMinutes: late.length > 0 ? Math.max(...late) : null, sensorReading: readings.length > 0 ? Math.max(...readings) : null, sensorLimit: limit };
}
export const hbKey = (hb: Heartbeat): string => `${hb.dateIso}|${hb.shiftId}`;

/** Bars of lateMinutes per heartbeat with dashed Drift Warning (15) and Drift Critical (45) reference lines. */
export function LatenessChart({ heartbeats, highlightKey, live }: ChartProps) {
  const [sel, setSel] = useState<number | null>(null);
  const yMax = Math.max(60, Math.ceil(Math.max(0, live?.lateMinutes ?? 0, ...heartbeats.map((h) => h.lateMinutes)) / 10) * 10 + 5);
  const innerW = W - PAD.l - PAD.r;
  const innerH = H - PAD.t - PAD.b;
  const y = (v: number): number => PAD.t + innerH - (v / yMax) * innerH;
  const liveLate = live?.lateMinutes ?? null;
  const slots = heartbeats.length + (liveLate !== null ? 1 : 0);
  const slot = slots > 0 ? innerW / slots : innerW;
  const barW = Math.min(36, slot * 0.6);
  const chosen = sel !== null ? heartbeats[sel] : undefined;
  const tone = (m: number): string => (m >= CRIT_MIN ? 'bar-crit' : m >= WARN_MIN ? 'bar-warn' : 'bar-ok');

  return (
    <div className="chart">
      <h3>Sign-Off Lateness Trend</h3>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Sign-off lateness in minutes per day, with reference lines at 15 and 45 minutes">
        {[0, 15, 30, 45, 60].filter((t) => t <= yMax).map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" className="axis">{t}</text>
          </g>
        ))}
        <line x1={PAD.l} x2={W - PAD.r} y1={y(WARN_MIN)} y2={y(WARN_MIN)} className="ref ref-warn" data-testid="ref-warn" />
        <line x1={PAD.l} x2={W - PAD.r} y1={y(CRIT_MIN)} y2={y(CRIT_MIN)} className="ref ref-crit" data-testid="ref-crit" />
        <text x={W - PAD.r} y={y(WARN_MIN) - 4} textAnchor="end" className="ref-label ref-warn-t">15 min Drift Warning</text>
        <text x={W - PAD.r} y={y(CRIT_MIN) - 4} textAnchor="end" className="ref-label ref-crit-t">45 min Drift Critical</text>
        {heartbeats.map((hb, i) => {
          const cx = PAD.l + slot * i + slot / 2;
          const top = y(hb.lateMinutes);
          return (
            <g
              key={hbKey(hb)}
              tabIndex={0}
              className={`bar-group ${highlightKey === hbKey(hb) ? 'hl' : ''} ${sel === i ? 'sel' : ''}`}
              onMouseEnter={() => setSel(i)}
              onMouseLeave={() => setSel(null)}
              onFocus={() => setSel(i)}
              onBlur={() => setSel(null)}
            >
              <title>{`${hb.dateIso} ${hb.shiftId}: ${hb.lateMinutes} min late`}</title>
              <rect x={cx - barW / 2} y={top} width={barW} height={Math.max(1, PAD.t + innerH - top)} rx={3} className={`bar ${tone(hb.lateMinutes)}`} />
              <text x={cx} y={top - 4} textAnchor="middle" className="bar-val">{hb.lateMinutes}</text>
              <text x={cx} y={H - 12} textAnchor="middle" className="axis">{hb.dateIso.slice(5)}</text>
            </g>
          );
        })}
        {liveLate !== null && (
          <g className="bar-group live" data-testid="live-lateness">
            <title>{`Today (Live): ${liveLate} min late`}</title>
            <rect x={PAD.l + slot * heartbeats.length + slot / 2 - barW / 2} y={y(liveLate)} width={barW} height={Math.max(1, PAD.t + innerH - y(liveLate))} rx={3} className={`bar ${tone(liveLate)}`} />
            <text x={PAD.l + slot * heartbeats.length + slot / 2} y={y(liveLate) - 4} textAnchor="middle" className="bar-val">{liveLate}</text>
            <text x={PAD.l + slot * heartbeats.length + slot / 2} y={H - 12} textAnchor="middle" className="axis">Today (Live)</text>
          </g>
        )}
      </svg>
      <p className="muted small" aria-live="polite">
        {chosen ? `${chosen.dateIso} (${chosen.shiftId}): ${chosen.lateMinutes} min late` : 'Hover or focus a bar for details. Bars turn amber at 15 min and red at 45 min.'}
      </p>
    </div>
  );
}

/** Peak sensor reading as a share of the safe limit, flagged at 90% and above. */
export function SensorBars({ heartbeats, highlightKey, live }: ChartProps) {
  const liveReading = live?.sensorReading ?? null;
  const liveLimit = live?.sensorLimit ?? null;
  const liveRatio = liveReading !== null && liveLimit !== null && liveLimit > 0 ? liveReading / liveLimit : null;
  const liveTone = liveRatio === null ? 'g-ok' : liveRatio >= 1 ? 'g-crit' : liveRatio >= SENSOR_WARN_RATIO ? 'g-warn' : 'g-ok';
  return (
    <div className="chart">
      <h3>Peak Sensor vs. Safe Limit</h3>
      <ul className="gauges" aria-label="Peak sensor readings">
        {heartbeats.map((hb) => {
          const has = hb.maxSensorReading !== null && hb.sensorUpperLimit !== null && hb.sensorUpperLimit > 0;
          const ratio = has ? (hb.maxSensorReading as number) / (hb.sensorUpperLimit as number) : 0;
          const tone = ratio >= 1 ? 'g-crit' : ratio >= SENSOR_WARN_RATIO ? 'g-warn' : 'g-ok';
          return (
            <li key={hbKey(hb)} className={`gauge ${highlightKey === hbKey(hb) ? 'hl' : ''}`}>
              <span className="g-date">{hb.dateIso.slice(5)}</span>
              {has ? (
                <>
                  <span className="g-track" role="meter" aria-label={`${hb.dateIso} peak sensor`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)}>
                    <span className={`g-fill ${tone}`} style={{ width: `${Math.min(100, ratio * 100)}%` }} />
                    <span className="g-mark" style={{ left: `${SENSOR_WARN_RATIO * 100}%` }} />
                  </span>
                  <span className={`g-val ${tone}-t`}>
                    {hb.maxSensorReading} / {hb.sensorUpperLimit} ({Math.round(ratio * 100)}%)
                  </span>
                </>
              ) : (
                <span className="muted small g-na">No sensor limit recorded</span>
              )}
            </li>
          );
        })}
        {liveReading !== null && (
          <li className="gauge live" data-testid="live-sensor">
            <span className="g-date">Today (Live)</span>
            {liveRatio !== null && liveLimit !== null ? (
              <>
                <span className="g-track" role="meter" aria-label="Today (Live) peak sensor" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(Math.min(100, liveRatio * 100))}>
                  <span className={`g-fill ${liveTone}`} style={{ width: `${Math.min(100, liveRatio * 100)}%` }} />
                  <span className="g-mark" style={{ left: `${SENSOR_WARN_RATIO * 100}%` }} />
                </span>
                <span className={`g-val ${liveTone}-t`} style={liveRatio >= 1 ? { fontWeight: 700, color: '#c62828' } : undefined}>
                  {liveReading} / {liveLimit} ({Math.round(liveRatio * 100)}%{liveRatio >= 1 ? ' \u2014 OVER LIMIT' : ''})
                </span>
              </>
            ) : (
              <span className="g-val">{liveReading} (no safe limit recorded)</span>
            )}
          </li>
        )}
      </ul>
      <p className="muted small">Marker at 90% of the safe limit.</p>
    </div>
  );
}

interface TableProps {
  heartbeats: Heartbeat[];
  highlightKey: string | null;
}

export function HeartbeatTable({ heartbeats, highlightKey }: TableProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="hb-table">
      <button className="btn-link" aria-expanded={open} aria-controls="hb-table-body" onClick={() => setOpen((v) => !v)}>
        {open ? 'Hide exact numbers' : 'Show exact numbers'}
      </button>
      {open && (
        <table id="hb-table-body">
          <thead>
            <tr><th>Date</th><th>Shift</th><th>Late (min)</th><th>Missing steps</th><th>Max sensor</th><th>Audit</th></tr>
          </thead>
          <tbody>
            {heartbeats.map((hb) => (
              <tr key={hbKey(hb)} className={highlightKey === hbKey(hb) ? 'hl-row' : ''} data-highlight={highlightKey === hbKey(hb) ? 'true' : undefined}>
                <td>{hb.dateIso}</td><td>{hb.shiftId}</td><td>{hb.lateMinutes}</td>
                <td>{hb.missingStepIds.length}</td>
                <td>{hb.maxSensorReading ?? 'n/a'} / {hb.sensorUpperLimit ?? 'n/a'}</td>
                <td>{hb.auditStatus}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

interface PanelProps {
  state: DashboardState;
  highlightKey: string | null;
}

export function TelemetryPanel({ state, highlightKey }: PanelProps) {
  const heartbeats = state.preset.heartbeats.slice(-6);
  const live = liveToday(state);
  return (
    <section className="panel" aria-labelledby="hb-h">
      <div className="panel-head"><h2 id="hb-h">Recent Heartbeats</h2></div>
      <div className="charts">
        <LatenessChart heartbeats={heartbeats} highlightKey={highlightKey} live={live} />
        <SensorBars heartbeats={heartbeats} highlightKey={highlightKey} live={live} />
      </div>
      <HeartbeatTable heartbeats={heartbeats} highlightKey={highlightKey} />
    </section>
  );
}

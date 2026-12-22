import { useState } from 'react';
import type { ReadinessReport } from '../types';
import { isSafetyOfficer, type ActiveActor } from './ActiveRoleBar';

type CheckCode = ReadinessReport['checks'][number]['code'];
type CheckStatus = ReadinessReport['checks'][number]['status'];

const LAYERS: { code: CheckCode; name: string }[] = [
  { code: 'ASSET', name: 'Equipment & Calibration' },
  { code: 'SOP', name: 'SOP Revision Match' },
  { code: 'DRIFT', name: 'Drift Trend' },
  { code: 'TWG', name: 'Linked Evidence (TWG)' },
];

const PLAIN: Record<CheckStatus, string> = { PASS: 'Layer holds', WARN: 'Needs a look', FAIL: 'Breach' };
const VERDICT_LABEL: Record<ReadinessReport['status'], string> = { PASS: 'PASS', REVIEW_REQUIRED: 'REVIEW REQUIRED', HOLD: 'HOLD' };

const AXIS_Y = 138;
const LAYER_X = [130, 280, 430, 580];
const SLAB_W = 70;

function Shield({ cx }: { cx: number }) {
  return (
    <g transform={`translate(${cx - 14} ${AXIS_Y - 17})`} aria-hidden="true">
      <path className="shield" d="M14 0 L28 5 V18 C28 27 21 32 14 35 C7 32 0 27 0 18 V5 Z" />
      <path className="shield-tick" d="M8 17 L13 22 L21 12" />
    </g>
  );
}

function Hole({ cx, status }: { cx: number; status: CheckStatus }) {
  if (status === 'FAIL') return <ellipse className="hole hole-fail" cx={cx} cy={AXIS_Y} rx={17} ry={26} />;
  if (status === 'WARN') return <ellipse className="hole hole-warn" cx={cx} cy={AXIS_Y + 30} rx={14} ry={20} />;
  return null;
}

interface Props {
  report: ReadinessReport | null;
  busy?: boolean;
  /** Actor from the shared Active Role bar, recorded as the reviewer of a drift sign-off; null while the live Jira identity is unavailable. */
  actor?: ActiveActor | null;
  /** Demo mode helper: selects the Safety Officer persona in the Active Role bar. */
  onSwitchToSafetyOfficer?: () => void;
  /** Records a supervisor drift review; resolves to an error message, or null on success. */
  onClearDrift?: (reason: string) => Promise<string | null>;
  /** Safety Officer verification that out-of-service equipment is ready again; resolves to an error message, or null on success. */
  onClearEquipment?: (reason: string) => Promise<string | null>;
}
const MIN_DRIFT_REASON = 10;
const LIVE_BREACH_PREFIX = 'Live sensor breach';

/** Four-layer "Swiss cheese" defense diagram. Statuses come straight from the deterministic readiness checks. */
export function SwissCheese({ report, busy = false, actor = null, onSwitchToSafetyOfficer, onClearDrift, onClearEquipment }: Props) {
  const [hover, setHover] = useState<CheckCode | null>(null);
  const [driftReason, setDriftReason] = useState('');
  const [driftError, setDriftError] = useState<string | null>(null);
  const submitDrift = async () => {
    if (!onClearDrift) return;
    if (driftReason.trim().length < MIN_DRIFT_REASON) return setDriftError(`Reason must be at least ${MIN_DRIFT_REASON} characters.`);
    if (actor === null) return setDriftError('No reviewer selected. Pick an identity in the Active Role bar.');
    setDriftError(null);
    const error = await onClearDrift(driftReason.trim());
    if (error === null) setDriftReason('');
    else setDriftError(error);
  };
  const [equipReason, setEquipReason] = useState('');
  const [equipError, setEquipError] = useState<string | null>(null);
  const submitEquip = async () => {
    if (!onClearEquipment) return;
    if (equipReason.trim().length < MIN_DRIFT_REASON) return setEquipError(`Reason must be at least ${MIN_DRIFT_REASON} characters.`);
    if (actor === null) return setEquipError('No reviewer selected. Pick an identity in the Active Role bar.');
    setEquipError(null);
    const error = await onClearEquipment(equipReason.trim());
    if (error === null) setEquipReason('');
    else setEquipError(error);
  };
  const statusOf = (code: CheckCode): CheckStatus | null => report?.checks.find((c) => c.code === code)?.status ?? null;
  const summaryOf = (code: CheckCode): string => report?.checks.find((c) => c.code === code)?.summary ?? 'Not evaluated yet.';
  const statuses = LAYERS.map((l) => statusOf(l.code));
  const firstPass = statuses.findIndex((s) => s === 'PASS' || s === null);
  const arrowEnd = !report ? null : firstPass === -1 ? 745 : (LAYER_X[firstPass] ?? 745);
  const breachCount = statuses.filter((s) => s === 'FAIL').length;
  const label = report
    ? `Safety barrier diagram. Verdict ${VERDICT_LABEL[report.status]}. ${breachCount} layer${breachCount === 1 ? '' : 's'} breached.`
    : 'Safety barrier diagram. No readiness result yet.';

  return (
    <section className="panel" aria-labelledby="rc-h">
      <div className="panel-head">
        <h2 id="rc-h">Readiness Check</h2>
        {report ? (
          <span className={`verdict status-${report.status}`} data-testid="readiness-badge">{VERDICT_LABEL[report.status]}</span>
        ) : (
          <span className="verdict status-NONE" data-testid="readiness-badge">NOT RUN</span>
        )}
      </div>
      {report && <p className="muted small">Evaluated {report.evaluatedAtIso}</p>}
      <svg className={`swiss ${report ? `verdict-${report.status}` : ''}`} viewBox="0 0 780 276" role="img" aria-label={label}>
        <defs>
          <marker id="arrowhead" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto">
            <path d="M0 0 L10 4 L0 8 Z" className="arrow-fill" />
          </marker>
        </defs>
        <text x="14" y={AXIS_Y - 12} className="svg-small">Drift</text>
        {LAYERS.map((layer, i) => {
          const x = LAYER_X[i] ?? 0;
          const status = statuses[i] ?? null;
          const cls = status ? `layer-${status}` : 'layer-NONE';
          return (
            <g
              key={layer.code}
              className={`slab ${cls} ${hover === layer.code ? 'active' : ''}`}
              data-testid={`layer-${layer.code}`}
              tabIndex={0}
              onMouseEnter={() => setHover(layer.code)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(layer.code)}
              onBlur={() => setHover(null)}
            >
              <title>{`${layer.name}: ${status ?? 'not evaluated'}`}</title>
              <polygon className="slab-face" points={`${x},44 ${x + SLAB_W},28 ${x + SLAB_W},232 ${x},248`} />
              <polygon className="slab-edge" points={`${x},44 ${x + 14},38 ${x + SLAB_W + 14},22 ${x + SLAB_W},28`} />
              {/* Decorative off-axis holes: always present, never aligned with the drift path. */}
              <ellipse className="hole hole-off" cx={x + 30} cy={AXIS_Y - 62} rx={9} ry={12} />
              <ellipse className="hole hole-off" cx={x + 42} cy={AXIS_Y + 66} rx={10} ry={13} />
              {status && <Hole cx={x + SLAB_W / 2} status={status} />}
              {status === 'PASS' && <Shield cx={x + SLAB_W / 2} />}
              <text x={x + SLAB_W / 2} y={22} textAnchor="middle" className={`svg-status st-${status ?? 'NONE'}`}>
                {status ?? '--'}
              </text>
              <text x={x + SLAB_W / 2} y={262} textAnchor="middle" className="svg-name">
                {layer.name.split(' (')[0]}
              </text>
            </g>
          );
        })}
        {arrowEnd !== null && arrowEnd > 20 && (
          <line
            x1={50}
            y1={AXIS_Y}
            x2={arrowEnd}
            y2={AXIS_Y}
            className={`path ${firstPass === -1 ? 'path-open' : 'path-blocked'}`}
            markerEnd={firstPass === -1 ? 'url(#arrowhead)' : undefined}
          />
        )}
        {report && firstPass === -1 && <text x="750" y={AXIS_Y - 12} textAnchor="end" className="svg-small st-FAIL">Holes aligned</text>}
      </svg>
      {report?.status === 'HOLD' && (
        <p className="hold-note" role="note">
          HOLD: at least one layer is breached. Resolve or explicitly accept the breach before the shift proceeds.
        </p>
      )}
      <ul className="layer-cards" aria-label="Evidence">
        {LAYERS.map((layer) => {
          const status = statusOf(layer.code);
          const liveBreach = layer.code === 'DRIFT' && status === 'FAIL' && summaryOf('DRIFT').includes(LIVE_BREACH_PREFIX);
          const canReview = layer.code === 'DRIFT' && (status === 'WARN' || status === 'FAIL') && !liveBreach && onClearDrift !== undefined;
          const canVerifyEquipment = layer.code === 'ASSET' && status === 'FAIL' && summaryOf('ASSET').includes('OUT_OF_SERVICE') && onClearEquipment !== undefined;
          return (
            <li key={layer.code} className={`layer-card ${status ? `lc-${status}` : ''} ${hover === layer.code ? 'active' : ''}`}>
              <div className="lc-top">
                <span className={`pill check-${status ?? 'NONE'}`}>{status ?? 'N/A'}</span>
                <strong>{layer.name}</strong>
              </div>
              <div className="lc-plain">{status ? PLAIN[status] : 'Not evaluated'}</div>
              <p className="lc-summary"><span className="visually-hidden">{layer.code}: </span>{summaryOf(layer.code)}</p>
              {liveBreach && <p className="drift-hint" role="note">Re-verify the over-limit step in the Shift Checklist below to clear this breach.</p>}
              {canReview && (
                <form
                  className="drift-review"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitDrift();
                  }}
                >
                  <label>
                    <span className="visually-hidden">Supervisor sign-off reason</span>
                    <input value={driftReason} onChange={(e) => setDriftReason(e.target.value)} placeholder="Supervisor sign-off reason (min 10 chars)" aria-label="Supervisor sign-off reason" autoComplete="off" />
                  </label>
                  {driftError && <p className="form-error" role="alert">{driftError}</p>}
                  <button type="submit" className="btn-primary" disabled={busy}>Clear Drift Hold</button>
                  <span className="muted small">Reviewing as {actor?.label ?? 'no identity'}</span>
                  {!isSafetyOfficer(actor) && (
                    <span className="role-needed" data-testid="drift-role-needed">
                      Requires Safety Officer role
                      {actor?.mode !== 'LIVE_JIRA' && onSwitchToSafetyOfficer && (
                        <button type="button" className="btn-link" onClick={onSwitchToSafetyOfficer}>Switch to Safety Officer</button>
                      )}
                    </span>
                  )}
                </form>
              )}
              {canVerifyEquipment && (
                <form
                  className="drift-review"
                  aria-label="Verify Equipment Ready"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitEquip();
                  }}
                >
                  <label>
                    <span className="visually-hidden">Equipment verification reason</span>
                    <input value={equipReason} onChange={(e) => setEquipReason(e.target.value)} placeholder="Equipment verification reason (min 10 chars)" aria-label="Equipment verification reason" autoComplete="off" />
                  </label>
                  {equipError && <p className="form-error" role="alert">{equipError}</p>}
                  <button type="submit" className="btn-primary" disabled={busy}>Verify Equipment Ready</button>
                  <span className="muted small">Verifying as {actor?.label ?? 'no identity'}</span>
                  {!isSafetyOfficer(actor) && (
                    <span className="role-needed" data-testid="equipment-role-needed">
                      Requires Safety Officer role
                      {actor?.mode !== 'LIVE_JIRA' && onSwitchToSafetyOfficer && (
                        <button type="button" className="btn-link" onClick={onSwitchToSafetyOfficer}>Switch to Safety Officer</button>
                      )}
                    </span>
                  )}
                </form>
              )}
            </li>
          );
        })}
      </ul>
      <p className="advisory">Advisory only &mdash; a human shift supervisor makes the final decision.</p>
    </section>
  );
}

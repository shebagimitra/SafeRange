import { useState } from 'react';
import type { ShiftRecord, ValidationDecision, WaiverRecord } from '../types';

export interface DemoActor {
  id: string;
  label: string;
  roles: string[];
}

/** Demo personas. The live Jira group lookup replaces these in Phase P6. */
export const DEMO_ACTORS: DemoActor[] = [
  { id: 'op-1', label: 'Line Operator', roles: [] },
  { id: 'op-2', label: 'Line Operator 2', roles: [] },
  { id: 'safety-officer-1', label: 'Safety Officer', roles: ['SAFETY_OFFICER'] },
];

export const DURATIONS = [15, 60, 120, 240];
export const MIN_REASON = 10;

interface Props {
  shift: ShiftRecord;
  waivers: WaiverRecord[];
  gate: ValidationDecision | null;
  gateError: string | null;
  busy: boolean;
  onRecheck: () => void;
  /** Resolves to an error message, or null on success. */
  onRequest: (stepId: string, reason: string, actor: DemoActor) => Promise<string | null>;
  onApprove: (waiverId: string, durationMinutes: number, actor: DemoActor) => Promise<string | null>;
}

const stamp = (iso: string | null): string => (iso === null ? 'Set on approval' : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`);

/** C4 gate strip plus the C5 waiver workflow. All allow/deny decisions come from the resolvers, never from this file. */
export function Waivers({ shift, waivers, gate, gateError, busy, onRecheck, onRequest, onApprove }: Props) {
  const [actorId, setActorId] = useState(DEMO_ACTORS[0]!.id);
  const [stepId, setStepId] = useState('');
  const [reason, setReason] = useState('');
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const actor = DEMO_ACTORS.find((a) => a.id === actorId) ?? DEMO_ACTORS[0]!;
  const selectedStep = shift.steps.some((s) => s.stepId === stepId) ? stepId : (shift.steps[0]?.stepId ?? '');

  const submit = async () => {
    setPanelError(null);
    if (selectedStep === '') return setFormError('Pick a step.');
    if (reason.trim().length < MIN_REASON) return setFormError(`Reason must be at least ${MIN_REASON} characters.`);
    setFormError(null);
    const error = await onRequest(selectedStep, reason.trim(), actor);
    if (error === null) setReason('');
    else setPanelError(error);
  };

  const approve = async (waiverId: string) => {
    setPanelError(null);
    const error = await onApprove(waiverId, durations[waiverId] ?? DURATIONS[1]!, actor);
    if (error !== null) setPanelError(error);
  };

  return (
    <section className="panel" aria-labelledby="waiver-h">
      <div className="panel-head">
        <h2 id="waiver-h">Workflow Gate &amp; Time-Limited Waivers</h2>
        <span className="muted small">{shift.shiftId}</span>
      </div>

      <div className={`gate ${gate === null ? 'gate-none' : gate.allowed ? 'gate-allowed' : 'gate-blocked'}`} data-testid="gate-strip" aria-live="polite">
        <div className="gate-top">
          <span className="gate-verdict" data-testid="gate-verdict">{gate === null ? 'CHECKING' : gate.allowed ? 'ALLOWED' : 'BLOCKED'}</span>
          <span className="gate-title">Shift transition gate (C4)</span>
          <button className="btn-secondary gate-btn" onClick={onRecheck} disabled={busy}>Re-check Gate</button>
        </div>
        {gateError && <p className="form-error">{gateError}</p>}
        {gate && gate.blockingReasons.length > 0 && (
          <ul className="gate-reasons" aria-label="Blocking reasons">
            {gate.blockingReasons.map((r) => <li key={r}>{r}</li>)}
          </ul>
        )}
        <p className="gate-applied small" data-testid="gate-applied">
          Applied waivers: {gate && gate.appliedWaiverIds.length > 0 ? gate.appliedWaiverIds.join(', ') : 'none'}
        </p>
      </div>

      <div className="persona">
        <p className="demo-label">Demo Actor Mode &mdash; live Jira group lookup connects in Phase P6</p>
        <div className="segmented segmented-light" role="group" aria-label="Demo actor">
          {DEMO_ACTORS.map((a) => (
            <button key={a.id} aria-pressed={a.id === actor.id} onClick={() => setActorId(a.id)}>
              {a.label} ({a.id}, roles: [{a.roles.map((r) => `"${r}"`).join(', ')}])
            </button>
          ))}
        </div>
      </div>

      {panelError && (
        <div role="alert" className="waiver-error" data-testid="waiver-error">
          <strong>Waiver rejected:</strong> {panelError}
          <button className="btn-link" onClick={() => setPanelError(null)}>Dismiss</button>
        </div>
      )}

      <form
        className="waiver-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label>
          Step
          <select value={selectedStep} onChange={(e) => setStepId(e.target.value)}>
            {shift.steps.map((s) => <option key={s.stepId} value={s.stepId}>{s.stepId}{s.completedAtIso === null ? '' : ' (signed off)'}</option>)}
          </select>
        </label>
        <label className="waiver-reason">
          Reason (min {MIN_REASON} characters)
          <input value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>Request Waiver</button>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <p className="muted small waiver-as">Requesting as {actor.label} ({actor.id})</p>
      </form>

      {waivers.length === 0 ? (
        <p className="muted small">No waivers for this shift.</p>
      ) : (
        <ul className="waivers" aria-label="Waivers">
          {waivers.map((w) => (
            <li key={w.waiverId} className="waiver">
              <div className="waiver-top">
                <strong>{w.waiverId}</strong>
                <span className="muted">Step {w.stepId}</span>
                <span className={`pill waiver-${w.status}`} data-testid={`waiver-status-${w.waiverId}`}>{w.status}</span>
              </div>
              <div className="small muted">
                Requested by {w.requestedBy}
                {w.approvedBy !== null && <> &middot; approved by {w.approvedBy}</>}
                {' '}&middot; Expires: {stamp(w.expiresAtIso)}
              </div>
              <div className="small">{w.reason}</div>
              {w.status === 'PENDING' && (
                <div className="waiver-approve">
                  <label>
                    Duration
                    <select
                      aria-label={`Duration for ${w.waiverId}`}
                      value={durations[w.waiverId] ?? DURATIONS[1]}
                      onChange={(e) => setDurations((cur) => ({ ...cur, [w.waiverId]: Number(e.target.value) }))}
                    >
                      {DURATIONS.map((d) => <option key={d} value={d}>{d} min</option>)}
                    </select>
                  </label>
                  <button className="btn-primary" aria-label={`Approve Waiver ${w.waiverId}`} disabled={busy} onClick={() => void approve(w.waiverId)}>Approve Waiver</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

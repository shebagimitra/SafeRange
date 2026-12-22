import { useState } from 'react';
import { uiNowMs } from '../bridge';
import type { ShiftRecord, ValidationDecision, WaiverRecord } from '../types';
import { friendlyError, isExpiredApproval, stepText } from '../util';
import { isSafetyOfficer, type ActiveActor } from './ActiveRoleBar';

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
  onRequest: (stepId: string, reason: string, actor: ActiveActor) => Promise<string | null>;
  onApprove: (waiverId: string, durationMinutes: number, actor: ActiveActor) => Promise<string | null>;
  /** Actor from the shared Active Role bar; null while the live Jira identity is unavailable. */
  actor: ActiveActor | null;
  /** Plain-English step titles of a custom plant, preferred over the demo labels. */
  stepTitles?: Record<string, string> | undefined;
}

const stamp = (iso: string | null): string => (iso === null ? 'Set on approval' : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`);

/** C4 gate strip plus the C5 waiver workflow. All allow/deny decisions come from the resolvers, never from this file. */
export function Waivers({ shift, waivers, gate, gateError, busy, onRecheck, onRequest, onApprove, actor, stepTitles }: Props) {
  const [stepId, setStepId] = useState('');
  const [reason, setReason] = useState('');
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const nowMs = uiNowMs();
  const activeWaiverIds = waivers.filter((w) => w.status === 'APPROVED' && !isExpiredApproval(w, nowMs)).map((w) => w.waiverId);
  const shownStatus = (w: WaiverRecord): string => (isExpiredApproval(w, nowMs) ? 'EXPIRED' : w.status);
  const panelFriendly = panelError === null ? null : friendlyError(panelError);
  const selectedStep = shift.steps.some((s) => s.stepId === stepId) ? stepId : (shift.steps[0]?.stepId ?? '');

  const submit = async () => {
    setPanelError(null);
    if (selectedStep === '') return setFormError('Pick a step.');
    if (reason.trim().length < MIN_REASON) return setFormError(`Reason must be at least ${MIN_REASON} characters.`);
    if (actor === null) return setFormError('Live Jira identity is not available. Switch to Demo Actor Mode in the Active Role bar or retry.');
    setFormError(null);
    const error = await onRequest(selectedStep, reason.trim(), actor);
    if (error === null) setReason('');
    else setPanelError(error);
  };

  const approve = async (waiverId: string) => {
    setPanelError(null);
    if (actor === null) return setPanelError('Live Jira identity is not available. Switch to Demo Actor Mode in the Active Role bar or retry.');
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
          <span className="gate-title">Shift Transition Gate</span>
          <button className="btn-secondary gate-btn" onClick={onRecheck} disabled={busy}>Re-check Gate</button>
        </div>
        <p className="muted small">Unlocks once every required checklist step is signed off or covered by an active waiver, and the latest SOP is adopted.</p>
        {gateError && <p className="form-error">{gateError}</p>}
        {gate && Array.isArray(gate.blockingReasons) && gate.blockingReasons.length > 0 && (
          <ul className="gate-reasons" aria-label="Blocking reasons">
            {gate.blockingReasons.map((r) => <li key={r}>{r}</li>)}
          </ul>
        )}
        <p className="gate-applied small" data-testid="gate-applied">
          {gate && !gate.allowed && gate.appliedWaiverIds.length === 0 && activeWaiverIds.length > 0
            ? `Active waivers covering waived steps: ${activeWaiverIds.join(', ')} (other blockers remain)`
            : `Applied waivers: ${gate && gate.appliedWaiverIds.length > 0 ? gate.appliedWaiverIds.join(', ') : 'none'}`}
        </p>
      </div>

      {panelFriendly && (
        <div role="alert" className="waiver-error" data-testid="waiver-error">
          <strong>Waiver rejected:</strong> <span data-testid="waiver-error-text">{panelFriendly.text}</span>
          {panelFriendly.code && <code className="err-code" data-testid="waiver-error-code">{panelFriendly.code}</code>}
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
            {shift.steps.map((s) => <option key={s.stepId} value={s.stepId}>{stepText(s.stepId, stepTitles)}{s.completedAtIso === null ? '' : ' (signed off)'}</option>)}
          </select>
        </label>
        <label className="waiver-reason">
          Reason (min {MIN_REASON} characters)
          <input value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>Request Waiver</button>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <p className="muted small waiver-as">{actor ? `Requesting as ${actor.label}` : ''}</p>
        {isSafetyOfficer(actor) && (
          <p className="muted small" data-testid="four-eyes-hint">Four-eyes rule: a Safety Officer cannot approve their own waiver. Switch to Line Operator to simulate an operator request.</p>
        )}
      </form>

      {waivers.length === 0 ? (
        <p className="muted small">No waivers for this shift.</p>
      ) : (
        <ul className="waivers" aria-label="Waivers">
          {waivers.map((w) => (
            <li key={w.waiverId} className="waiver">
              <div className="waiver-top">
                <strong>{w.waiverId}</strong>
                <span className="muted">Step {stepText(w.stepId, stepTitles)}</span>
                <span className={`pill waiver-${shownStatus(w)}`} data-testid={`waiver-status-${w.waiverId}`}>{shownStatus(w)}</span>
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

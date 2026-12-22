import { useEffect, useState } from 'react';
import { invoke, uiNowMs } from '../bridge';
import type { ActorMode, CurrentActor, ShiftRecord, ValidationDecision, WaiverRecord } from '../types';
import { errorMessage, friendlyError, isExpiredApproval, stepText } from '../util';

export interface DemoActor {
  id: string;
  label: string;
  roles: string[];
  /** Small role pill shown next to the label. */
  badge?: string;
}

/** Actor sent with a waiver call. In LIVE_JIRA mode the backend ignores id and roles and resolves the Jira user itself. */
export interface WaiverActor extends DemoActor {
  mode: ActorMode;
}

/** Demo personas, used only in Demo Actor Mode. */
export const DEMO_ACTORS: DemoActor[] = [
  { id: 'op-1', label: 'Line Operator', roles: [] },
  { id: 'op-2', label: 'Operator 2', roles: [] },
  { id: 'safety-officer-1', label: 'Safety Officer', roles: ['SAFETY_OFFICER'], badge: 'Approver' },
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
  onRequest: (stepId: string, reason: string, actor: WaiverActor) => Promise<string | null>;
  onApprove: (waiverId: string, durationMinutes: number, actor: WaiverActor) => Promise<string | null>;
  /** Reports the currently selected actor id (null while the live Jira identity is unavailable), so other panels can attribute their sign-offs. */
  onActorChange?: (actorId: string | null) => void;
}

const stamp = (iso: string | null): string => (iso === null ? 'Set on approval' : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`);

/** C4 gate strip plus the C5 waiver workflow. All allow/deny decisions come from the resolvers, never from this file. */
export function Waivers({ shift, waivers, gate, gateError, busy, onRecheck, onRequest, onApprove, onActorChange }: Props) {
  const [actorId, setActorId] = useState(DEMO_ACTORS[0]!.id);
  const [stepId, setStepId] = useState('');
  const [reason, setReason] = useState('');
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [mode, setMode] = useState<ActorMode>('DEMO_ACTOR');
  const [live, setLive] = useState<CurrentActor | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const nowMs = uiNowMs();
  const activeWaiverIds = waivers.filter((w) => w.status === 'APPROVED' && !isExpiredApproval(w, nowMs)).map((w) => w.waiverId);
  const shownStatus = (w: WaiverRecord): string => (isExpiredApproval(w, nowMs) ? 'EXPIRED' : w.status);
  const panelFriendly = panelError === null ? null : friendlyError(panelError);
  const demoActor = DEMO_ACTORS.find((a) => a.id === actorId) ?? DEMO_ACTORS[0]!;
  // Live roles are shown for information only; the backend recomputes them from Jira.
  const actor: WaiverActor | null =
    mode === 'LIVE_JIRA'
      ? live === null
        ? null
        : { mode, id: live.accountId, label: live.displayName, roles: live.isSafetyOfficer ? ['SAFETY_OFFICER'] : [] }
      : { mode, ...demoActor };

  const actorIdForReport = actor?.id ?? null;
  useEffect(() => {
    onActorChange?.(actorIdForReport);
  }, [actorIdForReport, onActorChange]);
  useEffect(() => {
    if (mode !== 'LIVE_JIRA') return;
    let cancelled = false;
    setLiveLoading(true);
    setLiveError(null);
    void invoke('getCurrentActor')
      .then((result) => {
        if (!cancelled) setLive(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLive(null);
          setLiveError(errorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLiveLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode]);
  const selectedStep = shift.steps.some((s) => s.stepId === stepId) ? stepId : (shift.steps[0]?.stepId ?? '');

  const submit = async () => {
    setPanelError(null);
    if (selectedStep === '') return setFormError('Pick a step.');
    if (reason.trim().length < MIN_REASON) return setFormError(`Reason must be at least ${MIN_REASON} characters.`);
    if (actor === null) return setFormError('Live Jira identity is not available. Switch to Demo Actor Mode or retry.');
    setFormError(null);
    const error = await onRequest(selectedStep, reason.trim(), actor);
    if (error === null) setReason('');
    else setPanelError(error);
  };

  const approve = async (waiverId: string) => {
    setPanelError(null);
    if (actor === null) return setPanelError('Live Jira identity is not available. Switch to Demo Actor Mode or retry.');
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
          {gate && !gate.allowed && gate.appliedWaiverIds.length === 0 && activeWaiverIds.length > 0
            ? `Active waivers covering waived steps: ${activeWaiverIds.join(', ')} (other blockers remain)`
            : `Applied waivers: ${gate && gate.appliedWaiverIds.length > 0 ? gate.appliedWaiverIds.join(', ') : 'none'}`}
        </p>
      </div>

      <div className="persona">
        <div className="segmented segmented-light" role="group" aria-label="Actor mode">
          <button aria-pressed={mode === 'LIVE_JIRA'} onClick={() => setMode('LIVE_JIRA')}>Live Jira Identity</button>
          <button aria-pressed={mode === 'DEMO_ACTOR'} onClick={() => setMode('DEMO_ACTOR')}>Demo Actor Mode</button>
        </div>
        {mode === 'DEMO_ACTOR' ? (
          <>
            <p className="demo-label">Demo Actor Mode &mdash; personas are chosen on this screen and are not verified</p>
            <div className="segmented segmented-light" role="group" aria-label="Demo actor">
              {DEMO_ACTORS.map((a) => (
                <button key={a.id} aria-pressed={a.id === demoActor.id} onClick={() => setActorId(a.id)}>
                  {a.label}
                  {a.badge && <>{' '}<span className="role-pill">{a.badge}</span></>}
                </button>
              ))}
            </div>
          </>
        ) : (
          <div data-testid="live-identity">
            {liveLoading && <p className="muted small">Loading your Jira identity...</p>}
            {liveError && (
              <p role="alert" className="form-error" data-testid="live-identity-error">
                Could not read your Jira identity: {liveError} Demo Actor Mode still works.
              </p>
            )}
            {live && (
              <p className="small">
                <strong>{live.displayName}</strong> ({live.accountId}){' '}
                <span className={`pill ${live.isSafetyOfficer ? 'waiver-APPROVED' : 'waiver-PENDING'}`} data-testid="live-group-badge">
                  {live.isSafetyOfficer ? 'safety-officers member' : 'not in safety-officers'}
                </span>
              </p>
            )}
          </div>
        )}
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
            {shift.steps.map((s) => <option key={s.stepId} value={s.stepId}>{stepText(s.stepId)}{s.completedAtIso === null ? '' : ' (signed off)'}</option>)}
          </select>
        </label>
        <label className="waiver-reason">
          Reason (min {MIN_REASON} characters)
          <input value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" />
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>Request Waiver</button>
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <p className="muted small waiver-as">{actor ? `Requesting as ${actor.label}` : ''}</p>
      </form>

      {waivers.length === 0 ? (
        <p className="muted small">No waivers for this shift.</p>
      ) : (
        <ul className="waivers" aria-label="Waivers">
          {waivers.map((w) => (
            <li key={w.waiverId} className="waiver">
              <div className="waiver-top">
                <strong>{w.waiverId}</strong>
                <span className="muted">Step {stepText(w.stepId)}</span>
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

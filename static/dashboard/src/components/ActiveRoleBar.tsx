import { useCallback, useEffect, useState } from 'react';
import { invoke } from '../bridge';
import type { ActorMode, CurrentActor } from '../types';
import { errorMessage } from '../util';

export interface DemoActor {
  id: string;
  label: string;
  roles: string[];
  /** Small role pill shown next to the label. */
  badge?: string;
}

/** Actor sent with a waiver or drift-hold call. In LIVE_JIRA mode the backend ignores id and roles and resolves the Jira user itself. */
export interface ActiveActor extends DemoActor {
  mode: ActorMode;
}

/** Demo personas, used only in Demo Actor Mode. */
export const DEMO_ACTORS: DemoActor[] = [
  { id: 'op-1', label: 'Line Operator', roles: [] },
  { id: 'op-2', label: 'Operator 2', roles: [] },
  { id: 'safety-officer-1', label: 'Safety Officer', roles: ['SAFETY_OFFICER'], badge: 'Approver' },
];
const SAFETY_OFFICER_DEMO = DEMO_ACTORS.find((a) => a.roles.includes('SAFETY_OFFICER')) ?? DEMO_ACTORS[0]!;

export const isSafetyOfficer = (actor: ActiveActor | null): boolean => actor?.roles?.includes('SAFETY_OFFICER') === true;

export interface ActiveRole {
  mode: ActorMode;
  setMode: (mode: ActorMode) => void;
  demoActorId: string;
  setDemoActorId: (id: string) => void;
  live: CurrentActor | null;
  liveError: string | null;
  liveLoading: boolean;
  /** The actor all role-gated actions use; null while the live Jira identity is unavailable. */
  actor: ActiveActor | null;
  /** Demo mode only: select the Safety Officer persona. */
  switchToSafetyOfficer: () => void;
}

/** One shared actor selection for Readiness Check (Clear Drift Hold) and Workflow Gate & Waivers. Live roles are informational; the backend recomputes them from Jira. */
export function useActiveRole(): ActiveRole {
  const [mode, setMode] = useState<ActorMode>('DEMO_ACTOR');
  const [demoActorId, setDemoActorId] = useState(DEMO_ACTORS[0]!.id);
  const [live, setLive] = useState<CurrentActor | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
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
  const demoActor = DEMO_ACTORS.find((a) => a.id === demoActorId) ?? DEMO_ACTORS[0]!;
  const actor: ActiveActor | null =
    mode === 'LIVE_JIRA'
      ? live === null
        ? null
        : { mode, id: live.accountId, label: live.displayName, roles: live.isSafetyOfficer ? ['SAFETY_OFFICER'] : [] }
      : { mode, ...demoActor };
  const switchToSafetyOfficer = useCallback(() => {
    setMode('DEMO_ACTOR');
    setDemoActorId(SAFETY_OFFICER_DEMO.id);
  }, []);
  return { mode, setMode, demoActorId, setDemoActorId, live, liveError, liveLoading, actor, switchToSafetyOfficer };
}

/** Compact Active Role bar shown under the Control Room header. */
export function ActiveRoleBar({ role }: { role: ActiveRole }) {
  const { mode, live, liveError, liveLoading, actor } = role;
  const demoActor = DEMO_ACTORS.find((a) => a.id === role.demoActorId) ?? DEMO_ACTORS[0]!;
  return (
    <section className="role-bar" aria-label="Active role" data-testid="active-role-bar">
      <strong className="role-bar-title">Active Role</strong>
      <div className="segmented segmented-light" role="group" aria-label="Actor mode">
        <button aria-pressed={mode === 'LIVE_JIRA'} onClick={() => role.setMode('LIVE_JIRA')}>Live Jira Identity</button>
        <button aria-pressed={mode === 'DEMO_ACTOR'} onClick={() => role.setMode('DEMO_ACTOR')}>Demo Actor Mode</button>
      </div>
      {mode === 'DEMO_ACTOR' ? (
        <>
          <div className="segmented segmented-light" role="group" aria-label="Demo actor">
            {DEMO_ACTORS.map((a) => (
              <button key={a.id} aria-pressed={a.id === demoActor.id} onClick={() => role.setDemoActorId(a.id)}>
                {a.label}
                {a.badge && <>{' '}<span className="role-pill">{a.badge}</span></>}
              </button>
            ))}
          </div>
          <span className="demo-label">Demo Actor Mode &mdash; personas are chosen on this screen and are not verified</span>
        </>
      ) : (
        <div data-testid="live-identity">
          {liveLoading && <span className="muted small">Loading your Jira identity...</span>}
          {liveError && (
            <span role="alert" className="form-error" data-testid="live-identity-error">
              Could not read your Jira identity: {liveError} Demo Actor Mode still works.
            </span>
          )}
          {live && (
            <span className="small">
              <strong>{live.displayName}</strong> ({live.accountId}){' '}
              <span className={`pill ${live.isSafetyOfficer ? 'waiver-APPROVED' : 'waiver-PENDING'}`} data-testid="live-group-badge">
                {live.isSafetyOfficer ? 'safety-officers member' : 'not in safety-officers'}
              </span>
            </span>
          )}
        </div>
      )}
      <span className="role-bar-now small" data-testid="active-role-label">{actor ? `Acting as ${actor.label}` : 'No identity'}</span>
    </section>
  );
}

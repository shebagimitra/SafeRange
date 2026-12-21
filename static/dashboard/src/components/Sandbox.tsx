import type { DashboardState, SimulatedEvent } from '../types';
import { nextVersion } from '../util';

export interface SandboxCard {
  title: string;
  subtitle: string;
  event: SimulatedEvent;
}

/** Judge Sandbox events built from the active shift; payload values are demo defaults. */
export function sandboxCards(state: DashboardState): SandboxCard[] {
  const { activeShift, sop } = state.preset;
  const base = { shiftId: activeShift.shiftId, assetId: activeShift.assetId };
  const open = activeShift.steps.find((s) => s.completedAtIso === null) ?? activeShift.steps[0];
  const stepId = open?.stepId ?? 'step-1';
  return [
    {
      title: 'Late Sign-Off +45m',
      subtitle: 'An operator signs a check 45 minutes after its deadline.',
      event: { ...base, type: 'LATE_SIGN_OFF', payload: { stepId, lateMinutes: 45 } },
    },
    {
      title: 'Sensor Spike 96.5',
      subtitle: 'A sensor jumps to 96.5, close to its safe limit.',
      event: { ...base, type: 'SENSOR_SPIKE', payload: { stepId, sensorValue: 96.5 } },
    },
    {
      title: 'SOP Revision Bump',
      subtitle: 'A new SOP version is approved while the shift runs the old one.',
      event: {
        ...base,
        type: 'SOP_VERSION_BUMP',
        payload: { sopId: sop.sopId, newVersion: nextVersion(sop.latestApprovedVersion), changedStepIds: [stepId] },
      },
    },
    {
      title: 'Missed Safety Check',
      subtitle: 'A required check passes its deadline with no sign-off.',
      event: { ...base, type: 'MISSED_CHECK', payload: { stepId } },
    },
  ];
}

export interface ActivityEntry {
  at: string;
  text: string;
}

interface Props {
  cards: SandboxCard[];
  log: ActivityEntry[];
  busy: boolean;
  onInject: (card: SandboxCard) => void;
}

export function Sandbox({ cards, log, busy, onInject }: Props) {
  return (
    <section className="panel" aria-labelledby="sb-h">
      <div className="panel-head"><h2 id="sb-h">Judge Sandbox</h2></div>
      <p className="muted small">Inject a simulated fault. The readiness check re-runs automatically so you can watch the layers react.</p>
      <div className="fault-grid">
        {cards.map((card) => (
          <button key={card.event.type} className="fault-card" disabled={busy} onClick={() => onInject(card)}>
            <span className="fault-title">{card.title}</span>
            <span className="fault-sub">{card.subtitle}</span>
          </button>
        ))}
      </div>
      <h3>Activity log</h3>
      {log.length === 0 ? (
        <p className="muted small">No events yet.</p>
      ) : (
        <ul className="activity" aria-label="Activity log">
          {[...log].reverse().map((entry, i) => (
            <li key={`${entry.at}-${i}`}><time>{entry.at}</time> {entry.text}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

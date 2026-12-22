import type { DashboardState, SimulatedEvent } from '../types';
import { formatVersion, nextVersion } from '../util';

export interface SandboxCard {
  title: string;
  subtitle: string;
  event: SimulatedEvent;
}

/** Spike reading: 125% of the safe limit (min 96.5). Mirrors the handler so the card label matches what is injected. */
export function sensorSpikeValue(limit: number | null): number {
  return Math.max(96.5, Math.round((limit ?? 28) * 1.25 * 10) / 10);
}

/** Judge Sandbox events built from the active shift; payload values are demo defaults. */
export function sandboxCards(state: DashboardState): SandboxCard[] {
  const { activeShift, sop } = state.preset;
  const base = { shiftId: activeShift.shiftId, assetId: activeShift.assetId };
  const open = (activeShift.steps ?? []).find((s) => s.completedAtIso === null) ?? activeShift.steps?.[0];
  const stepId = open?.stepId ?? 'step-1';
  const limit = [...(state.preset.heartbeats ?? [])].reverse().find((hb) => hb.assetId === activeShift.assetId && typeof hb.sensorUpperLimit === 'number')?.sensorUpperLimit ?? null;
  const spikeValue = sensorSpikeValue(limit);
  return [
    {
      title: 'Late Sign-Off +45m',
      subtitle: 'An operator signs a check 45 minutes after its deadline.',
      event: { ...base, type: 'LATE_SIGN_OFF', payload: { stepId, lateMinutes: 45 } },
    },
    {
      title: `Sensor Spike (${spikeValue})`,
      subtitle: `A sensor jumps to ${spikeValue}, above its safe limit.`,
      event: { ...base, type: 'SENSOR_SPIKE', payload: { stepId, sensorValue: spikeValue } },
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

/** Plain-English "what changed" for a Judge Sandbox click: what happened and which layer reacts. `before` is the state the event was applied to. */
export function describeEvent(card: SandboxCard, before: DashboardState): string {
  const { event } = card;
  const limit = [...before.preset.heartbeats].reverse().find((hb) => hb.sensorUpperLimit !== null)?.sensorUpperLimit ?? null;
  switch (event.type) {
    case 'LATE_SIGN_OFF':
      return `${card.title} injected on ${event.payload.stepId} \u2014 signed ${event.payload.lateMinutes} min after its deadline. Check the Today (Live) bar in Sign-Off Lateness Trend; the Workflow Gate order check also re-runs.`;
    case 'SENSOR_SPIKE':
      return `${card.title} injected on ${event.payload.stepId} \u2014 reading jumped to ${event.payload.sensorValue}${limit === null ? '' : ` (safe limit: ${limit})`}. Check the Today (Live) bar in Peak Sensor vs. Safe Limit and the Drift Trend shield.`;
    case 'SOP_VERSION_BUMP':
      return `${card.title} \u2014 latest approved SOP bumped to ${formatVersion(event.payload.newVersion)} ahead of this shift (still on ${formatVersion(before.preset.activeShift.sopVersionUsed)}). SOP Revision Match shield is now FAIL (HOLD).`;
    case 'MISSED_CHECK':
      return `${card.title} \u2014 ${event.payload.stepId} sign-off removed. Workflow Gate is now BLOCKED until it is signed or waived.`;
  }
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
  onBaseline: () => void;
}

export function Sandbox({ cards, log, busy, onInject, onBaseline }: Props) {
  return (
    <section className="panel" aria-labelledby="sb-h">
      <div className="panel-head"><h2 id="sb-h">Judge Sandbox</h2></div>
      <div className="baseline-row">
        <button className="btn-primary" disabled={busy} onClick={onBaseline}>Load All-Green Baseline</button>
        <p className="muted small">Start with all 4 safety layers green, then inject faults below to watch each layer react.</p>
      </div>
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

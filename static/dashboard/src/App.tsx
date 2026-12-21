import { useCallback, useEffect, useState } from 'react';
import { invoke, MOCK_MODE } from './bridge';
import type { DashboardState, PresetId, ReadinessReport, SimulatedEvent } from './types';

const PRESETS: PresetId[] = ['chemical', 'nuclear', 'explosives'];

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isHttpUrl = (url: string): boolean => /^https?:\/\//.test(url);

/** Judge Sandbox events built from the active shift; payload values are demo defaults. */
function sandboxEvents(state: DashboardState): { label: string; event: SimulatedEvent }[] {
  const { activeShift, sop } = state.preset;
  const base = { shiftId: activeShift.shiftId, assetId: activeShift.assetId };
  const stepId = activeShift.steps[0]?.stepId ?? 'step-1';
  return [
    { label: 'Late sign-off (+45 min)', event: { ...base, type: 'LATE_SIGN_OFF', payload: { stepId, lateMinutes: 45 } } },
    { label: 'Sensor spike (96.5)', event: { ...base, type: 'SENSOR_SPIKE', payload: { stepId, sensorValue: 96.5 } } },
    {
      label: 'SOP version bump',
      event: { ...base, type: 'SOP_VERSION_BUMP', payload: { sopId: sop.sopId, newVersion: '2.2', changedStepIds: [stepId] } },
    },
    { label: 'Missed check', event: { ...base, type: 'MISSED_CHECK', payload: { stepId } } },
  ];
}

export function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [report, setReport] = useState<ReadinessReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [eventLog, setEventLog] = useState<string[]>([]);

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const applyState = (next: DashboardState) => {
    setState(next);
    setReport(next.lastReadiness);
  };

  useEffect(() => {
    void run(async () => applyState(await invoke('getDashboardState')));
  }, [run]);

  const shift = state?.preset.activeShift;

  return (
    <main className="app">
      <header>
        <h1>SafeRange Control Dashboard</h1>
        <p className="tagline">Catch the drift before the layers align.</p>
        {MOCK_MODE && <p className="chip">Mock mode: fixture data</p>}
      </header>

      {error && (
        <div role="alert" className="banner">
          <strong>Request failed:</strong> {error}
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {!state && !error && <p>Loading dashboardï¿½</p>}

      <section aria-labelledby="preset-h">
        <h2 id="preset-h">Demo Preset Switcher</h2>
        <div className="row">
          {PRESETS.map((id) => (
            <button
              key={id}
              disabled={busy}
              aria-pressed={state?.preset.presetId === id}
              onClick={() => void run(async () => applyState(await invoke('loadDemoPreset', { presetId: id })))}
            >
              {id}
            </button>
          ))}
        </div>
      </section>
      {error && error.includes('PRESET_NOT_FOUND') && (
        <p role="note">Select an industry preset above to initialize Forge Storage.</p>
      )}

      {state && shift && (
        <>
          <section aria-labelledby="shift-h">
            <h2 id="shift-h">Active Shift</h2>
            <p>
              <strong>{shift.batchName}</strong> ï¿½ {shift.shiftId} ï¿½ stage {shift.stage} ï¿½ SOP {shift.sopId} v{shift.sopVersionUsed}
              {' '}(latest approved v{state.preset.sop.latestApprovedVersion})
            </p>
            <ul aria-label="Shift checklist">
              {shift.steps.map((step) => (
                <li key={step.stepId}>
                  {step.completedAtIso ? '\u2714' : '\u25CB'} {step.stepId}: {step.completedAtIso ? `signed off ${step.completedAtIso}` : `due ${step.scheduledAtIso}`}
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="assets-h">
            <h2 id="assets-h">Equipment Status</h2>
            <ul aria-label="Equipment">
              {state.preset.assets.map((asset) => (
                <li key={asset.assetId}>
                  {asset.name} <span className={`pill state-${asset.operationalState}`}>{asset.operationalState}</span>
                  {' '}ï¿½ open issues: {asset.openMaintenanceIssueKeys.length}
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="hb-h">
            <h2 id="hb-h">Recent Heartbeats</h2>
            <table>
              <thead>
                <tr><th>Date</th><th>Shift</th><th>Late (min)</th><th>Missing steps</th><th>Max sensor</th><th>Audit</th></tr>
              </thead>
              <tbody>
                {state.preset.heartbeats.slice(-6).map((hb) => (
                  <tr key={`${hb.dateIso}-${hb.shiftId}`}>
                    <td>{hb.dateIso}</td><td>{hb.shiftId}</td><td>{hb.lateMinutes}</td>
                    <td>{hb.missingStepIds.length}</td><td>{hb.maxSensorReading} / {hb.sensorUpperLimit}</td><td>{hb.auditStatus}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const res = await invoke('triggerHeartbeatAudit', { assetId: shift.assetId });
                  setNotice(res.message);
                })
              }
            >
              Run Heartbeat Audit
            </button>
          </section>

          <section aria-labelledby="rc-h">
            <h2 id="rc-h">Readiness Check</h2>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => setReport(await invoke('runReadinessCheck', { shiftId: shift.shiftId, assetId: shift.assetId })))
              }
            >
              Run Readiness Check
            </button>
            {report ? (
              <article className="card" aria-label="Readiness result">
                <p>
                  <span data-testid="readiness-badge" className={`badge status-${report.status}`}>{report.status}</span>
                  {' '}evaluated {report.evaluatedAtIso}
                </p>
                <ul aria-label="Evidence">
                  {report.checks.map((check) => (
                    <li key={check.code}>
                      <span className={`pill check-${check.status}`}>{check.status}</span> <strong>{check.code}</strong>: {check.summary}
                    </li>
                  ))}
                </ul>
                <h3>TWG links</h3>
                <ul aria-label="TWG links">
                  {report.twgLinks.map((link) => (
                    <li key={`${link.targetType}-${link.targetId}`}>
                      {link.targetType}:{' '}
                      {isHttpUrl(link.url) ? <a href={link.url} target="_blank" rel="noreferrer">{link.title}</a> : <span>{link.title} ({link.url})</span>}
                    </li>
                  ))}
                </ul>
                <p className="advisory">Advisory only. The shift supervisor makes the final decision.</p>
              </article>
            ) : (
              <p>No readiness result yet for this state.</p>
            )}
          </section>

          <section aria-labelledby="sb-h">
            <h2 id="sb-h">Judge Sandbox</h2>
            <div className="row">
              {sandboxEvents(state).map(({ label, event }) => (
                <button
                  key={event.type}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      applyState(await invoke('injectSimulatedEvent', { event }));
                      setEventLog((log) => [...log, `${event.type} on ${event.shiftId}`]);
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            <ul aria-label="Injected events">
              {eventLog.map((entry, i) => <li key={`${entry}-${i}`}>{entry}</li>)}
            </ul>
          </section>

          <section aria-labelledby="rovo-h">
            <h2 id="rovo-h">Ask SafeRange</h2>
            <p>Open the Rovo agent and ask: ï¿½Brief me on {shift.batchName} before handover.ï¿½</p>
          </section>
        </>
      )}
    </main>
  );
}

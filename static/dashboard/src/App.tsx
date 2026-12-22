import { useCallback, useEffect, useState } from 'react';
import { invoke, MOCK_MODE, openLink } from './bridge';
import { ActiveRoleBar, useActiveRole, type ActiveActor } from './components/ActiveRoleBar';
import { Checklist } from './components/Checklist';
import { TelemetryPanel, hbKey } from './components/Charts';
import { Equipment } from './components/Equipment';
import { EvidenceInspector, TwgLinkList } from './components/Evidence';
import { Header } from './components/Header';
import { Launchpad } from './components/Launchpad';
import { RovoPanel } from './components/RovoPanel';
import { StagedDraftBanner } from './components/StagedDraftBanner';
import { Sandbox, describeEvent, sandboxCards, type ActivityEntry, type SandboxCard } from './components/Sandbox';
import { SwissCheese } from './components/SwissCheese';
import { CustomSetupModal } from './components/CustomSetupModal';
import { Waivers } from './components/Waivers';
import type { CustomScenarioInput, DashboardState, PresetId, ReadinessReport, ValidationDecision } from './types';
import { errorMessage, formatVersion, validStagedDraft, friendlyError, isPresetNotFound, sameVersion, timeStamp } from './util';

type TwgLink = ReadinessReport['twgLinks'][number];

interface Toast {
  kind: 'ok' | 'audit' | 'info';
  title: string;
  text: string;
  linkUrl?: string;
}

export function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [report, setReport] = useState<ReadinessReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsOnboarding, setNeedsOnboarding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [log, setLog] = useState<ActivityEntry[]>([]);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [inspected, setInspected] = useState<TwgLink | null>(null);
  const [gate, setGate] = useState<ValidationDecision | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [gateNonce, setGateNonce] = useState(0);
  const role = useActiveRole();
  const [showCustom, setShowCustom] = useState(false);
  const [modalInitial, setModalInitial] = useState<CustomScenarioInput | null>(null);

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const addLog = (text: string) => setLog((entries) => [...entries, { at: timeStamp(), text }]);

  /** Runs the deterministic readiness check for a shift and shows the result. */
  const refreshReadiness = async (shiftId: string, assetId: string): Promise<ReadinessReport> => {
    const next = await invoke('runReadinessCheck', { shiftId, assetId });
    setReport(next);
    return next;
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const initial = await invoke('getDashboardState');
        if (cancelled) return;
        setState(initial);
        setReport(initial.lastReadiness);
        if (initial.lastReadiness === null) {
          const { shiftId, assetId } = initial.preset.activeShift;
          setReport(await invoke('runReadinessCheck', { shiftId, assetId }));
        }
      } catch (err) {
        if (cancelled) return;
        // A fresh Forge site has no preset yet: that is onboarding, not a failure.
        if (isPresetNotFound(err)) setNeedsOnboarding(true);
        else setError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const shift = state?.preset.activeShift;

  // Re-check the C4 gate whenever the shift, its sign-offs or its waivers change (and on demand).
  const gateKey = shift
    ? `${shift.shiftId}|${shift.steps.map((s) => s.completedAtIso ?? '-').join(',')}|${(state?.waivers ?? []).map((w) => `${w.waiverId}:${w.status}`).join(',')}|${gateNonce}`
    : null;
  useEffect(() => {
    if (gateKey === null) return;
    const shiftId = gateKey.split('|')[0] ?? '';
    let cancelled = false;
    void (async () => {
      try {
        const decision = await invoke('checkWorkflowGate', { shiftId });
        if (cancelled) return;
        setGate(decision);
        setGateError(null);
      } catch (err) {
        if (!cancelled) setGateError(errorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gateKey]);

  /** Waiver calls report their own errors to the waiver panel so the form keeps its state. Returns the error text, or null. */
  const waiverAction = async (action: () => Promise<void>): Promise<string | null> => {
    setBusy(true);
    try {
      await action();
      return null;
    } catch (err) {
      return errorMessage(err);
    } finally {
      setBusy(false);
    }
  };

  const requestWaiver = (stepId: string, reason: string, actor: ActiveActor) =>
    waiverAction(async () => {
      if (!shift) return;
      const created = await invoke('requestWaiver', { shiftId: shift.shiftId, stepId, reason, requestedBy: actor.id, actorMode: actor.mode });
      setState((cur) => (cur ? { ...cur, waivers: [...cur.waivers, created] } : cur));
      addLog(`Waiver ${created.waiverId} requested for step ${stepId} by ${actor.id}`);
      setToast({ kind: 'info', title: 'Waiver requested', text: `${created.waiverId} is PENDING until a second person approves it.` });
    });

  const approveWaiver = (waiverId: string, durationMinutes: number, actor: ActiveActor) =>
    waiverAction(async () => {
      if (!shift) return;
      const updated = await invoke('approveWaiver', { shiftId: shift.shiftId, waiverId, approverId: actor.id, approverRoles: actor.mode === 'LIVE_JIRA' ? [] : (actor.roles ?? []), durationMinutes, actorMode: actor.mode });
      setState((cur) => (cur ? { ...cur, waivers: cur.waivers.map((w) => (w.waiverId === updated.waiverId ? updated : w)) } : cur));
      addLog(`Waiver ${waiverId} approved by ${actor.id} for ${durationMinutes} min`);
      setToast({ kind: 'ok', title: 'Waiver approved', text: `${waiverId} approved by ${actor.id} for ${durationMinutes} min.` });
    });

  const loadPreset = (presetId: PresetId) =>
    run(async () => {
      const next = await invoke('loadDemoPreset', { presetId });
      setState(next);
      setReport(null);
      setHighlight(null);
      setInspected(null);
      setNeedsOnboarding(false);
      const { shiftId, assetId, batchName } = next.preset.activeShift;
      addLog(`Loaded ${presetId} preset: ${batchName} (${shiftId})`);
      setToast({ kind: 'ok', title: 'Scenario loaded', text: `${batchName} is ready. Readiness check running.` });
      const result = await refreshReadiness(shiftId, assetId);
      setToast({ kind: 'ok', title: 'Scenario loaded', text: `${batchName}: readiness check returned ${result.status.replace('_', ' ')}.` });
    });

  /** Custom tab: re-activates the saved plant (re-anchored to now), or opens the setup modal when none is saved. */
  const openCustom = () => {
    if (state?.hasCustomScenario !== true) return openModal(null);
    void run(async () => {
      const next = await invoke('loadCustomScenario');
      await showCustomState(next, 'Custom plant loaded');
    });
  };
  const showCustomState = async (next: DashboardState, title: string) => {
    setState(next);
    setReport(null);
    setHighlight(null);
    setInspected(null);
    setNeedsOnboarding(false);
    setGateNonce((n) => n + 1);
    const { shiftId, assetId, batchName } = next.preset.activeShift;
    addLog(`${title}: ${next.customFacilityName ?? ''} ${batchName} (${shiftId})`.replace('  ', ' '));
    const result = await refreshReadiness(shiftId, assetId);
    setToast({ kind: 'ok', title, text: `${batchName}: readiness check returned ${result.status.replace('_', ' ')}. The supervisor decides.` });
  };
  /** Saves the user's plant. Resolves to an error text, or null on success. */
  const saveCustom = async (input: CustomScenarioInput): Promise<string | null> => {
    setBusy(true);
    try {
      const next = await invoke('saveCustomScenario', input);
      setShowCustom(false);
      await showCustomState(next, 'Custom plant saved');
      return null;
    } catch (err) {
      return friendlyError(errorMessage(err)).text;
    } finally {
      setBusy(false);
    }
  };
  const openModal = (initial: CustomScenarioInput | null) => {
    setModalInitial(initial);
    setShowCustom(true);
  };
  /** Looks for a draft Rovo staged and shows the review card right away. Resolves to true when one exists. */
  const refreshDraft = async (): Promise<boolean> => {
    try {
      const found = validStagedDraft(await invoke('getStagedDraft'));
      setState((cur) => {
        if (!cur) return cur;
        const { stagedDraft: _previous, ...rest } = cur;
        return found === null ? rest : { ...rest, stagedDraft: found };
      });
      return found !== null;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    }
  };
  const checkDraftNote = async (): Promise<string> => ((await refreshDraft()) ? 'Rovo draft found: review it in the card at the top of the page.' : 'No Rovo draft found yet. Finish the chat with Rovo, then check again.');
  const approveDraft = () =>
    run(async () => {
      const staged = validStagedDraft(state?.stagedDraft);
      if (staged === null) return;
      const error = await saveCustom(staged.draft);
      if (error !== null) setError(error);
    });
  const dismissDraft = () =>
    run(async () => {
      await invoke('dismissStagedDraft');
      setState((cur) => {
        if (!cur) return cur;
        const { stagedDraft: _previous, ...rest } = cur;
        return rest;
      });
      addLog('Rovo draft dismissed');
      setToast({ kind: 'info', title: 'Draft dismissed', text: 'The staged Rovo draft was discarded. Nothing active changed.' });
    });
  const runReadiness = () =>
    run(async () => {
      if (!shift) return;
      const result = await refreshReadiness(shift.shiftId, shift.assetId);
      setToast({ kind: 'info', title: 'Readiness check complete', text: `Result: ${result.status.replace('_', ' ')}. The supervisor decides.` });
    });

  const runAudit = () =>
    run(async () => {
      if (!shift) return;
      const res = await invoke('triggerHeartbeatAudit', { assetId: shift.assetId });
      const next = await invoke('getDashboardState');
      setState(next);
      setReport((prev) => next.lastReadiness ?? prev);
      const latest = next.preset.heartbeats[next.preset.heartbeats.length - 1];
      setHighlight(latest ? hbKey(latest) : null);
      addLog(`Heartbeat audit: ${res.message}`);
      setToast({ kind: 'audit', title: 'Heartbeat audit complete', text: res.message, ...(res.publishedUrl?.startsWith('https://') ? { linkUrl: res.publishedUrl } : {}) });
    });

  const inject = (card: SandboxCard) =>
    run(async () => {
      const before = state;
      const next = await invoke('injectSimulatedEvent', { event: card.event });
      setState(next);
      setReport(next.lastReadiness);
      const what = before ? describeEvent(card, before) : `${card.title} injected.`;
      addLog(what);
      setToast({ kind: 'ok', title: `${card.title} injected`, text: `${what} Re-running the readiness check.` });
      const result = await refreshReadiness(next.preset.activeShift.shiftId, next.preset.activeShift.assetId);
      setToast({ kind: 'ok', title: `${card.title} injected`, text: `${what} Readiness check now shows ${result.status.replace('_', ' ')}.` });
    });

  /** Judge Sandbox starting point: every layer green so each injected fault visibly changes one layer. */
  const loadBaseline = () =>
    run(async () => {
      const next = await invoke('loadCleanBaseline', state?.isCustomActive === true ? undefined : { presetId: state?.preset.presetId ?? 'chemical' });
      setState(next);
      setReport(null);
      setHighlight(null);
      setInspected(null);
      setGateNonce((n) => n + 1);
      const { shiftId, assetId, batchName } = next.preset.activeShift;
      addLog(`All-Green Baseline loaded for ${batchName} (${shiftId}): current SOP, clean 6-day history, every step signed on time.`);
      const result = await refreshReadiness(shiftId, assetId);
      setToast({ kind: 'ok', title: 'All-Green Baseline loaded', text: `Readiness check shows ${result.status.replace('_', ' ')}. Inject a fault below to watch one layer react. The supervisor decides.` });
    });
  const signOff = (stepId: string, operatorId: string, sensorValue: number | null) =>
    run(async () => {
      if (!shift) return;
      const updated = await invoke('logStepCheck', { shiftId: shift.shiftId, stepId, operatorId, sensorValue });
      setState((cur) => (cur ? { ...cur, preset: { ...cur.preset, activeShift: updated } } : cur));
      addLog(`Step ${stepId} signed off by ${operatorId}`);
      setToast({ kind: 'ok', title: `Step ${stepId} signed off`, text: `Recorded for ${operatorId}.` });
      await refreshReadiness(updated.shiftId, updated.assetId);
      setGateNonce((n) => n + 1);
    });

  /** Supervisor Drift Sign-Off: records an auditable review for the active shift. Resolves to an error text, or null on success. */
  const clearDriftHold = async (reason: string): Promise<string | null> => {
    if (!shift) return null;
    setBusy(true);
    try {
      const actor = role.actor;
      if (actor === null) return 'No reviewer selected. Pick an identity in the Active Role bar.';
      const next = await invoke('acknowledgeDriftHold', { shiftId: shift.shiftId, reviewerId: actor.id, reviewerRoles: actor.mode === 'LIVE_JIRA' ? [] : (actor.roles ?? []), reason, actorMode: actor.mode });
      setReport(next);
      addLog(`Drift hold reviewed and cleared by ${actor.id}: ${reason}`);
      setToast({ kind: 'ok', title: 'Drift review recorded', text: `Readiness check shows ${next.status.replace('_', ' ')}. The supervisor decides.` });
      return null;
    } catch (err) {
      const friendly = friendlyError(errorMessage(err));
      return friendly.code === 'ROLE_REQUIRED' ? 'Safety Officer required: Switch to Safety Officer (or a Jira safety-officers member) to clear a drift hold.' : friendly.text;
    } finally {
      setBusy(false);
    }
  };
  /** Safety Officer equipment verification: restores the active asset to OPERATIONAL, then re-runs the readiness check. Resolves to an error text, or null on success. */
  const clearEquipment = async (reason: string): Promise<string | null> => {
    if (!shift) return null;
    setBusy(true);
    try {
      const actor = role.actor;
      if (actor === null) return 'No reviewer selected. Pick an identity in the Active Role bar.';
      const next = await invoke('clearEquipmentHold', { shiftId: shift.shiftId, assetId: shift.assetId, reviewerId: actor.id, reviewerRoles: actor.mode === 'LIVE_JIRA' ? [] : (actor.roles ?? []), reason, actorMode: actor.mode });
      setReport(next);
      addLog(`Equipment verified ready by ${actor.id}: ${reason}`);
      setToast({ kind: 'ok', title: 'Equipment verified ready', text: `Readiness check shows ${next.status.replace('_', ' ')}. The supervisor decides.` });
      return null;
    } catch (err) {
      const friendly = friendlyError(errorMessage(err));
      return friendly.code === 'ROLE_REQUIRED' ? 'Safety Officer required: Switch to Safety Officer (or a Jira safety-officers member) to verify equipment ready.' : friendly.text;
    } finally {
      setBusy(false);
    }
  };
  const publishSop = () =>
    run(async () => {
      if (!shift) return;
      const published = await invoke('syncSopToConfluence');
      addLog(`SOP published to Confluence: ${published.title}`);
      await refreshReadiness(shift.shiftId, shift.assetId);
      setToast({ kind: 'ok', title: 'SOP published to Confluence', text: `${published.title}. The Linked Evidence SOP link now opens the Confluence page.` });
    });
  /** Explicit supervisor SOP adoption. C2 and C4 still decide; this only records the version now in use, then re-runs both. */
  const adoptSop = () =>
    run(async () => {
      if (!shift) return;
      const next = await invoke('acknowledgeLatestSop', { shiftId: shift.shiftId });
      setState(next);
      const adopted = next.preset.activeShift;
      addLog(`Adopted latest SOP ${formatVersion(adopted.sopVersionUsed)} for ${adopted.shiftId}`);
      const result = await refreshReadiness(adopted.shiftId, adopted.assetId);
      setGateNonce((n) => n + 1);
      setToast({ kind: 'ok', title: 'Latest SOP adopted', text: `Now on ${formatVersion(adopted.sopVersionUsed)}. Readiness check shows ${result.status.replace('_', ' ')}. The supervisor decides.` });
    });
  const sensorLimit =
    [...(state?.preset?.heartbeats ?? [])]
      .filter((h) => h.assetId === shift?.assetId && h.sensorUpperLimit !== null)
      .sort((a, b) => (a.dateIso < b.dateIso ? -1 : a.dateIso > b.dateIso ? 1 : 0))
      .pop()?.sensorUpperLimit ?? null;
  const stagedDraft = validStagedDraft(state?.stagedDraft);
  const closeInspector = useCallback(() => setInspected(null), []);
  const links = report?.twgLinks ?? state?.preset.twgLinks ?? [];

  return (
    <div className="app">
      <Header state={state} busy={busy} mock={MOCK_MODE} onPreset={(id) => void loadPreset(id)} onCustom={openCustom} onAddData={() => openModal(state?.hasCustomScenario === true ? (state.customInput ?? null) : null)} onReadiness={() => void runReadiness()} onAudit={() => void runAudit()} />
      {state && <ActiveRoleBar role={role} />}
      <main className="content">
        {stagedDraft && (
          <StagedDraftBanner staged={stagedDraft} busy={busy} onApprove={() => void approveDraft()} onEdit={() => openModal(stagedDraft.draft)} onDismiss={() => void dismissDraft()} />
        )}
        {error && (
          <div role="alert" className="banner">
            <strong>Request failed:</strong> {friendlyError(error).text}
            {friendlyError(error).code && <code className="err-code" data-testid="error-code">{friendlyError(error).code}</code>}
            <button className="btn-link" onClick={() => setError(null)}>Dismiss</button>
          </div>
        )}
        {toast && (
          <div role="status" className={`toast toast-${toast.kind}`}>
            <div>
              <strong>{toast.title}</strong>
              <div>{toast.text}</div>
              {toast.linkUrl && (
                <a
                    href={toast.linkUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault();
                      void openLink(toast.linkUrl ?? '');
                    }}
                  >
                    Open Published Confluence Report
                  </a>
              )}
            </div>
            <button className="btn-link" aria-label="Dismiss notification" onClick={() => setToast(null)}>Dismiss</button>
          </div>
        )}
        {loading && <p className="muted">Loading dashboard...</p>}
        {!loading && needsOnboarding && !state && <Launchpad busy={busy} onPick={(id) => void loadPreset(id)} />}
        {state && shift && (
          <>
            {!sameVersion(shift.sopVersionUsed, state.preset.sop.latestApprovedVersion) && (
              <div className="adopt-sop" data-testid="adopt-sop">
                <span>
                  This shift runs SOP {formatVersion(shift.sopVersionUsed)}; the latest approved version is {formatVersion(state.preset.sop.latestApprovedVersion)}.
                </span>
                <button className="btn-primary" disabled={busy} onClick={() => void adoptSop()}>
                  Adopt Latest SOP ({formatVersion(state.preset.sop.latestApprovedVersion)})
                </button>
              </div>
            )}
            <div className="grid-main">
              <SwissCheese report={report} busy={busy} actor={role.actor} onSwitchToSafetyOfficer={role.switchToSafetyOfficer} onClearDrift={clearDriftHold} onClearEquipment={clearEquipment} />
              <TwgLinkList links={links} onInspect={setInspected} busy={busy} onPublishSop={() => void publishSop()} />
            </div>
            <TelemetryPanel state={state} highlightKey={highlight} />
            <div className="grid-two">
              <Checklist shift={shift} changedStepIds={state.preset.sop.changedStepIds} busy={busy} sensorLimit={sensorLimit} stepTitles={state.customStepTitles} onSignOff={signOff} />
              <Equipment assets={state.preset.assets} activeAssetId={shift.assetId} />
            </div>
            <Waivers shift={shift} waivers={state.waivers} gate={gate} gateError={gateError} busy={busy} onRecheck={() => setGateNonce((n) => n + 1)} onRequest={requestWaiver} onApprove={approveWaiver} actor={role.actor} stepTitles={state.customStepTitles} />
            <div className="grid-two">
              <Sandbox cards={sandboxCards(state)} log={log} busy={busy} onInject={(c) => void inject(c)} onBaseline={() => void loadBaseline()} />
              <RovoPanel
                batchName={shift.batchName}
                shiftId={shift.shiftId}
                onCheckDraft={checkDraftNote}
                onCopied={(ok) =>
                  setToast(ok ? { kind: 'ok', title: 'Prompt copied', text: 'Paste it into the SafeRange Shift Reporter.' } : { kind: 'info', title: 'Copy blocked', text: 'The prompt is selected. Press Ctrl+C to copy it.' })
                }
              />
            </div>
          </>
        )}
      </main>
      {showCustom && <CustomSetupModal busy={busy} initial={modalInitial} onClose={() => setShowCustom(false)} onSubmit={saveCustom} onCheckDraft={refreshDraft} />}
      {inspected && state && <EvidenceInspector link={inspected} preset={state.preset} onClose={closeInspector} />}
    </div>
  );
}

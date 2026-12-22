import { useEffect, useState } from 'react';
import { openRovoAgent } from '../bridge';
import { EXAMPLE_PLANT, MAX_STEPS, MIN_STEPS, ROVO_SETUP_PROMPT, suggestAssetId, validateCustomInput } from '../customScenario';
import type { CustomScenarioInput } from '../types';

interface Props {
  busy: boolean;
  onClose: () => void;
  /** Saves and activates the plant. Resolves to an error text, or null on success (the modal then closes). */
  onSubmit: (input: CustomScenarioInput) => Promise<string | null>;
  /** Pre-populates the Guided form (staged Rovo draft or the saved custom plant). */
  initial?: CustomScenarioInput | null;
  /** Looks for a draft Rovo staged. Resolves true when one was found (the review card is then shown and this modal closes). */
  onCheckDraft?: () => Promise<boolean>;
}

interface StepDraft {
  title: string;
  offset: string;
}
interface Draft {
  facilityName: string;
  batchName: string;
  assetName: string;
  assetId: string;
  sensorName: string;
  sensorUpperLimit: string;
  sopId: string;
  sopTitle: string;
  sopVersionUsed: string;
  sopLatestVersion: string;
  baselineMode: 'CLEAN' | 'DRIFT_WARNING';
  steps: StepDraft[];
}
const EMPTY: Draft = {
  facilityName: '',
  batchName: '',
  assetName: '',
  assetId: '',
  sensorName: '',
  sensorUpperLimit: '',
  sopId: '',
  sopTitle: '',
  sopVersionUsed: 'v1.0',
  sopLatestVersion: 'v1.0',
  baselineMode: 'CLEAN',
  steps: [
    { title: '', offset: '60' },
    { title: '', offset: '120' },
  ],
};

const toDraft = (input: CustomScenarioInput): Draft => ({
  facilityName: input.facilityName,
  batchName: input.batchName,
  assetName: input.assetName,
  assetId: input.assetId,
  sensorName: input.sensorName,
  sensorUpperLimit: String(input.sensorUpperLimit),
  sopId: input.sopId,
  sopTitle: input.sopTitle,
  sopVersionUsed: input.sopVersionUsed,
  sopLatestVersion: input.sopLatestVersion,
  baselineMode: input.baselineMode,
  steps: input.steps.map((s) => ({ title: s.title, offset: String(s.dueOffsetMinutes) })),
});

const fromDraft = (d: Draft): unknown => ({
  facilityName: d.facilityName,
  batchName: d.batchName,
  assetId: d.assetId,
  assetName: d.assetName,
  sensorName: d.sensorName,
  sensorUpperLimit: d.sensorUpperLimit.trim() === '' ? undefined : Number(d.sensorUpperLimit),
  sopId: d.sopId,
  sopTitle: d.sopTitle,
  sopVersionUsed: d.sopVersionUsed,
  sopLatestVersion: d.sopLatestVersion,
  baselineMode: d.baselineMode,
  steps: d.steps.map((s, i) => ({ stepId: `S${i + 1}`, title: s.title, dueOffsetMinutes: s.offset.trim() === '' ? undefined : Number(s.offset) })),
});

type Tab = 'guided' | 'json';

/** Modal for defining the user's own plant: Guided Setup form or Import JSON (drafted with Rovo). The backend validates again and activates the plant. */
export function CustomSetupModal({ busy, onClose, onSubmit, initial = null, onCheckDraft }: Props) {
  const [tab, setTab] = useState<Tab>('guided');
  const [draft, setDraft] = useState<Draft>(initial === null ? EMPTY : toDraft(initial));
  const [idEdited, setIdEdited] = useState(initial !== null);
  const [json, setJson] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [rovoNote, setRovoNote] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((cur) => ({ ...cur, [key]: value }));
  const setAssetName = (name: string) =>
    setDraft((cur) => ({ ...cur, assetName: name, assetId: idEdited ? cur.assetId : suggestAssetId(name) }));
  const setStep = (index: number, patch: Partial<StepDraft>) =>
    setDraft((cur) => ({ ...cur, steps: cur.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));
  const addStep = () => setDraft((cur) => (cur.steps.length >= MAX_STEPS ? cur : { ...cur, steps: [...cur.steps, { title: '', offset: String((cur.steps.length + 1) * 60) }] }));
  const removeStep = (index: number) => setDraft((cur) => (cur.steps.length <= MIN_STEPS ? cur : { ...cur, steps: cur.steps.filter((_, i) => i !== index) }));
  const fillExample = () => {
    setDraft(toDraft(EXAMPLE_PLANT));
    setIdEdited(true);
    setErrors([]);
    setServerError(null);
  };

  let parsed: unknown = null;
  let jsonProblem: string | null = null;
  if (tab === 'json' && json.trim() !== '') {
    try {
      parsed = JSON.parse(json);
    } catch {
      jsonProblem = 'This is not valid JSON yet. Paste exactly what Rovo returned.';
    }
  }
  const jsonCheck = tab === 'json' && parsed !== null ? validateCustomInput(parsed) : null;

  const submit = async (raw: unknown) => {
    setServerError(null);
    const check = validateCustomInput(raw);
    setErrors(check.errors);
    if (check.input === null) return;
    const error = await onSubmit(check.input);
    if (error !== null) setServerError(error);
  };

  const copyPrompt = async (): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(ROVO_SETUP_PROMPT);
      return true;
    } catch {
      return false;
    }
  };
  const onCopy = async () => setRovoNote((await copyPrompt()) ? 'Setup prompt copied. Paste it into a Rovo chat.' : 'Copy was blocked here. Select the prompt text below and press Ctrl+C.');
  const checkDraft = async () => {
    if (!onCheckDraft) return;
    if (await onCheckDraft()) onClose();
    else setRovoNote('No Rovo draft found yet. Finish the chat with Rovo, then check again.');
  };
  const onOpenRovo = async () => {
    const copied = await copyPrompt();
    if (await openRovoAgent()) {
      setRovoNote(copied ? 'Rovo opened and the setup prompt is copied. Paste it into the chat.' : 'Rovo opened. Use Copy Rovo Setup Prompt, then paste it into the chat.');
    } else {
      setRovoNote(copied ? 'Setup prompt copied. Click Ask Rovo in the top-right bar, then paste it.' : 'Rovo could not be opened here. Copy the prompt below and paste it into Rovo.');
    }
  };

  const list = (items: string[]) =>
    items.length > 0 && (
      <ul className="form-errors" role="alert" aria-label="Fix these fields">
        {items.map((e) => <li key={e}>{e}</li>)}
      </ul>
    );

  return (
    <div className="modal-backdrop modal-center" role="presentation">
      <div className="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="custom-h">
        <div className="modal-head">
          <h2 id="custom-h">Add Your Data</h2>
          <button className="btn-secondary" onClick={onClose}>Close</button>
        </div>
        <p className="muted small">Define your own facility, equipment, SOP, sensor limit and checklist, then run the full SafeRange workflow on it. Saved data is kept when you switch to a demo scenario.</p>
        <div className="segmented segmented-light" role="tablist" aria-label="Setup method">
          <button role="tab" aria-selected={tab === 'guided'} aria-pressed={tab === 'guided'} onClick={() => setTab('guided')}>Guided Setup</button>
          <button role="tab" aria-selected={tab === 'json'} aria-pressed={tab === 'json'} onClick={() => setTab('json')}>Import JSON (Drafted with Rovo)</button>
        </div>

        {tab === 'guided' && (
          <form
            className="custom-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit(fromDraft(draft));
            }}
          >
            <div className="custom-row">
              <button type="button" className="btn-secondary" onClick={fillExample}>Fill Example (Cold Storage Ammonia Plant)</button>
            </div>
            <div className="custom-grid">
              <label>Facility name<input value={draft.facilityName} onChange={(e) => set('facilityName', e.target.value)} autoComplete="off" /></label>
              <label>Batch or shift name<input value={draft.batchName} onChange={(e) => set('batchName', e.target.value)} autoComplete="off" /></label>
              <label>Equipment name<input value={draft.assetName} onChange={(e) => setAssetName(e.target.value)} autoComplete="off" /></label>
              <label>
                Asset ID
                <input
                  value={draft.assetId}
                  onChange={(e) => {
                    setIdEdited(true);
                    set('assetId', e.target.value.toUpperCase());
                  }}
                  placeholder="BOILER-03"
                  autoComplete="off"
                />
              </label>
              <label>Sensor name<input value={draft.sensorName} onChange={(e) => set('sensorName', e.target.value)} placeholder="Discharge pressure (psi)" autoComplete="off" /></label>
              <label>Safe upper limit<input value={draft.sensorUpperLimit} onChange={(e) => set('sensorUpperLimit', e.target.value)} inputMode="decimal" autoComplete="off" /></label>
              <label>SOP ID<input value={draft.sopId} onChange={(e) => set('sopId', e.target.value.toUpperCase())} placeholder="SOP-BOILER-01" autoComplete="off" /></label>
              <label>SOP title<input value={draft.sopTitle} onChange={(e) => set('sopTitle', e.target.value)} autoComplete="off" /></label>
              <label>SOP version used on shift<input value={draft.sopVersionUsed} onChange={(e) => set('sopVersionUsed', e.target.value)} autoComplete="off" /></label>
              <label>Latest approved SOP version<input value={draft.sopLatestVersion} onChange={(e) => set('sopLatestVersion', e.target.value)} autoComplete="off" /></label>
              <label className="custom-wide">
                Starting baseline
                <select value={draft.baselineMode} onChange={(e) => set('baselineMode', e.target.value === 'DRIFT_WARNING' ? 'DRIFT_WARNING' : 'CLEAN')}>
                  <option value="CLEAN">Clean All-Green</option>
                  <option value="DRIFT_WARNING">Sample Rising Drift</option>
                </select>
              </label>
            </div>
            <h3>Checklist steps ({draft.steps.length} of {MAX_STEPS})</h3>
            <ul className="custom-steps" aria-label="Checklist steps">
              {draft.steps.map((s, i) => (
                <li key={i}>
                  <span className="step-id">S{i + 1}</span>
                  <input aria-label={`Step ${i + 1} title`} value={s.title} onChange={(e) => setStep(i, { title: e.target.value })} placeholder="Plain-English step, e.g. Record discharge pressure" autoComplete="off" />
                  <label className="custom-offset">
                    Due +
                    <input aria-label={`Step ${i + 1} due in minutes`} value={s.offset} onChange={(e) => setStep(i, { offset: e.target.value })} inputMode="numeric" autoComplete="off" />
                    min
                  </label>
                  <button type="button" className="btn-link" aria-label={`Remove step ${i + 1}`} disabled={draft.steps.length <= MIN_STEPS} onClick={() => removeStep(i)}>Remove</button>
                </li>
              ))}
            </ul>
            <button type="button" className="btn-secondary" disabled={draft.steps.length >= MAX_STEPS} onClick={addStep}>+ Add Step</button>
            {list(errors)}
            {serverError && <p className="form-error" role="alert" data-testid="custom-server-error">{serverError}</p>}
            <div className="custom-actions">
              <button type="submit" className="btn-primary" disabled={busy}>Save and Load My Plant</button>
            </div>
          </form>
        )}

        {tab === 'json' && (
          <div className="custom-form">
            <p className="small">Ask Rovo to interview you and draft the setup, then paste the JSON it returns.</p>
            <div className="custom-row">
              <button type="button" className="btn-secondary" onClick={() => void onCopy()}>Copy Rovo Setup Prompt</button>
              <button type="button" className="btn-secondary" onClick={() => void onOpenRovo()}>Open Rovo</button>
              {onCheckDraft && <button type="button" className="btn-secondary" onClick={() => void checkDraft()}>Check for Rovo Draft</button>}
            </div>
            {rovoNote && <p className="rovo-fallback" role="status">{rovoNote}</p>}
            <label className="custom-wide">
              Rovo setup prompt (read-only)
              <textarea readOnly rows={4} value={ROVO_SETUP_PROMPT} onFocus={(e) => e.currentTarget.select()} />
            </label>
            <label className="custom-wide">
              Paste setup JSON
              <textarea aria-label="Setup JSON" rows={8} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} placeholder='{ "facilityName": "...", ... }' />
            </label>
            {jsonProblem && <p className="form-error" role="alert">{jsonProblem}</p>}
            {jsonCheck && list(jsonCheck.errors)}
            {jsonCheck?.input && (
              <div className="custom-preview" data-testid="custom-preview">
                <strong>{jsonCheck.input.facilityName}</strong>
                <div className="small">Batch: {jsonCheck.input.batchName}</div>
                <div className="small">Equipment: {jsonCheck.input.assetName} ({jsonCheck.input.assetId})</div>
                <div className="small">Sensor: {jsonCheck.input.sensorName}, safe limit {jsonCheck.input.sensorUpperLimit}</div>
                <div className="small">SOP: {jsonCheck.input.sopId} {jsonCheck.input.sopTitle} (used {jsonCheck.input.sopVersionUsed}, latest {jsonCheck.input.sopLatestVersion})</div>
                <div className="small">Baseline: {jsonCheck.input.baselineMode === 'CLEAN' ? 'Clean All-Green' : 'Sample Rising Drift'}</div>
                <ol className="small">
                  {jsonCheck.input.steps.map((s) => <li key={s.stepId}>{s.stepId} {s.title} (+{s.dueOffsetMinutes} min)</li>)}
                </ol>
              </div>
            )}
            {serverError && <p className="form-error" role="alert" data-testid="custom-server-error">{serverError}</p>}
            <div className="custom-actions">
              <button type="button" className="btn-primary" disabled={busy || !jsonCheck?.input} onClick={() => void submit(parsed)}>Load Into SafeRange</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

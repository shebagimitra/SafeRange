import type { DashboardState, PresetId } from '../types';
import { formatVersion, sameVersion } from '../util';

export const PRESET_LABELS: Record<PresetId, string> = { chemical: 'Chemical', nuclear: 'Nuclear', explosives: 'Explosives' };
const PRESET_IDS: PresetId[] = ['chemical', 'nuclear', 'explosives'];

interface Props {
  state: DashboardState | null;
  busy: boolean;
  mock: boolean;
  onPreset: (id: PresetId) => void;
  /** Custom tab (shown only once a custom plant is saved): loads it. */
  onCustom: () => void;
  /** Opens the setup modal: add data (nothing saved yet) or edit the saved custom plant. */
  onAddData: () => void;
  onReadiness: () => void;
  onAudit: () => void;
}

export function Header({ state, busy, mock, onPreset, onCustom, onAddData, onReadiness, onAudit }: Props) {
  const shift = state?.preset.activeShift;
  const sop = state?.preset.sop;
  const gap = shift && sop ? !sameVersion(shift.sopVersionUsed, sop.latestApprovedVersion) : false;
  return (
    <header className="topbar">
      <div className="brand">
        <h1>SafeRange Control Room</h1>
        <p className="tagline">Catch the drift before the layers align.</p>
      </div>
      {mock && <span className="chip chip-mock">Mock mode</span>}
      {!(state && shift && sop) && <button className="btn-add-data" disabled={busy} onClick={onAddData}>+ Add Your Data</button>}
      {state && shift && sop && (
        <>
          <div className="segmented" role="group" aria-label="Industry scenario">
            {PRESET_IDS.map((id) => (
              <button key={id} disabled={busy} aria-pressed={state.isCustomActive !== true && state.preset.presetId === id} onClick={() => onPreset(id)}>
                {PRESET_LABELS[id]}
              </button>
            ))}
            {state.hasCustomScenario === true && (
              <button disabled={busy} aria-pressed={state.isCustomActive === true} onClick={onCustom} title="Load your saved custom plant">
                Custom
              </button>
            )}
          </div>
          <button className={state.hasCustomScenario === true ? 'btn-edit-custom' : 'btn-add-data'} disabled={busy} onClick={onAddData}>{state.hasCustomScenario === true ? 'Edit Custom' : '+ Add Your Data'}</button>
          <div className="pills">
            <span className="pill-batch" data-testid="active-batch">
              {shift.batchName} &middot; {shift.shiftId}
            </span>
            <span className={`pill-sop ${gap ? 'gap' : 'ok'}`} data-testid="sop-badge" title={gap ? 'Shift runs an older SOP revision than the latest approved one' : 'Shift runs the latest approved SOP'}>
              {shift.sopId} {formatVersion(shift.sopVersionUsed)}
              {gap ? ` \u2192 latest ${formatVersion(sop.latestApprovedVersion)}` : ' (current)'}
            </span>
          </div>
          <div className="actions">
            <button className="btn-primary" disabled={busy} onClick={onReadiness}>
              Run Readiness Check
            </button>
            <button className="btn-secondary" disabled={busy} onClick={onAudit}>
              Run Heartbeat Audit
            </button>
          </div>
        </>
      )}
    </header>
  );
}

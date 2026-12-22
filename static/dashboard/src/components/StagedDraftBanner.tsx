import type { StagedDraft } from '../types';

interface Props {
  staged: StagedDraft;
  busy: boolean;
  onApprove: () => void;
  onEdit: () => void;
  onDismiss: () => void;
}

/** Review card for a custom plant staged by Rovo. Nothing is active until a person approves it here. */
export function StagedDraftBanner({ staged, busy, onApprove, onEdit, onDismiss }: Props) {
  const { draft } = staged;
  return (
    <section className="draft-card" aria-labelledby="draft-h" data-testid="staged-draft">
      <h2 id="draft-h">Rovo Draft Ready for Review</h2>
      <p className="muted small">Staged by Rovo {staged.stagedAtIso}. It is not active until you approve it. A human supervisor decides.</p>
      <div className="draft-facts">
        <span><strong>Facility:</strong> {draft.facilityName}</span>
        <span><strong>Asset ID:</strong> {draft.assetId}</span>
        <span><strong>SOP ID:</strong> {draft.sopId}</span>
        <span><strong>Sensor limit:</strong> {draft.sensorUpperLimit}</span>
      </div>
      <ol className="draft-steps" aria-label="Draft checklist steps">
        {draft.steps.map((s) => <li key={s.stepId}>{s.stepId} {s.title} (+{s.dueOffsetMinutes} min)</li>)}
      </ol>
      <div className="draft-actions">
        <button className="btn-primary" disabled={busy} onClick={onApprove}>Approve &amp; Load Into Control Room</button>
        <button className="btn-secondary" disabled={busy} onClick={onEdit}>Review / Edit in Form</button>
        <button className="btn-secondary" disabled={busy} onClick={onDismiss}>Dismiss Draft</button>
      </div>
    </section>
  );
}

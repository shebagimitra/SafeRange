import { useState } from 'react';
import type { ShiftRecord } from '../types';
import { clockTime, stepLabel } from '../util';

interface Props {
  shift: ShiftRecord;
  changedStepIds: string[];
  busy: boolean;
  /** Safe upper sensor limit of the shift's asset (from the stored heartbeats), or null when unknown. */
  sensorLimit: number | null;
  /** Plain-English step titles of a custom plant, preferred over the demo labels. */
  stepTitles?: Record<string, string> | undefined;
  onSignOff: (stepId: string, operatorId: string, sensorValue: number | null) => Promise<void>;
}

/** Shift step cards. An incomplete card opens an inline sign-off form that calls logStepCheck. */
export function Checklist({ shift, changedStepIds, busy, sensorLimit, stepTitles, onSignOff }: Props) {
  const [openStep, setOpenStep] = useState<string | null>(null);
  const [operator, setOperator] = useState('');
  const [sensor, setSensor] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const done = shift.steps.filter((s) => s.completedAtIso !== null).length;
  const total = shift.steps.length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);

  const toggle = (stepId: string) => {
    setFormError(null);
    setOpenStep((cur) => (cur === stepId ? null : stepId));
  };

  const submit = async (stepId: string) => {
    const op = operator.trim();
    if (op === '') return setFormError('Operator ID is required.');
    let value: number | null = null;
    if (sensor.trim() !== '') {
      value = Number(sensor);
      if (!Number.isFinite(value)) return setFormError('Sensor reading must be a number.');
    }
    setFormError(null);
    await onSignOff(stepId, op, value);
    setOpenStep(null);
    setSensor('');
  };

  return (
    <section className="panel" aria-labelledby="shift-h">
      <div className="panel-head">
        <h2 id="shift-h">Shift Checklist</h2>
        <span className="muted small">{done} of {total} signed off</span>
      </div>
      <div className="progress" role="progressbar" aria-label="Shift progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>
      <ul className="steps" aria-label="Shift checklist">
        {shift.steps.map((step) => {
          const complete = step.completedAtIso !== null;
          const isOpen = openStep === step.stepId;
          const overLimit = sensorLimit !== null && step.sensorValue !== null && step.sensorValue > sensorLimit;
          const body = (
            <>
              <span className="step-id">{step.stepId}</span>
              {stepLabel(step.stepId, stepTitles) && <span className="step-name">{stepLabel(step.stepId, stepTitles)}</span>}
              {changedStepIds.includes(step.stepId) && <span className="tag tag-rev">Revised in SOP</span>}
              <span className={`tag ${complete ? 'tag-done' : 'tag-open'}`}>{complete ? 'Signed off' : 'Open'}</span>
              {overLimit && <span className="tag tag-over">OVER LIMIT</span>}
              <span className="step-line">Due {clockTime(step.scheduledAtIso)}</span>
              {complete && (
                <span className="step-line">
                  {clockTime(step.completedAtIso ?? '')} &middot; {step.operatorId ?? 'unknown'}
                  {step.sensorValue !== null && <> &middot; sensor {step.sensorValue}</>}
                </span>
              )}
              {!complete && <span className="step-hint">Click to sign off</span>}
            </>
          );
          return (
            <li key={step.stepId} className={`step ${complete ? 'step-complete' : 'step-incomplete'}`}>
              {complete ? (
                <div className="step-main">
                  {body}
                  <button type="button" className="btn-link reverify" aria-expanded={isOpen} aria-label={`Re-verify step ${step.stepId}`} disabled={busy} onClick={() => toggle(step.stepId)}>Re-verify</button>
                </div>
              ) : (
                <button className="step-main step-btn" aria-expanded={isOpen} aria-label={`Sign off step ${step.stepId}`} onClick={() => toggle(step.stepId)}>
                  {body}
                </button>
              )}
              {isOpen && (
                <form
                  className="signoff"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submit(step.stepId);
                  }}
                >
                  <label>
                    Operator ID
                    <input value={operator} onChange={(e) => setOperator(e.target.value)} autoComplete="off" />
                  </label>
                  <label>
                    Sensor reading (optional)
                    <input value={sensor} onChange={(e) => setSensor(e.target.value)} inputMode="decimal" autoComplete="off" />
                  </label>
                  {formError && <p className="form-error" role="alert">{formError}</p>}
                  <button type="submit" className="btn-primary" disabled={busy}>{complete ? 'Log Re-verification' : 'Sign Off Step'}</button>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

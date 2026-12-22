import { useRef, useState } from 'react';
import { openRovoAgent } from '../bridge';

interface Props {
  batchName: string;
  shiftId: string;
  onCopied: (ok: boolean) => void;
}

export function RovoPanel({ batchName, shiftId, onCopied }: Props) {
  const prompt = `Brief me on ${batchName} (${shiftId}) before handover.`;
  const field = useRef<HTMLInputElement>(null);
  const [fallback, setFallback] = useState<string | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      onCopied(true);
    } catch {
      // Clipboard access can be blocked inside the Forge iframe: select the text so Ctrl+C works.
      field.current?.focus();
      field.current?.select();
      onCopied(false);
    }
  };

  const launch = async () => {
    if (await openRovoAgent(prompt)) {
      setFallback(null);
      return;
    }
    let copied = false;
    try {
      await navigator.clipboard.writeText(prompt);
      copied = true;
    } catch {
      field.current?.focus();
      field.current?.select();
    }
    setFallback(copied ? 'Copied prompt \u2014 click Ask Rovo in the top-right bar, then paste it.' : 'Rovo could not be opened here. Press Ctrl+C to copy the selected prompt, then click Ask Rovo in the top-right bar.');
  };
  return (
    <section className="panel" aria-labelledby="rovo-h">
      <div className="panel-head"><h2 id="rovo-h">Ask SafeRange (Rovo)</h2></div>
      <ol className="rovo-steps">
        <li>Click <strong>Ask Rovo</strong> (top-right), then switch to <strong>SafeRange Shift Reporter</strong>.</li>
        <li>Paste this prompt:</li>
      </ol>
      <div className="prompt-row">
        <input ref={field} readOnly value={prompt} aria-label="Rovo prompt" onFocus={(e) => e.currentTarget.select()} />
        <button className="btn-primary" onClick={() => void launch()}>Ask SafeRange in Rovo</button>
        <button className="btn-secondary" onClick={() => void copy()}>Copy Prompt</button>
      </div>
      {fallback !== null && <p className="rovo-fallback" role="status">{fallback}</p>}
    </section>
  );
}

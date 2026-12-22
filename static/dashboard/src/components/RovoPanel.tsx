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
    if (await openRovoAgent()) {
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
      <p>
        Click <strong>Open SafeRange in Rovo</strong> to chat freely with <strong>SafeRange Shift Reporter</strong>. The chat opens empty, so type any question you like.
      </p>
      <button className="btn-primary" onClick={() => void launch()}>Open SafeRange in Rovo</button>
      <p className="muted small">Optional suggested question: use <strong>Copy Prompt</strong> beside it, then paste it into the Rovo chat.</p>
      <div className="prompt-row">
        <input ref={field} readOnly value={prompt} aria-label="Rovo prompt" onFocus={(e) => e.currentTarget.select()} />
        <button className="btn-secondary" onClick={() => void copy()}>Copy Prompt</button>
      </div>
      {fallback !== null && <p className="rovo-fallback" role="status">{fallback}</p>}
    </section>
  );
}

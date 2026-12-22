import { useRef } from 'react';

interface Props {
  batchName: string;
  shiftId: string;
  onCopied: (ok: boolean) => void;
}

export function RovoPanel({ batchName, shiftId, onCopied }: Props) {
  const prompt = `Brief me on ${batchName} (${shiftId}) before handover.`;
  const field = useRef<HTMLInputElement>(null);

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

  return (
    <section className="panel" aria-labelledby="rovo-h">
      <div className="panel-head"><h2 id="rovo-h">Ask SafeRange (Rovo)</h2></div>
      <ol className="rovo-steps">
        <li>Click <strong>Ask Rovo</strong> (top-right), then switch to <strong>SafeRange Shift Reporter</strong>.</li>
        <li>Paste this prompt:</li>
      </ol>
      <div className="prompt-row">
        <input ref={field} readOnly value={prompt} aria-label="Rovo prompt" onFocus={(e) => e.currentTarget.select()} />
        <button className="btn-secondary" onClick={() => void copy()}>Copy Prompt</button>
      </div>
    </section>
  );
}

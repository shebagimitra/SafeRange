import { useEffect, useRef } from 'react';
import { openLink } from '../bridge';
import type { DashboardState, ReadinessReport } from '../types';
import { formatVersion, isDemoUrl, parseHttpUrl, sameVersion, stripUrlMarker } from '../util';

type TwgLink = ReadinessReport['twgLinks'][number];

const TYPE_LABEL: Record<TwgLink['targetType'], string> = {
  JIRA_ISSUE: 'Jira issue',
  JSM_INCIDENT: 'JSM incident',
  CONFLUENCE_SOP: 'Confluence SOP',
};

interface ListProps {
  links: TwgLink[];
  onInspect: (link: TwgLink) => void;
  busy: boolean;
  onPublishSop: () => void;
}

/** Linked evidence. Demo placeholder URLs open the in-app inspector; real https URLs open in a new tab. */
export function TwgLinkList({ links, onInspect, busy, onPublishSop }: ListProps) {
  return (
    <section className="panel" aria-labelledby="twg-h">
      <div className="panel-head"><h2 id="twg-h">Linked Evidence</h2></div>
      {links.length === 0 && <p className="muted small">No linked evidence for this asset.</p>}
      <ul className="twg" aria-label="TWG links">
        {links.map((link) => {
          const url = parseHttpUrl(link.url);
          const demo = isDemoUrl(link.url);
          return (
            <li key={`${link.targetType}-${link.targetId}`}>
              <span className="tag tag-open">{TYPE_LABEL[link.targetType]}</span>{' '}
              {url === null ? (
                <span>{link.title}</span>
              ) : demo ? (
                <a
                  href={url.href}
                  onClick={(e) => {
                    e.preventDefault();
                    onInspect(link);
                  }}
                >
                  {link.title}
                </a>
              ) : (
                <a
                  href={url.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  onClick={(e) => {
                    e.preventDefault();
                    void openLink(url.href);
                  }}
                >
                  {link.title}
                </a>
              )}
              {demo && <span className="muted small"> (demo preview)</span>}
            </li>
          );
        })}
      </ul>
      <button className="btn-secondary" disabled={busy} onClick={onPublishSop}>Publish SOP to Confluence</button>
    </section>
  );
}

interface InspectorProps {
  link: TwgLink;
  preset: DashboardState['preset'];
  onClose: () => void;
}

export function EvidenceInspector({ link, preset, onClose }: InspectorProps) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [onClose]);

  const { sop, activeShift, assets } = preset;
  const asset = assets.find((a) => a.assetId === link.sourceAssetId);
  const gap = !sameVersion(activeShift.sopVersionUsed, sop.latestApprovedVersion);
  const affected = activeShift.steps.filter((s) => sop.changedStepIds.includes(s.stepId));
  const issueMatch = asset?.openMaintenanceIssueKeys.includes(link.targetId) ?? false;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <aside className="modal" role="dialog" aria-modal="true" aria-labelledby="insp-h" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2 id="insp-h">Evidence &amp; SOP Inspector</h2>
          <button ref={closeRef} className="btn-secondary" onClick={onClose}>Close</button>
        </div>
        <p className="demo-label">Demo Preview (live Confluence/Jira links connect in Phase P6)</p>

        <h3>Link</h3>
        <dl className="meta">
          <dt>Title</dt><dd>{link.title}</dd>
          <dt>Type</dt><dd>{TYPE_LABEL[link.targetType]}</dd>
          <dt>Target ID</dt><dd>{link.targetId}</dd>
          <dt>Source asset</dt><dd>{link.sourceAssetId}</dd>
          <dt>Placeholder URL</dt><dd><code>{stripUrlMarker(link.url)}</code></dd>
        </dl>

        {link.targetType === 'CONFLUENCE_SOP' || link.targetId === sop.sopId ? (
          <>
            <h3>SOP revision diff</h3>
            <div className="diff">
              <div className={`diff-col ${gap ? 'diff-old' : ''}`}>
                <span className="muted small">Used by this shift</span>
                <strong data-testid="used-version">{formatVersion(activeShift.sopVersionUsed)}</strong>
              </div>
              <span aria-hidden="true">&rarr;</span>
              <div className="diff-col diff-new">
                <span className="muted small">Latest approved</span>
                <strong data-testid="latest-version">{formatVersion(sop.latestApprovedVersion)}</strong>
              </div>
            </div>
            <p className={gap ? 'warn-text' : 'muted small'}>
              {gap ? 'Revision gap: this shift is not running the latest approved SOP.' : 'No revision gap: the shift runs the latest approved SOP.'}
            </p>
            <h4>Affected steps</h4>
            {affected.length === 0 ? (
              <p className="muted small">No changed steps recorded.</p>
            ) : (
              <ul aria-label="Affected steps">
                {affected.map((s) => (
                  <li key={s.stepId}>{s.stepId} {s.completedAtIso ? '(already signed off)' : '(still open)'}</li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            <h3>Equipment maintenance status</h3>
            {asset ? (
              <dl className="meta">
                <dt>Asset</dt><dd>{asset.name}</dd>
                <dt>State</dt><dd><span className={`pill state-${asset.operationalState}`}>{asset.operationalState}</span></dd>
                <dt>Open issues</dt>
                <dd>{asset.openMaintenanceIssueKeys.length > 0 ? asset.openMaintenanceIssueKeys.join(', ') : 'None'}</dd>
                <dt>This link</dt><dd>{issueMatch ? 'Matches an open issue on the asset' : 'Not among the open issues on the asset'}</dd>
              </dl>
            ) : (
              <p className="muted small">The source asset is not in the active preset.</p>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

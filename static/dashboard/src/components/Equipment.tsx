import type { IndustryPreset } from '../types';
import { dateOnly } from '../util';

interface Props {
  assets: IndustryPreset['assets'];
  activeAssetId: string;
}

export function Equipment({ assets, activeAssetId }: Props) {
  return (
    <section className="panel" aria-labelledby="assets-h">
      <div className="panel-head"><h2 id="assets-h">Equipment Health</h2></div>
      <ul className="asset-grid" aria-label="Equipment">
        {assets.map((asset) => (
          <li key={asset.assetId} className={`asset state-card-${asset.operationalState}`}>
            <div className="asset-top">
              <strong>{asset.name}</strong>
              {asset.assetId === activeAssetId && <span className="tag tag-open">Active shift asset</span>}
            </div>
            <span className={`pill state-${asset.operationalState}`}>{asset.operationalState}</span>
            <dl>
              <dt>Calibration due</dt><dd>{dateOnly(asset.calibrationDueIso)}</dd>
              <dt>Open issues</dt>
              <dd>
                {asset.openMaintenanceIssueKeys.length}
                {asset.openMaintenanceIssueKeys.length > 0 && <span className="muted small"> ({asset.openMaintenanceIssueKeys.join(', ')})</span>}
              </dd>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}

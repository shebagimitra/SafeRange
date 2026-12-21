import type { PresetId } from '../types';

interface Scenario {
  id: PresetId;
  title: string;
  icon: string;
  blurb: string;
  tests: string[];
}

const SCENARIOS: Scenario[] = [
  {
    id: 'chemical',
    title: 'Chemical Plant',
    icon: 'CP',
    blurb: 'Water-only distillation training skid.',
    tests: ['Shift running an outdated SOP revision', 'Transmitter with an open maintenance ticket', 'Sign-offs creeping later each day'],
  },
  {
    id: 'nuclear',
    title: 'Nuclear Station',
    icon: 'NS',
    blurb: 'Offline secondary-side instrument training bench.',
    tests: ['Revised sign-off deadline vs. an older SOP', 'Instrument calibration status', 'Sign-off lateness trend'],
  },
  {
    id: 'explosives',
    title: 'Explosives Facility',
    icon: 'EF',
    blurb: 'Inert-sample training bay with environmental readings.',
    tests: ['Revised humidity sign-off deadline', 'Environmental readings vs. safe limits', 'Missed checks at handover'],
  },
];

interface Props {
  busy: boolean;
  onPick: (id: PresetId) => void;
}

/** First-run view shown when Forge Storage has no preset yet. It is not an error. */
export function Launchpad({ busy, onPick }: Props) {
  return (
    <section className="launchpad" aria-labelledby="launch-h">
      <h2 id="launch-h">Industry Scenario Launchpad</h2>
      <p className="lede">
        Welcome to SafeRange. Pick a demo scenario to initialize Forge Storage. Each one is a safe training fixture that
        shows how small drifts stack up across four layers of defense.
      </p>
      <ul className="scenario-grid" aria-label="Demo scenarios">
        {SCENARIOS.map((s) => (
          <li key={s.id}>
            <button className="scenario-card" disabled={busy} onClick={() => onPick(s.id)} aria-label={s.title}>
              <span className="scenario-icon" aria-hidden="true">{s.icon}</span>
              <span className="scenario-title">{s.title}</span>
              <span className="scenario-blurb">{s.blurb}</span>
              <span className="scenario-tests">What it tests</span>
              <span className="scenario-list">
                {s.tests.map((t) => (
                  <span key={t} className="scenario-item">{t}</span>
                ))}
              </span>
              <span className="scenario-cta">Start this scenario</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

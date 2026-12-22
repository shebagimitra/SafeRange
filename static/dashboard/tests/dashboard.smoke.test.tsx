import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../src/bridge';
import { App } from '../src/App';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { mockLogObservation, mockStageDraft, resetMock } from '../src/mockBridge';
import type { PresetId, ResolverName } from '../src/types';
import { formatVersion, friendlyError, isDemoUrl } from '../src/util';

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

// What each seed's active shift looks like on screen.
const PRESETS: { id: PresetId; label: string; card: string; batch: string; shiftId: string; assetId: string }[] = [
  { id: 'chemical', label: 'Chemical', card: 'Chemical Plant', batch: 'Water Distillation Trainer Run 107', shiftId: 'CHEM-107', assetId: 'CHEM-SKID-01' },
  { id: 'nuclear', label: 'Nuclear', card: 'Nuclear Station', batch: 'Secondary-Side Training Bench Session 207', shiftId: 'NUC-207', assetId: 'NUC-BENCH-01' },
  { id: 'explosives', label: 'Explosives', card: 'Explosives Facility', batch: 'Inert Sample Handover Exercise 307', shiftId: 'ENG-307', assetId: 'ENG-CAB-01' },
];

/** Wraps the real mock bridge so single resolvers can be overridden or observed. */
function spyBridge(override: Partial<Record<ResolverName, (payload?: unknown) => Promise<unknown>>> = {}) {
  const real = bridge.invoke;
  const calls: ResolverName[] = [];
  vi.spyOn(bridge, 'invoke').mockImplementation(((name: ResolverName, payload?: unknown) => {
    calls.push(name);
    const hook = override[name];
    return hook ? hook(payload) : real(name, payload as never);
  }) as typeof bridge.invoke);
  return calls;
}

const freshSite = () =>
  spyBridge({ getDashboardState: () => Promise.reject(new Error('[C8:load-preset] PRESET_NOT_FOUND')) });

/** Waits until the dashboard is loaded and the auto-run readiness check has produced a verdict. */
const ready = async () => {
  await screen.findByRole('list', { name: 'Shift checklist' });
  await waitFor(() => expect(screen.getByTestId('readiness-badge')).not.toHaveTextContent('NOT RUN'));
};

beforeEach(() => {
  resetMock();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // The real handlers emit JSON info lines through console.log; silence them to keep test output readable.
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('helpers', () => {
  it('normalizes versions to a single leading v', () => {
    expect(formatVersion('v2.0')).toBe('v2.0');
    expect(formatVersion('vv2.0')).toBe('v2.0');
    expect(formatVersion('2.0')).toBe('v2.0');
    expect(formatVersion('V2.1')).toBe('v2.1');
  });
  it('recognizes only the demo host as a placeholder', () => {
    expect(isDemoUrl('https://saferange-demo.atlassian.net/browse/X-1')).toBe(true);
    expect(isDemoUrl('https://acme.atlassian.net/browse/X-1')).toBe(false);
    expect(isDemoUrl('not a url')).toBe(false);
  });
});

describe('first-run onboarding', () => {
  it('shows the Scenario Launchpad (no red banner) on PRESET_NOT_FOUND, then loads a clicked preset', async () => {
    const user = userEvent.setup();
    freshSite();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Industry Scenario Launchpad' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/PRESET_NOT_FOUND/)).not.toBeInTheDocument();
    for (const preset of PRESETS) expect(screen.getByRole('button', { name: preset.card })).toBeEnabled();
    expect(screen.queryByRole('list', { name: 'Shift checklist' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Nuclear Station' }));
    await ready();
    expect(screen.getByRole('button', { name: 'Nuclear', pressed: true })).toBeInTheDocument();
    expect(screen.getAllByText(/Secondary-Side Training Bench Session 207/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: 'Industry Scenario Launchpad' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps a loud red banner for any other bridge error on initial load', async () => {
    spyBridge({ getDashboardState: () => Promise.reject(new Error('bridge down')) });
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('bridge down');
    expect(screen.queryByRole('heading', { name: 'Industry Scenario Launchpad' })).not.toBeInTheDocument();
  });

  it('keeps the banner (and the dashboard) when a preset load fails later', async () => {
    const user = userEvent.setup();
    spyBridge({ loadDemoPreset: () => Promise.reject(new Error('seed store offline')) });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Nuclear' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/seed store offline/);
    expect(screen.getByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
  });
});

describe('dashboard (mock mode)', () => {
  it('auto-runs the readiness check: HOLD verdict, four Swiss cheese layers, advisory footer, clean text', async () => {
    render(<App />);
    await ready();
    expect(screen.getByTestId('readiness-badge')).toHaveTextContent('HOLD');
    for (const code of ['ASSET', 'SOP', 'DRIFT', 'TWG']) expect(screen.getByTestId(`layer-${code}`)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Safety barrier diagram\. Verdict HOLD/ })).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Evidence' })).getAllByRole('listitem')).toHaveLength(4);
    for (const name of ['Equipment & Calibration', 'SOP Revision Match', 'Drift Trend', 'Linked Evidence (TWG)']) {
      expect(within(screen.getByRole('list', { name: 'Evidence' })).getByText(name)).toBeInTheDocument();
    }
    expect(document.body.textContent).toContain('Advisory only \u2014 a human shift supervisor makes the final decision.');
    expect(document.body.textContent).not.toMatch(/AI clearance/i);
    expect(document.body.textContent).not.toContain('\u00ef\u00bf\u00bd');
    expect(document.body.textContent).not.toContain('\ufffd');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('shows one leading v on SOP versions and flags the revision gap', async () => {
    render(<App />);
    await ready();
    const badge = screen.getByTestId('sop-badge');
    expect(badge).toHaveClass('gap');
    expect(badge.textContent).toMatch(/v2\.0/);
    expect(document.body.textContent).not.toMatch(/vv\d/i);
  });

  it('draws the lateness chart with 15 and 45 minute reference lines and a collapsible exact table', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    expect(screen.getByTestId('ref-warn')).toBeInTheDocument();
    expect(screen.getByTestId('ref-crit')).toBeInTheDocument();
    expect(screen.getByText('15 min Drift Warning')).toBeInTheDocument();
    expect(screen.getByText('45 min Drift Critical')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Peak sensor readings' })).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show exact numbers' }));
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(7);
  });

  it('switches chemical -> nuclear -> explosives -> chemical with live readiness and zero console noise', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    expect(screen.getByRole('button', { name: 'Chemical', pressed: true })).toBeInTheDocument();
    for (const preset of [...PRESETS.slice(1), PRESETS[0]!]) {
      await user.click(screen.getByRole('button', { name: preset.label }));
      expect(await screen.findByRole('button', { name: preset.label, pressed: true })).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId('active-batch')).toHaveTextContent(preset.batch));
      // Readiness runs by itself after the preset loads.
      await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('HOLD'));
      expect(screen.getByTestId('active-batch')).toHaveTextContent(preset.shiftId);
      expect(within(screen.getByRole('list', { name: 'Equipment' })).getAllByRole('listitem')).toHaveLength(3);
      expect(within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem')).toHaveLength(4);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('signs off a step through logStepCheck and updates checklist and progress live', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    const bar = screen.getByRole('progressbar', { name: 'Shift progress' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    await user.click(screen.getByRole('button', { name: 'Sign off step C1' }));
    await user.click(screen.getByRole('button', { name: 'Sign Off Step' }));
    expect(await screen.findByText('Operator ID is required.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Operator ID'), 'op-17');
    await user.type(screen.getByLabelText('Sensor reading (optional)'), '21.5');
    await user.click(screen.getByRole('button', { name: 'Sign Off Step' }));
    await waitFor(() => expect(screen.getByRole('progressbar', { name: 'Shift progress' })).toHaveAttribute('aria-valuenow', '25'));
    expect(calls).toContain('logStepCheck');
    expect(screen.queryByRole('button', { name: 'Sign off step C1' })).not.toBeInTheDocument();
    const item = within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem')[0]!;
    expect(item).toHaveTextContent('Signed off');
    expect(item).toHaveTextContent('op-17');
    expect(item).toHaveTextContent('sensor 21.5');
    expect(screen.getByText('1 of 4 signed off')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Late Sign-Off in the Judge Sandbox succeeds cleanly and refreshes readiness', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    const before = calls.filter((c) => c === 'runReadinessCheck').length;
    await user.click(screen.getByRole('button', { name: /Late Sign-Off \+45m/ }));
    expect(await within(await screen.findByRole('list', { name: 'Activity log' })).findByText(/signed 45 min after its deadline/)).toBeInTheDocument();
    await waitFor(() => expect(calls.filter((c) => c === 'runReadinessCheck').length).toBeGreaterThan(before));
    expect(screen.getByTestId('readiness-badge')).toHaveTextContent('HOLD');
    expect(screen.getByRole('status')).toHaveTextContent(/Late Sign-Off \+45m injected/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('offers all four fault cards, and each one injects without error', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    for (const title of ['Late Sign-Off +45m', 'Sensor Spike (96.5)', 'SOP Revision Bump', 'Missed Safety Check']) {
      await user.click(screen.getByRole('button', { name: new RegExp(title.replace(/[.+()]/g, '\\$&')) }));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(new RegExp(`${title.replace(/[.+()]/g, '\\$&')} injected`)));
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Readiness check now shows/));
    }
    expect(within(screen.getByRole('list', { name: 'Activity log' })).getAllByRole('listitem')).toHaveLength(4);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('Run Heartbeat Audit shows a confirmation and highlights the heartbeat row', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Run Heartbeat Audit' }));
    const toast = await screen.findByText('Heartbeat audit complete');
    expect(toast.closest('[role="status"]')).toHaveTextContent(/CHEM-SKID-01/);
    await user.click(screen.getByRole('button', { name: 'Show exact numbers' }));
    expect(document.querySelectorAll('tr[data-highlight="true"]')).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the in-app Evidence Inspector for demo links instead of navigating', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<App />);
    await ready();
    const list = screen.getByRole('list', { name: 'TWG links' });
    const demoLinks = within(list).getAllByRole('link').filter((a) => isDemoUrl(a.getAttribute('href') ?? ''));
    expect(demoLinks.length).toBeGreaterThan(0);
    for (const link of demoLinks) expect(link).not.toHaveAttribute('target');
    await user.click(demoLinks[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Evidence & SOP Inspector' });
    expect(dialog).toHaveTextContent('Demo Preview (live Confluence/Jira links connect in Phase P6)');
    expect(open).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('shows the SOP revision diff for a Confluence SOP link', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    const sopTag = screen.getByText('Confluence SOP');
    await user.click(within(sopTag.parentElement as HTMLElement).getByRole('link'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('used-version')).toHaveTextContent('v2.0');
    expect(within(dialog).getByTestId('latest-version')).toHaveTextContent('v2.1');
    expect(within(dialog).getByRole('list', { name: 'Affected steps' })).toHaveTextContent('C2');
  });

  it('keeps real https links as normal new-tab anchors', async () => {
    const real = bridge.invoke;
    spyBridge({
      runReadinessCheck: async (payload) => {
        const report = (await real('runReadinessCheck', payload as never)) as { twgLinks: Record<string, string>[] };
        return { ...report, twgLinks: [{ sourceAssetId: 'CHEM-SKID-01', targetType: 'JIRA_ISSUE', targetId: 'OPS-1', title: 'Real ticket', url: 'https://acme.atlassian.net/browse/OPS-1' }] };
      },
    });
    render(<App />);
    await ready();
    const link = await screen.findByRole('link', { name: 'Real ticket' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
  });

  it('publishes the SOP to Confluence and turns the demo SOP link into a real one-click page link', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<App />);
    await ready();
    const sopRow = () => within(screen.getByText('Confluence SOP').parentElement as HTMLElement);
    expect(sopRow().getByText('(demo preview)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Publish SOP to Confluence' }));
    await waitFor(() => expect(calls).toContain('syncSopToConfluence'));
    await waitFor(() => expect(sopRow().queryByText('(demo preview)')).not.toBeInTheDocument());
    expect(await screen.findByText('SOP published to Confluence')).toBeInTheDocument();
    const link = sopRow().getByRole('link');
    expect(isDemoUrl(link.getAttribute('href') ?? '')).toBe(false);
    expect(link.getAttribute('href')).toMatch(/^https:\/\/.+\/wiki\//);
    expect(link).toHaveAttribute('target', '_blank');
    await user.click(link);
    expect(open).toHaveBeenCalledWith(link.getAttribute('href'), '_blank', 'noopener,noreferrer');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });  it('copies the Rovo prompt with the active shift name and id', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    expect(screen.getByRole('textbox', { name: 'Rovo prompt' })).toHaveValue('Brief me on Water Distillation Trainer Run 107 (CHEM-107) before handover.');
    await user.click(screen.getByRole('button', { name: 'Copy Prompt' }));
    expect(await navigator.clipboard.readText()).toBe('Brief me on Water Distillation Trainer Run 107 (CHEM-107) before handover.');
    expect(await screen.findByText('Prompt copied')).toBeInTheDocument();
  });

  it('opens the SafeRange agent in Rovo without a prompt when the Open SafeRange in Rovo button is clicked', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(bridge, 'openRovoAgent').mockResolvedValue(true);
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Open SafeRange in Rovo' }));
    expect(open).toHaveBeenCalledWith();
    expect(screen.queryByText(/Copied prompt/)).not.toBeInTheDocument();
  });
  it('copies the prompt and shows the inline fallback when Rovo cannot be opened (mock mode)', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Open SafeRange in Rovo' }));
    expect(await screen.findByText(/Copied prompt \u2014 click Ask Rovo in the top-right bar/)).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe('Brief me on Water Distillation Trainer Run 107 (CHEM-107) before handover.');
    await expect(bridge.openRovoAgent()).resolves.toBe(false);
  });
  it('answers every resolver for every preset, including the typed logStepCheck', async () => {
    for (const preset of PRESETS) {
      const loaded = await bridge.invoke('loadDemoPreset', { presetId: preset.id });
      expect(loaded.preset.presetId).toBe(preset.id);
      const shift = await bridge.invoke('logStepCheck', {
        shiftId: preset.shiftId,
        stepId: loaded.preset.sop.requiredStepIds[0] ?? 'missing',
        operatorId: 'operator-1',
        sensorValue: null,
      });
      expect(shift.shiftId).toBe(preset.shiftId);
      const state = await bridge.invoke('getDashboardState');
      expect(state.preset.activeShift.steps.filter((step) => step.completedAtIso !== null)).toHaveLength(1);
      const report = await bridge.invoke('runReadinessCheck', { shiftId: preset.shiftId, assetId: preset.assetId });
      expect(report.humanActionRequired).toBe(true);
      const audit = await bridge.invoke('triggerHeartbeatAudit', { assetId: preset.assetId });
      expect(audit.message).toContain(preset.assetId);
    }
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('Workflow Gate & Time-Limited Waivers', () => {
  it('requests as op-1, rejects self-approval, then the Safety Officer approves and the gate updates', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();

    const strip = await screen.findByTestId('gate-strip');
    await waitFor(() => expect(screen.getByTestId('gate-verdict')).toHaveTextContent('BLOCKED'));
    expect(within(strip).getByRole('list', { name: 'Blocking reasons' }).textContent).toContain('Required step C1 ');
    expect(screen.getByTestId('gate-applied')).toHaveTextContent('Applied waivers: none');
    expect(screen.getByText(/Demo Actor Mode — personas/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Line Operator', pressed: true })).toBeInTheDocument();

    // Reason too short: blocked client-side, no resolver call.
    await user.type(screen.getByLabelText(/Reason/), 'short');
    await user.click(screen.getByRole('button', { name: 'Request Waiver' }));
    expect(await screen.findByText(/at least 10 characters/)).toBeInTheDocument();
    expect(calls).not.toContain('requestWaiver');

    await user.clear(screen.getByLabelText(/Reason/));
    await user.type(screen.getByLabelText(/Reason/), 'Sensor offline for calibration');
    await user.click(screen.getByRole('button', { name: 'Request Waiver' }));
    const list = await screen.findByRole('list', { name: 'Waivers' });
    const waiverId = within(list).getAllByRole('listitem')[0]!.querySelector('strong')!.textContent ?? '';
    expect(waiverId).not.toBe('');
    expect(screen.getByTestId('waiver-status-' + waiverId)).toHaveTextContent('PENDING');
    expect(calls).toContain('requestWaiver');

    // Self-approval as op-1 is rejected by C5 and the waiver stays PENDING.
    await user.click(screen.getByRole('button', { name: 'Approve Waiver ' + waiverId }));
    expect(await screen.findByTestId('waiver-error')).toHaveTextContent('Self-approval blocked: You cannot approve your own waiver request.');
    expect(screen.getByTestId('waiver-error-code')).toHaveTextContent('SELF_APPROVAL');
    expect(screen.getByTestId('waiver-error')).not.toHaveTextContent(/There was an error invoking the function/);
    expect(screen.getByTestId('waiver-status-' + waiverId)).toHaveTextContent('PENDING');

    // Operators without the role cannot approve either.
    await user.click(screen.getByRole('button', { name: 'Operator 2' }));
    await user.click(screen.getByRole('button', { name: 'Approve Waiver ' + waiverId }));
    await waitFor(() => expect(screen.getByTestId('waiver-error')).toHaveTextContent('Safety Officer required: Switch to Safety Officer (or a Jira safety-officers member) to approve.'));
    expect(screen.getByTestId('waiver-error-code')).toHaveTextContent('ROLE_REQUIRED');

    // Safety Officer approves for 15 minutes.
    await user.click(screen.getByRole('button', { name: 'Safety Officer Approver' }));
    await user.selectOptions(screen.getByLabelText('Duration for ' + waiverId), '15');
    const gateChecks = calls.filter((c) => c === 'checkWorkflowGate').length;
    await user.click(screen.getByRole('button', { name: 'Approve Waiver ' + waiverId }));
    await waitFor(() => expect(screen.getByTestId('waiver-status-' + waiverId)).toHaveTextContent('APPROVED'));
    // The waived step (C1) no longer blocks. The gate stays BLOCKED for other reasons, and C4 lists applied waivers only on an ALLOWED decision.
    await waitFor(() => expect(within(screen.getByTestId('gate-strip')).getByRole('list', { name: 'Blocking reasons' }).textContent).not.toContain('Required step C1 '));
    expect(calls.filter((c) => c === 'checkWorkflowGate').length).toBeGreaterThan(gateChecks);
    expect(screen.queryByTestId('waiver-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('gate-applied')).toHaveTextContent('Active waivers covering waived steps: ' + waiverId + ' (other blockers remain)');
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('approved by safety-officer-1');

    await user.click(screen.getByRole('button', { name: 'Re-check Gate' }));
    await waitFor(() => expect(calls.filter((c) => c === 'checkWorkflowGate').length).toBeGreaterThan(gateChecks + 1));
    expect(document.body.textContent).not.toMatch(/AI clearance/i);
    expect(document.body.textContent).not.toContain('\ufffd');
    // The only console.error lines are the real C5 handler's structured audit logs for the two rejections above (no UI or React errors).
    const logged = (errorSpy.mock.calls as unknown[][]).map((c) => JSON.parse(String(c[0])) as { component: string; meta: { code: string } });
    expect(logged.map((l: { component: string; meta: { code: string } }) => [l.component, l.meta.code])).toEqual([['C5', 'SELF_APPROVAL'], ['C5', 'ROLE_REQUIRED']]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Live Jira Identity shows the real actor and sends actorMode LIVE_JIRA without trusting client roles', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    spyBridge({
      getCurrentActor: () => Promise.resolve({ accountId: 'acc-live-9', displayName: 'Ada Live', groups: ['safety-officers'], isSafetyOfficer: true }),
      requestWaiver: (payload) => {
        sent.push(payload as Record<string, unknown>);
        const p = payload as { stepId: string; reason: string };
        return Promise.resolve({ waiverId: 'W-live-1', shiftId: 'CHEM-107', stepId: p.stepId, reason: p.reason, requestedBy: 'acc-live-9', status: 'PENDING', approvedBy: null, expiresAtIso: null });
      },
    });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Live Jira Identity' }));
    const identity = await screen.findByTestId('live-identity');
    await waitFor(() => expect(identity).toHaveTextContent('Ada Live'));
    expect(identity).toHaveTextContent('acc-live-9');
    expect(screen.getByTestId('live-group-badge')).toHaveTextContent('safety-officers');
    await user.type(screen.getByLabelText(/Reason/), 'Sensor offline for calibration');
    await user.click(screen.getByRole('button', { name: 'Request Waiver' }));
    await screen.findByRole('list', { name: 'Waivers' });
    expect(sent[0]).toMatchObject({ actorMode: 'LIVE_JIRA', requestedBy: 'acc-live-9' });
    await user.click(screen.getByRole('button', { name: 'Demo Actor Mode' }));
    expect(screen.getByRole('button', { name: 'Line Operator' })).toBeInTheDocument();
  });

  it('shows an inline warning when getCurrentActor fails and Demo Actor Mode keeps working', async () => {
    const user = userEvent.setup();
    spyBridge({ getCurrentActor: () => Promise.reject(new Error('[C8:jira-identity] JIRA_IDENTITY_FAILED: HTTP 401')) });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Live Jira Identity' }));
    expect(await screen.findByTestId('live-identity-error')).toHaveTextContent('JIRA_IDENTITY_FAILED');
    await user.type(screen.getByLabelText(/Reason/), 'Sensor offline for calibration');
    await user.click(screen.getByRole('button', { name: 'Request Waiver' }));
    expect(await screen.findByText(/Live Jira identity is not available/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Demo Actor Mode' }));
    await user.click(screen.getByRole('button', { name: 'Request Waiver' }));
    expect(await screen.findByRole('list', { name: 'Waivers' })).toBeInTheDocument();
  });

  it('renders a new-tab Open Published Confluence Report link for an https publishedUrl only', async () => {
    const user = userEvent.setup();
    spyBridge({ triggerHeartbeatAudit: () => Promise.resolve({ message: 'Audit done.', publishedUrl: 'https://acme.atlassian.net/wiki/spaces/SR/pages/1' }) });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Run Heartbeat Audit' }));
    const link = await screen.findByRole('link', { name: 'Open Published Confluence Report' });
    expect(link).toHaveAttribute('href', 'https://acme.atlassian.net/wiki/spaces/SR/pages/1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('opens the published report through the link opener on click, with no console noise', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(bridge, 'openLink').mockResolvedValue(undefined);
    spyBridge({ triggerHeartbeatAudit: () => Promise.resolve({ message: 'Audit done.', publishedUrl: 'https://acme.atlassian.net/wiki/spaces/SR/pages/1' }) });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Run Heartbeat Audit' }));
    await user.click(await screen.findByRole('link', { name: 'Open Published Confluence Report' }));
    expect(open).toHaveBeenCalledExactlyOnceWith('https://acme.atlassian.net/wiki/spaces/SR/pages/1');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
  it('maps Atlassian Cloud wiki/browse URLs to relative router paths and other https URLs to full URLs', () => {
    expect(bridge.routerTarget('https://acme.atlassian.net/wiki/spaces/SR/pages/1?a=1#h')).toBe('/wiki/spaces/SR/pages/1?a=1#h');
    expect(bridge.routerTarget('https://acme.atlassian.net/browse/X-1')).toBe('/browse/X-1');
    // Forge-built links may carry the api.atlassian.com gateway host; /browse/ must still become a relative path.
    expect(bridge.routerTarget('https://api.atlassian.com/browse/MNT-7')).toBe('/browse/MNT-7');
    expect(bridge.routerTarget('https://api.atlassian.com/other/x')).toBe('https://api.atlassian.com/other/x');
    expect(bridge.routerTarget('https://example.com/a')).toBe('https://example.com/a');
    expect(bridge.routerTarget('http://example.com/a')).toBeNull();
  });
  it('shows no report link when publishedUrl is not https', async () => {
    const user = userEvent.setup();
    spyBridge({ triggerHeartbeatAudit: () => Promise.resolve({ message: 'Audit done.', publishedUrl: 'urn:saferange:unpublished:x' }) });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Run Heartbeat Audit' }));
    await screen.findByText('Heartbeat audit complete');
    expect(screen.queryByRole('link', { name: 'Open Published Confluence Report' })).not.toBeInTheDocument();
  });
});
describe('P7 judge polish', () => {
  it('friendlyError strips the Forge RPC prefix, keeps the code, and leaves unknown messages readable', () => {
    const raw = 'There was an error invoking the function - [C5:self-approval] SELF_APPROVAL: the approver must be a different person from the requester';
    expect(friendlyError(raw)).toEqual({ text: 'Self-approval blocked: You cannot approve your own waiver request.', code: 'SELF_APPROVAL' });
    expect(friendlyError('There was an error invoking the function - bridge down')).toEqual({ text: 'bridge down', code: null });
    expect(friendlyError('[C5:unauthorized] ROLE_REQUIRED: x').text).toMatch(/^Safety Officer required: /);
  });
  it('shows clean Demo Actor labels with an Approver pill and no developer ids or role arrays', async () => {
    render(<App />);
    await ready();
    const group = screen.getByRole('group', { name: 'Demo actor' });
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Line Operator', 'Operator 2', 'Safety Officer Approver']);
    expect(group.textContent).not.toMatch(/op-1|op-2|safety-officer-1|roles|SAFETY_OFFICER|\[/);
    expect(within(group).getByText('Approver')).toHaveClass('role-pill');
  });
  it('strips the Forge RPC prefix from a rejected approval and keeps the code as a tag', async () => {
    const user = userEvent.setup();
    spyBridge({
      approveWaiver: () => Promise.reject(new Error('There was an error invoking the function - [C5:unauthorized] ROLE_REQUIRED: approver must hold the SAFETY_OFFICER role')),
    });
    render(<App />);
    await ready();
    await user.type(screen.getByLabelText(/Reason/), 'Sensor offline for calibration');
    await user.click(screen.getByRole('button', { name: 'Request Waiver' }));
    const list = await screen.findByRole('list', { name: 'Waivers' });
    const waiverId = within(list).getAllByRole('listitem')[0]!.querySelector('strong')!.textContent ?? '';
    await user.click(screen.getByRole('button', { name: 'Approve Waiver ' + waiverId }));
    const box = await screen.findByTestId('waiver-error');
    expect(box).toHaveTextContent('Safety Officer required: Switch to Safety Officer (or a Jira safety-officers member) to approve.');
    expect(box).not.toHaveTextContent('There was an error invoking the function');
    expect(screen.getByTestId('waiver-error-code')).toHaveTextContent('ROLE_REQUIRED');
  });
  it('strips the RPC prefix from the global request-failed banner too', async () => {
    spyBridge({ getDashboardState: () => Promise.reject(new Error('There was an error invoking the function - bridge down')) });
    render(<App />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('bridge down');
    expect(alert).not.toHaveTextContent('There was an error invoking the function');
  });
  it('shows EXPIRED instead of APPROVED for a past-expiry waiver, and notes active waivers while the gate stays BLOCKED', async () => {
    const real = bridge.invoke;
    const waiver = (waiverId: string, expiresAtIso: string) => ({
      waiverId, shiftId: 'CHEM-107', stepId: 'C1', reason: 'FIXTURE: sensor offline', requestedBy: 'op-1', status: 'APPROVED', approvedBy: 'safety-officer-1', expiresAtIso,
    });
    spyBridge({
      getDashboardState: async () => ({
        ...(await real('getDashboardState')),
        waivers: [waiver('WVR-old', '2026-12-21T08:00:00Z'), waiver('WVR-live', '2026-12-21T10:00:00Z')],
      }),
    });
    render(<App />);
    await ready();
    expect(screen.getByTestId('waiver-status-WVR-old')).toHaveTextContent('EXPIRED');
    expect(screen.getByTestId('waiver-status-WVR-old')).toHaveClass('waiver-EXPIRED');
    expect(screen.getByTestId('waiver-status-WVR-live')).toHaveTextContent('APPROVED');
    await waitFor(() => expect(screen.getByTestId('gate-verdict')).toHaveTextContent('BLOCKED'));
    expect(screen.getByTestId('gate-applied')).toHaveTextContent('Active waivers covering waived steps: WVR-live (other blockers remain)');
    expect(screen.getByTestId('gate-applied')).not.toHaveTextContent('WVR-old');
  });
  it('Adopt Latest SOP records the adoption, turns the SOP check to PASS and refreshes readiness and the gate', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    expect(screen.getByTestId('layer-SOP')).not.toHaveClass('layer-PASS');
    const gateBefore = calls.filter((c) => c === 'checkWorkflowGate').length;
    const readinessBefore = calls.filter((c) => c === 'runReadinessCheck').length;
    await user.click(screen.getByRole('button', { name: 'Adopt Latest SOP (v2.1)' }));
    await waitFor(() => expect(screen.getByTestId('layer-SOP')).toHaveClass('layer-PASS'));
    expect(calls).toContain('acknowledgeLatestSop');
    expect(calls.filter((c) => c === 'runReadinessCheck').length).toBeGreaterThan(readinessBefore);
    await waitFor(() => expect(calls.filter((c) => c === 'checkWorkflowGate').length).toBeGreaterThan(gateBefore));
    expect(screen.queryByRole('button', { name: /Adopt Latest SOP/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('sop-badge')).toHaveClass('ok');
    expect(screen.getByTestId('sop-badge').textContent).toMatch(/v2\.1/);
    expect(document.body.textContent).not.toMatch(/vv\d/i);
    // C4 is untouched: open steps still block the transition.
    expect(screen.getByTestId('gate-verdict')).toHaveTextContent('BLOCKED');
    expect(screen.getByTestId('readiness-badge')).not.toHaveTextContent('PASS');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('shows readable step names next to the step id badges in the checklist and the waiver dropdown', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    const items = within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('C1');
    expect(items[0]).toHaveTextContent('Confirm skid ID');
    expect(screen.getByRole('option', { name: 'C2 \u00b7 Record jacket-water temperature' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Nuclear' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'N1 \u00b7 Confirm bench ID & session' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Explosives' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'E3 \u00b7 Record ambient temperature' })).toBeInTheDocument());
  });
  it('Load All-Green Baseline shows 4 PASS layers and an ALLOWED gate', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Load All-Green Baseline' }));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    const svg = screen.getByRole('img', { name: /Safety barrier diagram/ });
    for (const name of ['Equipment & Calibration', 'SOP Revision Match', 'Drift Trend', 'Linked Evidence (TWG)']) {
      expect(within(svg).getByText(`${name}: PASS`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('adopt-sop')).not.toBeInTheDocument();
  });

  it('Sensor Spike (96.5) adds a red Today (Live) over-limit bar to Peak Sensor vs. Safe Limit and explains what changed', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: /Sensor Spike \(96\.5\)/ }));
    const live = await screen.findByTestId('live-sensor');
    expect(live).toHaveTextContent('Today (Live)');
    expect(live).toHaveTextContent('OVER LIMIT');
    expect(live).toHaveTextContent('96.5 / 28 (345% \u2014 OVER LIMIT)');
    expect(within(screen.getByRole('list', { name: 'Activity log' })).getByText(/reading jumped to 96\.5 \(safe limit: 28\)/)).toBeInTheDocument();
    // The spike alone must not fabricate a late sign-off.
    expect(screen.getByTestId('live-lateness')).toHaveTextContent('0');
  });
  it('Clean baseline -> Sensor Spike (96.5) -> HOLD with a breach hint -> Re-verify C1 with 22.5 returns the Readiness Check to PASS', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Load All-Green Baseline' }));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    await user.click(screen.getByRole('button', { name: /Sensor Spike \(96\.5\)/ }));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('HOLD'));
    expect(screen.getByTestId('layer-DRIFT')).toHaveClass('layer-FAIL');
    expect(screen.getByText('Re-verify the over-limit step in the Shift Checklist below to clear this breach.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear Drift Hold' })).not.toBeInTheDocument();
    const c1 = within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem')[0]!;
    expect(c1).toHaveTextContent('OVER LIMIT');
    const gateBefore = calls.filter((c) => c === 'checkWorkflowGate').length;
    await user.click(within(c1).getByRole('button', { name: 'Re-verify step C1' }));
    await user.type(within(c1).getByLabelText('Operator ID'), 'op-1');
    await user.type(within(c1).getByLabelText('Sensor reading (optional)'), '22.5');
    await user.click(within(c1).getByRole('button', { name: 'Log Re-verification' }));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    expect(screen.getByTestId('layer-DRIFT')).toHaveClass('layer-PASS');
    expect(c1).not.toHaveTextContent('OVER LIMIT');
    await waitFor(() => expect(calls.filter((c) => c === 'checkWorkflowGate').length).toBeGreaterThan(gateBefore));
    expect(screen.queryByText(/Re-verify the over-limit step/)).not.toBeInTheDocument();
  });
  it('Chemical preset -> Adopt Latest SOP -> Clear Drift Hold turns all 4 Swiss Cheese layers to PASS', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: /Adopt Latest SOP/ }));
    await waitFor(() => expect(screen.getByTestId('layer-SOP')).toHaveClass('layer-PASS'));
    expect(screen.getByTestId('layer-DRIFT')).not.toHaveClass('layer-PASS');
    // Clearing a drift hold needs the Safety Officer role (matching waiver approval): pick it in the Active Role bar.
    await user.click(screen.getByRole('button', { name: 'Safety Officer Approver' }));
    await user.type(screen.getByLabelText('Supervisor sign-off reason'), 'short');
    await user.click(screen.getByRole('button', { name: 'Clear Drift Hold' }));
    expect(await screen.findByText('Reason must be at least 10 characters.')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Supervisor sign-off reason'));
    await user.type(screen.getByLabelText('Supervisor sign-off reason'), 'Trend reviewed with the shift lead');
    await user.click(screen.getByRole('button', { name: 'Clear Drift Hold' }));
    await waitFor(() => expect(screen.getByTestId('layer-DRIFT')).toHaveClass('layer-PASS'));
    expect(calls).toContain('acknowledgeDriftHold');
    for (const code of ['ASSET', 'SOP', 'DRIFT', 'TWG']) {
      expect(screen.getByTestId(`layer-${code}`)).toHaveClass('layer-PASS');
    }
    expect(screen.getByText(/Drift reviewed & cleared by safety-officer-1: Trend reviewed with the shift lead/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear Drift Hold' })).not.toBeInTheDocument();
  });  it('names the deployed Rovo agent SafeRange Shift Reporter', async () => {
    render(<App />);
    await ready();
    expect(screen.getByRole('heading', { name: 'Ask SafeRange (Rovo)' }).closest('section')).toHaveTextContent('SafeRange Shift Reporter');
    expect(document.body.textContent).not.toContain('Safety Advisor');
  });
});

const EXAMPLE_JSON = JSON.stringify({
  facilityName: 'Riverside Boiler House',
  batchName: 'Night Boiler Round 12',
  assetId: 'BOILER-03',
  assetName: 'Boiler 3',
  sensorName: 'Steam pressure (bar)',
  sensorUpperLimit: 12,
  sopId: 'SOP-BOILER-01',
  sopTitle: 'Boiler Round Checks',
  sopVersionUsed: 'v1.0',
  sopLatestVersion: 'v1.0',
  baselineMode: 'CLEAN',
  steps: [
    { stepId: 'S1', title: 'Check water level glass', dueOffsetMinutes: 30 },
    { stepId: 'S2', title: 'Record steam pressure', dueOffsetMinutes: 90 },
  ],
});
const active = () => screen.getByTestId('active-batch');

describe('P8A active role bar', () => {
  it('shows one Active Role bar under the header; Line Operator is blocked from clearing a drift hold (ROLE_REQUIRED), Safety Officer clears it to PASS', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    const bar = screen.getByTestId('active-role-bar');
    expect(bar).toHaveTextContent('Active Role');
    expect(screen.getByRole('button', { name: 'Line Operator', pressed: true })).toBeInTheDocument();
    expect(screen.getAllByRole('group', { name: 'Demo actor' })).toHaveLength(1);
    expect(screen.getByTestId('active-role-label')).toHaveTextContent('Acting as Line Operator');
    await user.click(screen.getByRole('button', { name: /Adopt Latest SOP/ }));
    await waitFor(() => expect(screen.getByTestId('layer-SOP')).toHaveClass('layer-PASS'));

    expect(screen.getByTestId('drift-role-needed')).toHaveTextContent('Requires Safety Officer role');
    await user.type(screen.getByLabelText('Supervisor sign-off reason'), 'Trend reviewed with the shift lead');
    await user.click(screen.getByRole('button', { name: 'Clear Drift Hold' }));
    expect(await screen.findByText(/Safety Officer required: .* to clear a drift hold\./)).toBeInTheDocument();
    expect(screen.getByTestId('layer-DRIFT')).not.toHaveClass('layer-PASS');
    expect(calls).toContain('acknowledgeDriftHold');

    await user.click(within(screen.getByTestId('drift-role-needed')).getByRole('button', { name: 'Switch to Safety Officer' }));
    expect(screen.getByRole('button', { name: 'Safety Officer Approver', pressed: true })).toBeInTheDocument();
    expect(screen.getByTestId('active-role-label')).toHaveTextContent('Acting as Safety Officer');
    expect(screen.queryByTestId('drift-role-needed')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear Drift Hold' }));
    await waitFor(() => expect(screen.getByTestId('layer-DRIFT')).toHaveClass('layer-PASS'));
    expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS');
    // The waiver panel follows the same actor.
    expect(screen.getByText('Requesting as Safety Officer')).toBeInTheDocument();
    // The only console.error line is the real C8 audit log of the ROLE_REQUIRED rejection.
    const logged = (errorSpy.mock.calls as unknown[][]).map((c) => JSON.parse(String(c[0])) as { component: string; meta: { code: string } });
    expect(logged.map((l) => [l.component, l.meta.code])).toEqual([['C8', 'ROLE_REQUIRED']]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Live Jira Identity sends actorMode LIVE_JIRA with the drift review and never trusts client roles', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    spyBridge({
      getCurrentActor: () => Promise.resolve({ accountId: 'acc-live-9', displayName: 'Ada Live', groups: ['safety-officers'], isSafetyOfficer: true }),
      acknowledgeDriftHold: (payload) => {
        sent.push(payload as Record<string, unknown>);
        return bridge.invoke('runReadinessCheck', { shiftId: 'CHEM-107', assetId: 'CHEM-SKID-01' });
      },
    });
    render(<App />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'Live Jira Identity' }));
    await waitFor(() => expect(screen.getByTestId('live-identity')).toHaveTextContent('Ada Live'));
    expect(screen.queryByTestId('drift-role-needed')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Supervisor sign-off reason'), 'Trend reviewed with the shift lead');
    await user.click(screen.getByRole('button', { name: 'Clear Drift Hold' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ actorMode: 'LIVE_JIRA', reviewerId: 'acc-live-9', reviewerRoles: [] });
  });
});

describe('P8A custom data onboarding', () => {
  const openModal = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: '+ Add Your Data' }));
    return screen.findByRole('dialog', { name: 'Add Your Data' });
  };

  it('Guided Setup: suggests an Asset ID, validates, saves, shows custom step titles, survives Chemical and Custom round trips with zero console noise', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    const dialog = await openModal(user);

    // Asset ID follows the equipment name until edited by hand.
    await user.type(within(dialog).getByLabelText('Equipment name'), 'Boiler 3');
    expect(within(dialog).getByLabelText('Asset ID')).toHaveValue('BOILER-03');

    // Empty form: instant, readable feedback and no resolver call.
    await user.click(within(dialog).getByRole('button', { name: 'Save and Load My Plant' }));
    expect(await within(dialog).findByRole('alert', { name: 'Fix these fields' })).toHaveTextContent('facilityName');
    expect(calls).not.toContain('saveCustomScenario');

    await user.click(within(dialog).getByRole('button', { name: 'Fill Example (Cold Storage Ammonia Plant)' }));
    expect(within(dialog).getByLabelText('Asset ID')).toHaveValue('AMM-COMP-02');
    expect(within(dialog).getByRole('list', { name: 'Checklist steps' }).querySelectorAll('li')).toHaveLength(3);
    await user.click(within(dialog).getByRole('button', { name: '+ Add Step' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove step 4' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save and Load My Plant' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(active()).toHaveTextContent('Freezer Hall Evening Shift'));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    expect(screen.getByRole('button', { name: 'Custom', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chemical', pressed: false })).toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[1]).toHaveTextContent('S2');
    expect(items[1]).toHaveTextContent('Record discharge pressure');
    expect(screen.getByRole('option', { name: 'S3 \u00b7 Walk down ammonia leak detectors' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Chemical' }));
    await waitFor(() => expect(active()).toHaveTextContent('Water Distillation Trainer Run 107'));
    expect(screen.getByRole('button', { name: 'Custom', pressed: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chemical', pressed: true })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Walk down ammonia/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await waitFor(() => expect(active()).toHaveTextContent('Freezer Hall Evening Shift'));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    expect(calls).toContain('loadCustomScenario');
    expect(screen.getByRole('option', { name: 'S3 \u00b7 Walk down ammonia leak detectors' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('gate-verdict')).toHaveTextContent('BLOCKED'));
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('shows "Shift Transition Gate" without developer jargon and the Four-Eyes hint only for the Safety Officer', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    expect(screen.getByText('Shift Transition Gate')).toBeInTheDocument();
    expect(screen.queryByText(/\(C4\)/)).not.toBeInTheDocument();
    expect(screen.getByText(/Unlocks once every required checklist step is signed off or covered by an active waiver/)).toBeInTheDocument();
    expect(screen.queryByTestId('four-eyes-hint')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Safety Officer Approver' }));
    expect(screen.getByTestId('four-eyes-hint')).toHaveTextContent('Four-eyes rule: a Safety Officer cannot approve their own waiver. Switch to Line Operator to simulate an operator request.');
  });

  it('the Sensor Spike card shows the dynamic value for a high-limit custom plant (limit 250 -> 312.5)', async () => {
    const user = userEvent.setup();
    render(<App />);
    await ready();
    const dialog = await openModal(user);
    await user.click(within(dialog).getByRole('button', { name: 'Fill Example (Cold Storage Ammonia Plant)' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save and Load My Plant' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const card = await screen.findByRole('button', { name: /Sensor Spike \(312\.5\)/ });
    expect(screen.queryByRole('button', { name: /Sensor Spike \(96\.5\)/ })).not.toBeInTheDocument();
    await user.click(card);
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('HOLD'));
    expect(screen.getByTestId('layer-DRIFT')).toHaveClass('layer-FAIL');
  });

  it('header shows only + Add Your Data before a custom plant is saved, then Custom plus Edit Custom (prefilled)', async () => {
    const user = userEvent.setup();
    spyBridge();
    render(<App />);
    await ready();
    expect(screen.queryByRole('button', { name: 'Custom' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Custom' })).not.toBeInTheDocument();
    const dialog = await openModal(user);
    await user.click(within(dialog).getByRole('button', { name: 'Fill Example (Cold Storage Ammonia Plant)' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save and Load My Plant' }));
    await waitFor(() => expect(active()).toHaveTextContent('Freezer Hall Evening Shift'));
    expect(screen.getByRole('button', { name: 'Custom', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Custom' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Add Your Data' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit Custom' }));
    const edit = await screen.findByRole('dialog', { name: 'Add Your Data' });
    expect(within(edit).getByLabelText('Facility name')).toHaveValue('Cold Storage Ammonia Plant');
    expect(within(edit).getByLabelText('Asset ID')).toHaveValue('AMM-COMP-02');
  });
  it('Import JSON: shows the Rovo prompt helpers, live validation and a preview, then loads the plant', async () => {
    const user = userEvent.setup();
    spyBridge();
    render(<App />);
    await ready();
    const dialog = await openModal(user);
    await user.click(within(dialog).getByRole('tab', { name: 'Import JSON (Drafted with Rovo)' }));
    expect(within(dialog).getByRole('button', { name: 'Copy Rovo Setup Prompt' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Open Rovo' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Load Into SafeRange' })).toBeDisabled();

    const box = within(dialog).getByLabelText('Setup JSON');
    fireEvent.change(box, { target: { value: '{ not json' } });
    expect(await within(dialog).findByText(/not valid JSON/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Load Into SafeRange' })).toBeDisabled();

    fireEvent.change(box, { target: { value: JSON.stringify({ ...JSON.parse(EXAMPLE_JSON), assetId: 'boiler 3', sensorUpperLimit: 0 }) } });
    expect(await within(dialog).findByRole('alert', { name: 'Fix these fields' })).toHaveTextContent('assetId');
    expect(within(dialog).getByRole('alert', { name: 'Fix these fields' })).toHaveTextContent('sensorUpperLimit');
    expect(within(dialog).getByRole('button', { name: 'Load Into SafeRange' })).toBeDisabled();

    fireEvent.change(box, { target: { value: EXAMPLE_JSON } });
    const preview = await within(dialog).findByTestId('custom-preview');
    expect(preview).toHaveTextContent('Riverside Boiler House');
    expect(preview).toHaveTextContent('Steam pressure (bar), safe limit 12');
    expect(preview).toHaveTextContent('S2 Record steam pressure (+90 min)');
    await user.click(within(dialog).getByRole('button', { name: 'Load Into SafeRange' }));

    await waitFor(() => expect(active()).toHaveTextContent('Night Boiler Round 12'));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    const items = within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Check water level glass');
    expect(document.body.textContent).not.toMatch(/AI clearance/i);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('shows a friendly error and keeps the modal open when the backend rejects the data', async () => {
    const user = userEvent.setup();
    spyBridge();
    render(<App />);
    await ready();
    const dialog = await openModal(user);
    await user.click(within(dialog).getByRole('button', { name: 'Fill Example (Cold Storage Ammonia Plant)' }));
    const id = within(dialog).getByLabelText('Asset ID');
    await user.clear(id);
    await user.type(id, 'chem-skid-01');
    await user.click(within(dialog).getByRole('button', { name: 'Save and Load My Plant' }));
    expect(await within(dialog).findByTestId('custom-server-error')).toHaveTextContent('Asset ID is reserved');
    expect(screen.getByRole('dialog', { name: 'Add Your Data' })).toBeInTheDocument();
    expect(active()).toHaveTextContent('Water Distillation Trainer Run 107');
  });
});
describe('P8B Rovo staged draft', () => {
  const FLAT = { facilityName: 'Riverside Boiler House', assetName: 'Boiler 3', assetId: 'boiler 3', sensorName: 'Steam pressure (bar)', sensorUpperLimit: 12, sopId: 'sop-boiler-01', sopTitle: 'Boiler Round Checks', step1Title: 'Check water level glass', step2Title: 'Record steam pressure', step3Title: 'Inspect burner flame' };

  it('shows the review card on load, Approve & Load activates the plant and clears the card', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    await mockStageDraft(FLAT);
    render(<App />);
    await ready();
    const card = await screen.findByTestId('staged-draft');
    expect(within(card).getByRole('heading', { name: 'Rovo Draft Ready for Review' })).toBeInTheDocument();
    expect(card).toHaveTextContent('Riverside Boiler House');
    expect(card).toHaveTextContent('BOILER-3');
    expect(card).toHaveTextContent('SOP-BOILER-01');
    expect(card).toHaveTextContent('12');
    expect(card).toHaveTextContent('Inspect burner flame');
    expect(active()).toHaveTextContent('Water Distillation Trainer Run 107');
    await user.click(within(card).getByRole('button', { name: 'Approve & Load Into Control Room' }));
    await waitFor(() => expect(active()).toHaveTextContent('Riverside Boiler House Shift 01'));
    await waitFor(() => expect(screen.getByTestId('readiness-badge')).toHaveTextContent('PASS'));
    expect(screen.queryByTestId('staged-draft')).not.toBeInTheDocument();
    expect(calls).toContain('saveCustomScenario');
    expect(screen.getByRole('button', { name: 'Custom', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Custom' })).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem')[0]).toHaveTextContent('Check water level glass');
    await waitFor(() => expect(screen.getByTestId('gate-verdict')).toHaveTextContent('BLOCKED'));
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Check for Rovo Draft in the Rovo panel surfaces a draft staged after load, and Dismiss Draft removes it without touching the active plant', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    expect(screen.queryByTestId('staged-draft')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check for Rovo Draft' }));
    expect(await screen.findByText(/No Rovo draft found yet/)).toBeInTheDocument();
    await mockStageDraft(FLAT);
    await user.click(screen.getByRole('button', { name: 'Check for Rovo Draft' }));
    const card = await screen.findByTestId('staged-draft');
    expect(card).toHaveTextContent('Riverside Boiler House');
    await user.click(within(card).getByRole('button', { name: 'Dismiss Draft' }));
    await waitFor(() => expect(screen.queryByTestId('staged-draft')).not.toBeInTheDocument());
    expect(calls).toContain('dismissStagedDraft');
    expect(active()).toHaveTextContent('Water Distillation Trainer Run 107');
    await user.click(screen.getByRole('button', { name: 'Check for Rovo Draft' }));
    expect(await screen.findAllByText(/No Rovo draft found yet/)).not.toHaveLength(0);
    expect(screen.queryByTestId('staged-draft')).not.toBeInTheDocument();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Review / Edit in Form opens the modal pre-populated, and the modal Rovo tab can check for a draft', async () => {
    const user = userEvent.setup();
    spyBridge();
    await mockStageDraft(FLAT);
    render(<App />);
    await ready();
    await user.click(within(await screen.findByTestId('staged-draft')).getByRole('button', { name: 'Review / Edit in Form' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add Your Data' });
    expect(within(dialog).getByLabelText('Facility name')).toHaveValue('Riverside Boiler House');
    expect(within(dialog).getByLabelText('Asset ID')).toHaveValue('BOILER-3');
    expect(within(dialog).getByLabelText('Step 3 title')).toHaveValue('Inspect burner flame');
    await user.click(within(dialog).getByRole('tab', { name: 'Import JSON (Drafted with Rovo)' }));
    await user.click(within(dialog).getByRole('button', { name: 'Check for Rovo Draft' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByTestId('staged-draft')).toBeInTheDocument();
  });
});
describe('P8.2 crash regression', () => {
  const MALFORMED: unknown[] = [undefined, {}, { draft: null }, { draft: {} }, { draft: { steps: 'x' } }, 'junk', 42];

  it.each(MALFORMED.map((v, i) => [i, v] as const))('malformed getStagedDraft response #%i never crashes or shows the banner', async (_i, bad) => {
    const user = userEvent.setup();
    spyBridge({ getStagedDraft: () => Promise.resolve(bad) });
    render(<App />);
    await ready();
    fireEvent.focus(window);
    fireEvent(window, new Event('focus'));
    await user.click(screen.getByRole('button', { name: 'Chemical' }));
    await ready();
    expect(screen.queryByTestId('staged-draft')).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
  });

  it('window focus never calls getStagedDraft', async () => {
    const calls = spyBridge();
    render(<App />);
    await ready();
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('focus'));
    expect(calls).not.toContain('getStagedDraft');
  });

  it('a malformed stagedDraft already inside the dashboard state does not crash rendering', async () => {
    const real = bridge.invoke;
    vi.spyOn(bridge, 'invoke').mockImplementation(((name: ResolverName, payload?: unknown) =>
      name === 'getDashboardState'
        ? real(name, payload as never).then((s) => ({ ...s, stagedDraft: { draft: null } }))
        : real(name, payload as never)) as typeof bridge.invoke);
    render(<App />);
    await ready();
    expect(screen.queryByTestId('staged-draft')).not.toBeInTheDocument();
  });

  it('rapid clicks on Chemical and Custom plants never unmount the app', async () => {
    const user = userEvent.setup();
    spyBridge();
    render(<App />);
    await ready();
    for (let i = 0; i < 4; i += 1) {
      await user.click(screen.getByRole('button', { name: 'Chemical' }));
      const custom = screen.queryByRole('button', { name: 'Custom' });
      if (custom) await user.click(custom);
      await user.click(screen.getByRole('button', { name: 'Run Readiness Check' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Chemical' }));
    fireEvent.click(screen.getByRole('button', { name: 'Chemical' }));
    await screen.findByRole('list', { name: 'Shift checklist' });
    expect(screen.queryByTestId('error-boundary')).not.toBeInTheDocument();
  });

  it('ErrorBoundary shows the error message and a Reload button instead of a blank screen', () => {
    const Boom = (): never => {
      throw new Error('kaboom: draft.steps is undefined');
    };
    render(<ErrorBoundary><Boom /></ErrorBoundary>);
    expect(screen.getByTestId('error-boundary')).toBeInTheDocument();
    expect(screen.getByTestId('error-boundary-message')).toHaveTextContent('kaboom: draft.steps is undefined');
    expect(screen.getByRole('button', { name: 'Reload Control Room' })).toBeInTheDocument();
  });

  it('ErrorBoundary renders children when nothing throws', () => {
    render(<ErrorBoundary><p>fine</p></ErrorBoundary>);
    expect(screen.getByText('fine')).toBeInTheDocument();
    expect(screen.queryByTestId('error-boundary')).not.toBeInTheDocument();
  });
});// Resets the module registry, so it runs last: the mock bridge state of earlier tests is no longer needed.
// Placed before the openRovoAgent test: that test calls vi.resetModules(), after which the app talks to a different mockBridge instance than this file imports.
describe('P8.2 Rovo field observation: equipment hold', () => {
  it('an OUT_OF_SERVICE Equipment breach shows Verify Equipment Ready, blocks Line Operator, and heals to PASS for the Safety Officer', async () => {
    const user = userEvent.setup();
    const calls = spyBridge();
    render(<App />);
    await ready();
    await mockLogObservation({ observationType: 'EQUIPMENT_HOLD', note: 'Pump seal leaking, taken offline' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Readiness Check' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Run Readiness Check' }));
    await waitFor(() => expect(screen.getByTestId('layer-ASSET')).toHaveClass('layer-FAIL'));
    expect(screen.getByTestId('readiness-badge')).toHaveTextContent('HOLD');
    expect(screen.getByTestId('equipment-role-needed')).toHaveTextContent('Requires Safety Officer role');
    await user.type(screen.getByLabelText('Equipment verification reason'), 'Seal replaced and pressure tested');
    await user.click(screen.getByRole('button', { name: 'Verify Equipment Ready' }));
    expect(await screen.findByText(/Safety Officer required: .* to verify equipment ready\./)).toBeInTheDocument();
    expect(screen.getByTestId('layer-ASSET')).toHaveClass('layer-FAIL');
    expect(calls).toContain('clearEquipmentHold');

    await user.click(within(screen.getByTestId('equipment-role-needed')).getByRole('button', { name: 'Switch to Safety Officer' }));
    expect(screen.queryByTestId('equipment-role-needed')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Verify Equipment Ready' }));
    await waitFor(() => expect(screen.getByTestId('layer-ASSET')).toHaveClass('layer-PASS'));
    expect(screen.queryByRole('button', { name: 'Verify Equipment Ready' })).not.toBeInTheDocument();
    const logged = (errorSpy.mock.calls as unknown[][]).map((c) => JSON.parse(String(c[0])) as { component: string; meta: { code: string } });
    expect(logged.map((l) => [l.component, l.meta.code])).toEqual([['C8', 'ROLE_REQUIRED']]);
  });
});

describe('openRovoAgent (live bridge)', () => {
  it('openRovoAgent opens the SafeRange agent with no prompt field', async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    vi.resetModules();
    vi.stubEnv('VITE_MOCK_MODE', 'false');
    vi.doMock('@forge/bridge', () => ({ rovo: { isEnabled: () => Promise.resolve(true), open } }));
    const live = await import('../src/bridge');
    await expect(live.openRovoAgent()).resolves.toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    const arg = open.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg).toEqual({ type: 'forge', agentName: 'SafeRange Shift Reporter', agentKey: 'saferange-safety-advisor' });
    expect('prompt' in arg).toBe(false);
    vi.doUnmock('@forge/bridge');
    vi.unstubAllEnvs();
    vi.resetModules();
  });
});

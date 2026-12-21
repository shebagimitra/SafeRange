import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../src/bridge';
import { App } from '../src/App';
import { resetMock } from '../src/mockBridge';
import type { PresetId, ResolverName } from '../src/types';

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

// What each seed's active shift looks like on screen: preset id -> batch name, shift id, linked asset id.
const PRESETS: { id: PresetId; batch: string; shiftId: string; assetId: string }[] = [
  { id: 'chemical', batch: 'Water Distillation Trainer Run 107', shiftId: 'CHEM-107', assetId: 'CHEM-SKID-01' },
  { id: 'nuclear', batch: 'Secondary-Side Training Bench Session 207', shiftId: 'NUC-207', assetId: 'NUC-BENCH-01' },
  { id: 'explosives', batch: 'Inert Sample Handover Exercise 307', shiftId: 'ENG-307', assetId: 'ENG-CAB-01' },
];

beforeEach(() => {
  resetMock();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // The real handlers emit JSON info lines through console.log; silence them to keep test output readable.
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('dashboard (mock mode)', () => {
  it('renders the chemical seed, runs the readiness check, shows HOLD + evidence, with no console errors', async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
    expect(screen.getAllByText(/Water Distillation Trainer Run 107/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Water Distillation Trainer 01/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Demo Preset Switcher' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Judge Sandbox' })).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(7);
    await user.click(screen.getByRole('button', { name: 'Run Readiness Check' }));
    expect(await screen.findByTestId('readiness-badge')).toHaveTextContent('HOLD');
    expect(within(screen.getByRole('list', { name: 'Evidence' })).getAllByRole('listitem')).toHaveLength(4);
    expect(within(screen.getByRole('list', { name: 'TWG links' })).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/AI clearance/i);
    await user.click(screen.getByRole('button', { name: 'Sensor spike (96.5)' }));
    expect(await screen.findByText(/SENSOR_SPIKE on CHEM-107/)).toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Late sign-off button succeeds cleanly (no banner, no console errors/warnings)', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('list', { name: 'Shift checklist' });
    await user.click(screen.getByRole('button', { name: 'Late sign-off (+45 min)' }));
    expect(await screen.findByText(/LATE_SIGN_OFF on CHEM-107/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
  it('switches chemical -> nuclear -> explosives -> chemical, each with its own shift and a HOLD readiness check', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('list', { name: 'Shift checklist' });
    expect(screen.getByRole('button', { name: 'chemical', pressed: true })).toBeInTheDocument();
    for (const preset of [...PRESETS.slice(1), PRESETS[0]!]) {
      await user.click(screen.getByRole('button', { name: preset.id }));
      expect(await screen.findByRole('button', { name: preset.id, pressed: true })).toBeInTheDocument();
      await waitFor(() => expect(screen.getAllByText(new RegExp(preset.batch)).length).toBeGreaterThan(0));
      expect(screen.getByText(new RegExp(preset.shiftId))).toBeInTheDocument();
      expect(within(screen.getByRole('list', { name: 'Equipment' })).getAllByRole('listitem')).toHaveLength(3);
      expect(within(screen.getByRole('list', { name: 'Shift checklist' })).getAllByRole('listitem')).toHaveLength(4);
      expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(7);
      expect(screen.getByText('No readiness result yet for this state.')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Run Readiness Check' }));
      expect(await screen.findByTestId('readiness-badge')).toHaveTextContent('HOLD');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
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

  it('shows a loud error banner when a resolver rejects', async () => {
    const user = userEvent.setup();
    const real = bridge.invoke;
    vi.spyOn(bridge, 'invoke').mockImplementation(((name: ResolverName, payload?: unknown) => {
      if (name === 'loadDemoPreset') return Promise.reject(new Error('seed store offline'));
      return real(name, payload as never);
    }) as typeof bridge.invoke);
    render(<App />);
    await screen.findByRole('list', { name: 'Shift checklist' });
    await user.click(screen.getByRole('button', { name: 'nuclear' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/seed store offline/);
    expect(screen.getByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
  });

  it('shows a banner (not a blank screen) when the initial load rejects', async () => {
    vi.spyOn(bridge, 'invoke').mockRejectedValue(new Error('bridge down'));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('bridge down'));
  });

  it('recovers from a fresh Forge site (PRESET_NOT_FOUND) by initializing storage via a preset button', async () => {
    const user = userEvent.setup();
    const real = bridge.invoke;
    vi.spyOn(bridge, 'invoke').mockImplementation(((name: ResolverName, payload?: unknown) => {
      if (name === 'getDashboardState') return Promise.reject(new Error('[C8:load-preset] PRESET_NOT_FOUND'));
      return real(name, payload as never);
    }) as typeof bridge.invoke);
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/PRESET_NOT_FOUND/);
    expect(screen.getByText(/Select an industry preset above to initialize Forge Storage/)).toBeInTheDocument();
    for (const preset of PRESETS) {
      expect(screen.getByRole('button', { name: preset.id })).toBeEnabled();
    }
    expect(screen.queryByRole('list', { name: 'Shift checklist' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'nuclear' }));
    expect(await screen.findByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'nuclear', pressed: true })).toBeInTheDocument();
    expect(screen.getAllByText(/Secondary-Side Training Bench Session 207/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Select an industry preset above/)).not.toBeInTheDocument();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });});

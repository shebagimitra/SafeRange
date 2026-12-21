import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../src/bridge';
import { App } from '../src/App';
import { resetMock } from '../src/mockBridge';

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetMock();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('dashboard (mock mode)', () => {
  it('renders fixture data, runs the readiness check, shows HOLD + evidence, with no console errors', async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
    expect(screen.getAllByText(/FIXTURE:Batch #403/).length).toBeGreaterThan(0);
    expect(screen.getByText(/FIXTURE:Reactor B/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Demo Preset Switcher' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Judge Sandbox' })).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(7);

    await user.click(screen.getByRole('button', { name: 'Run Readiness Check' }));
    expect(await screen.findByTestId('readiness-badge')).toHaveTextContent('HOLD');
    expect(within(screen.getByRole('list', { name: 'Evidence' })).getAllByRole('listitem')).toHaveLength(4);
    expect(within(screen.getByRole('list', { name: 'TWG links' })).getAllByRole('listitem')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/AI clearance/i);

    await user.click(screen.getByRole('button', { name: 'Late sign-off (+45 min)' }));
    expect(await screen.findByText(/LATE_SIGN_OFF on/)).toBeInTheDocument();

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('shows a loud error banner when a resolver rejects', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('list', { name: 'Shift checklist' });
    await user.click(screen.getByRole('button', { name: 'nuclear' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/mock mode only ships/);
    expect(screen.getByRole('list', { name: 'Shift checklist' })).toBeInTheDocument();
  });

  it('shows a banner (not a blank screen) when the initial load rejects', async () => {
    vi.spyOn(bridge, 'invoke').mockRejectedValue(new Error('bridge down'));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('bridge down'));
  });
});

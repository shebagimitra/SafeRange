import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}
interface BoundaryState {
  error: Error | null;
}

/** Catches render errors so the Control Room never silently unmounts to a blank screen. */
export class ErrorBoundary extends Component<Props, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('SafeRange Control Room render error:', error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return (
      <div className="app">
        <main className="content">
          <section role="alert" className="draft-card" data-testid="error-boundary">
            <h2>SafeRange Control Room hit an error</h2>
            <p className="muted small">The screen stopped rendering. No safety decision was made or changed.</p>
            <pre data-testid="error-boundary-message" style={{ whiteSpace: 'pre-wrap' }}>{error.message}</pre>
            <div className="draft-actions">
              <button className="btn-primary" onClick={() => window.location.reload()}>Reload Control Room</button>
            </div>
          </section>
        </main>
      </div>
    );
  }
}

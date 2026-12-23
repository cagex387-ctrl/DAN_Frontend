import { Component } from 'react';
import { reportClientError } from '../lib/api';

export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    reportClientError(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page-loading" style={{ flexDirection: 'column', gap: '1rem', textAlign: 'center', padding: '2rem' }}>
        <h2>Something went wrong</h2>
        <p style={{ color: 'var(--text-secondary)' }}>The error has been logged. Reload to continue.</p>
        <button className="btn" onClick={() => location.reload()}>Reload</button>
      </div>
    );
  }
}

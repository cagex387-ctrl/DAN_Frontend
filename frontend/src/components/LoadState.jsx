import { Component } from 'react';
import Icon from './Icon';
import { reportClientError } from '../lib/api';

/** Placeholder table rows while a list loads (instead of dimming the old content). */
export function SkeletonRows({ rows = 6, cols = 4 }) {
  return Array.from({ length: rows }, (_, r) => (
    <tr key={r} className="skeleton-row" aria-hidden="true">
      {Array.from({ length: cols }, (_, c) => <td key={c}><span className="skeleton" style={{ width: `${55 + ((r * 7 + c * 13) % 40)}%` }} /></td>)}
    </tr>
  ));
}

/** A block of grey bars for a card that is loading. */
export function SkeletonBlock({ lines = 3 }) {
  return (
    <div aria-busy="true" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => <span key={i} className="skeleton block" style={{ width: `${90 - i * 18}%` }} />)}
    </div>
  );
}

/** "Couldn't load X" with a Retry button. */
export function LoadError({ message, onRetry, what = 'this' }) {
  return (
    <div className="alert alert-error load-error" role="alert">
      <Icon name="alert" size={16} />
      <span style={{ flex: 1 }}>Couldn&apos;t load {what}. {message}</span>
      {onRetry && <button type="button" className="btn btn-secondary" onClick={onRetry}><Icon name="refresh" size={14} />Retry</button>}
    </div>
  );
}

/** Keeps one broken panel from taking the whole screen down. */
export class PanelBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { reportClientError(error); }
  componentDidUpdate(prev) { if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null }); }
  render() {
    if (!this.state.error) return this.props.children;
    return <LoadError what="this section" message="It crashed and the error was logged." onRetry={() => this.setState({ error: null })} />;
  }
}

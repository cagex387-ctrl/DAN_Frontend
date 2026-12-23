import { useState } from 'react';
import Icon from '../Icon';

/** The login details of a new (or reset) account, shown once so the admin can hand them over. */
export default function CredentialsCard({ creds, onClose }) {
  const [copied, setCopied] = useState(false);
  const url = window.location.origin;
  const text = [
    `Day & Night Events - your login`,
    '',
    `Open: ${url}`,
    `Username: ${creds.username}`,
    `Password: ${creds.password}`,
    '',
    creds.temporary ? 'This is a temporary password: you will be asked to choose your own the first time you sign in.' : '',
  ].filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n').trim();

  const share = async () => {
    try { await navigator.share({ title: 'Your login', text }); } catch (e) { if (e?.name !== 'AbortError') copy(); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 3000); } catch { /* clipboard blocked */ }
  };

  return (
    <div className="creds-card" role="region" aria-label="Login details to share">
      <div className="creds-head">
        <b>{creds.reset ? 'New password set' : 'Account created'} for {creds.displayName || creds.username}</b>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close and forget the password"><Icon name="x" size={16} /></button>
      </div>
      <dl className="creds-grid">
        <dt>Open</dt><dd>{url}</dd>
        <dt>Username</dt><dd>{creds.username}</dd>
        <dt>Password</dt><dd>{creds.password}</dd>
      </dl>
      <div className="muted" style={{ fontSize: '.8rem', margin: '.4rem 0 .7rem' }}>
        The password is shown only now: it is not stored anywhere you can read it again.
        {creds.temporary && ' They must choose their own the first time they sign in.'}
      </div>
      <div className="wa-actions">
        {typeof navigator.share === 'function' && <button type="button" className="btn" onClick={share}><Icon name="share" size={16} />Share login details</button>}
        <a className="btn btn-secondary" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer"><Icon name="whatsapp" size={16} />WhatsApp</a>
        <button type="button" className="btn btn-secondary" onClick={copy}><Icon name="file" size={16} />{copied ? 'Copied' : 'Copy'}</button>
      </div>
    </div>
  );
}

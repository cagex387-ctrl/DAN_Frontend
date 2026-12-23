import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../lib/api';
import Icon from '../components/Icon';
import Brand from '../components/Brand';
import { useToast } from '../contexts/toastContext';

/**
 * Change password. `forced` is the first screen a person sees after signing in with a temporary password:
 * nothing else in the app is reachable until they choose their own.
 */
export default function AccountView({ forced = false }) {
  const { user, updateUser, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (next.length < 8) return setError('Use at least 8 characters.');
    if (next !== again) return setError('The two new passwords do not match.');
    if (next === current) return setError('Choose a password different from the current one.');
    setBusy(true);
    try {
      const d = await api.post('/api/auth/change-password', { currentPassword: current, newPassword: next });
      updateUser(d.user);
      toast.ok('Password changed.');
      if (!forced) navigate(-1);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className={forced ? 'login-wrap' : 'page'}>
      <div className={forced ? 'login-card' : 'card glass'} style={forced ? undefined : { maxWidth: 460 }}>
        {forced && <div className="login-brand"><Brand className="" /></div>}
        <div className={forced ? 'login-body' : undefined}>
          <h1 className="page-title" style={{ fontSize: '1.3rem', marginBottom: '.4rem' }}>{forced ? 'Choose your own password' : 'Change password'}</h1>
          <p className="muted" style={{ marginBottom: '1rem' }}>
            {forced
              ? <>Welcome, {user?.displayName}. You signed in with a temporary password. Set a new one to continue; only you will know it.</>
              : 'Pick something others cannot guess. You stay signed in on this device.'}
          </p>
          {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}
          <form onSubmit={submit}>
            <label className="label" htmlFor="cp-cur">{forced ? 'Temporary password' : 'Current password'}</label>
            <input id="cp-cur" className="input" type={show ? 'text' : 'password'} value={current} onChange={(e) => setCurrent(e.target.value)} required autoComplete="current-password" autoFocus />
            <label className="label" htmlFor="cp-new">New password (8+ characters)</label>
            <input id="cp-new" className="input" type={show ? 'text' : 'password'} value={next} onChange={(e) => setNext(e.target.value)} required minLength={8} maxLength={72} autoComplete="new-password" />
            <label className="label" htmlFor="cp-again">Repeat the new password</label>
            <input id="cp-again" className="input" type={show ? 'text' : 'password'} value={again} onChange={(e) => setAgain(e.target.value)} required minLength={8} maxLength={72} autoComplete="new-password" />
            <label className="role-pick" style={{ marginBottom: '1rem' }}>
              <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />Show passwords
            </label>
            <button className="btn btn-lg btn-block" disabled={busy}>{busy ? 'Saving…' : 'Save new password'}</button>
          </form>
          {forced && (
            <button type="button" className="btn btn-secondary btn-block" style={{ marginTop: '.6rem' }} onClick={() => { logout(); navigate('/login'); }}>Sign out</button>
          )}
        </div>
      </div>
    </div>
  );
}

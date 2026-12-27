import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { homePath } from '../lib/roles';
import Icon from '../components/Icon';
import Brand from '../components/Brand';
import InstallButton from '../components/InstallButton';
import ThemeToggle from '../components/ThemeToggle';

export default function LoginView() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const { user, login } = useAuth();
  const navigate = useNavigate();

  if (user) return <Navigate to={homePath(user)} replace />;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const loggedInUser = await login(username.trim(), password);
      navigate(homePath(loggedInUser), { replace: true });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <div className="login-theme"><ThemeToggle className="icon-btn" /></div>
      <div className="login-card">
        <div className="login-brand">
          <Brand className="" />
          <p>Gate Scanner · Sign in to continue</p>
        </div>

        <div className="login-body">
        {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}

        <form onSubmit={handleSubmit}>
          <label htmlFor="username" className="label">Username</label>
          <input id="username" className="input" value={username} onChange={(e) => setUsername(e.target.value)}
            required autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} />

          <label htmlFor="password" className="label">Password</label>
          <div className="input-group">
            <input id="password" type={show ? 'text' : 'password'} className="input" value={password}
              onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
            <button type="button" className="input-addon" onClick={() => setShow((s) => !s)} aria-label={show ? 'Hide password' : 'Show password'}>
              <Icon name={show ? 'eyeOff' : 'eye'} />
            </button>
          </div>

          <button type="submit" className="btn btn-lg btn-block" disabled={busy}>
            {busy ? <><span className="spinner" />Signing in…</> : 'Sign in'}
          </button>
          <div style={{ marginTop: '.75rem' }}><InstallButton /></div>
        </form>
        </div>
      </div>
    </div>
  );
}

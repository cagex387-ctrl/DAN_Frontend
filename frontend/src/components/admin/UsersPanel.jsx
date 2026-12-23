import { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '../../lib/api';
import Icon from '../Icon';
import Modal from '../Modal';
import Pager from '../Pager';
import { SkeletonRows, LoadError } from '../LoadState';
import AccessEditor from './AccessEditor';
import { emptyAccess, accessFromUser, accessToBody, accessIsEmpty } from './access';
import { useClubs } from '../../contexts/clubsContext';
import CredentialsCard from './CredentialsCard';
import { useDialog } from '../../hooks/useDialog';
import { useDebounced } from '../../hooks/useDebounced';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/toastContext';
import { isMaster, ROLE_LABELS } from '../../lib/roles';

const LIMIT = 25;
const EMPTY = { username: '', password: '', displayName: '', mustChange: true };

// A readable temporary password: no look-alike characters.
function tempPassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(10));
  return [...bytes].map((n) => abc[n % abc.length]).join('');
}

/**
 * Accounts. One screen, used from both worlds: `world` is 'events' under event Administration and
 * 'clubs' under Club -> Set up -> Staff.
 *
 * The point of `world` is that a person setting up a gate is only shown the people who work gates,
 * and someone setting up a floor only the floor's staff - nobody has to read past roles that have
 * nothing to do with them. The side not being edited is left alone when saving.
 */
export default function UsersPanel({ events = [], world }) {
  const dialog = useDialog();
  const toast = useToast();
  const { user: me } = useAuth();
  const master = isMaster(me);
  const eventName = useMemo(() => Object.fromEntries(events.map((e) => [e.id, e.name])), [events]);

  const [form, setForm] = useState(EMPTY);
  // Accounts are shared by both worlds, so this panel needs both lists to name what it shows.
  const { clubs } = useClubs();
  const clubName = useMemo(() => Object.fromEntries(clubs.map((c) => [c.id, c.name])), [clubs]);
  const [access, setAccess] = useState(() => emptyAccess(events, clubs, world));
  const [busy, setBusy] = useState(false);
  const [creds, setCreds] = useState(null);       // login details to hand over, shown once
  const [editing, setEditing] = useState(null);   // { user, access }

  const [search, setSearch] = useState('');
  const q = useDebounced(search, 300);
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ users: [], total: 0 });
  const [state, setState] = useState({ loading: true, error: '' });

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }));
    try {
      const qs = new URLSearchParams({ page, limit: LIMIT });
      if (q) qs.set('search', q);
      if (world) qs.set('world', world);
      setData(await api.get(`/api/users?${qs}`));
      setState({ loading: false, error: '' });
    } catch (e) {
      setState({ loading: false, error: e.message });
    }
  }, [page, q, world]);
  useEffect(() => { setPage(1); }, [q, world]);
  useEffect(() => { load(); }, [load]);
  // the access form needs a first event once the events have loaded
  useEffect(() => { setAccess((a) => (a.rows.length || a.clubRows?.length || a.isMaster ? a : emptyAccess(events, clubs, world))); }, [events, clubs, world]);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const create = async (e) => {
    e.preventDefault();
    if (accessIsEmpty(access, world)) {
      return toast.error(world === 'clubs' ? 'Give them at least one role at a club.' : 'Give the user at least one role on an event.');
    }
    setBusy(true);
    try {
      const body = { username: form.username, password: form.password, displayName: form.displayName, mustChangePassword: form.mustChange, ...accessToBody(access, world, master) };
      const { user } = await api.post('/api/users', body);
      setCreds({ username: user.username, displayName: user.displayName, password: form.password, temporary: form.mustChange });
      setForm(EMPTY);
      setAccess(emptyAccess(events, clubs, world));
      load();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (u) => {
    const whole = master;
    if (!(await dialog.confirm({
      title: whole ? `Delete "${u.username}"?` : `Remove "${u.username}" from your ${world === 'clubs' ? 'clubs' : 'events'}?`,
      message: whole
        ? 'They are signed out immediately and lose all access.'
        : `They lose access to your ${world === 'clubs' ? 'clubs' : 'events'}. If they work nowhere else, the account is deleted.`,
      confirmLabel: whole ? 'Delete user' : 'Remove', danger: true,
    }))) return;
    try {
      await api.del(`/api/users/${u.id}`);
      toast.ok(whole ? `"${u.username}" deleted.` : `"${u.username}" removed from your ${world === 'clubs' ? 'clubs' : 'events'}.`);
      load();
    } catch (err) {
      toast.error(err.message);
    }
  };

  const resetPassword = async (u) => {
    const suggested = tempPassword();
    const password = await dialog.prompt({
      title: `New temporary password for "${u.username}"`, message: 'They will be asked to choose their own at their next sign-in. You can share the details right after.',
      label: 'Temporary password', defaultValue: suggested, inputType: 'text', required: true, minLength: 8, maxLength: 72, confirmLabel: 'Set password',
    });
    if (!password) return;
    try {
      await api.patch(`/api/users/${u.id}`, { password, mustChangePassword: true });
      setCreds({ username: u.username, displayName: u.displayName, password, temporary: true, reset: true });
    } catch (err) {
      toast.error(err.message);
    }
  };

  const saveAccess = async () => {
    if (accessIsEmpty(editing.access, world)) {
      return toast.error(world
        ? 'They need at least one role here. To take them off entirely, use the trash button.'
        : 'A user needs at least one role. To remove them completely, use the trash button.');
    }
    try {
      await api.patch(`/api/users/${editing.user.id}`, accessToBody(editing.access, world, master));
      toast.ok(`Access updated for "${editing.user.username}".`);
      setEditing(null);
      load();
    } catch (err) {
      toast.error(err.message);
    }
  };

  /**
   * The role badges on a row. Only the world being looked at is shown: under event Administration
   * a person's club jobs are none of that screen's business, and the other way round.
   */
  const summary = (u) => {
    if (u.isMaster) return [<span key="m" className="badge">Master admin</span>];
    const out = [];

    if (world !== 'clubs') {
      const byEvent = new Map();
      for (const m of u.memberships || []) byEvent.set(m.eventId, [...(byEvent.get(m.eventId) || []), ROLE_LABELS[m.role]]);
      if (u.globalRoles?.length) out.push(<span key="g" className="badge">All events: {u.globalRoles.map((r) => ROLE_LABELS[r]).join(' · ')}</span>);
      for (const [id, roles] of byEvent) out.push(<span key={`e${id}`} className="badge">{eventName[id] || 'Event'}: {roles.join(' · ')}</span>);
    }
    if (world !== 'events') {
      const byClub = new Map();
      for (const m of u.clubMemberships || []) byClub.set(m.clubId, [...(byClub.get(m.clubId) || []), ROLE_LABELS[m.role]]);
      for (const [id, roles] of byClub) out.push(<span key={`c${id}`} className="badge badge-club">{clubName[id] || 'Club'}: {roles.join(' · ')}</span>);
    }
    return out.length ? out : [<span key="none" className="badge">No role here</span>];
  };

  return (
    // `users-panel` exists for one reason: on a phone the two cards stack, and the eight-field
    // "add someone" form came first, so seeing who already works here meant scrolling past a form
    // nobody opened the screen to fill in. The CSS swaps their order below 768px.
    <div className="grid-2 users-panel">
      <div className="card glass">
        <h2 className="card-title">{world === 'clubs' ? 'Add club staff' : 'Create new user'}</h2>
        {creds && <CredentialsCard creds={creds} onClose={() => setCreds(null)} />}
        <form onSubmit={create} autoComplete="off">
          <label className="label" htmlFor="nu-user">Username</label>
          <input id="nu-user" className="input" value={form.username} onChange={set('username')} required minLength={3} maxLength={50} pattern="[a-zA-Z0-9._@-]+" title="Letters, numbers and . _ - @ only (no spaces)" autoCapitalize="none" />
          <label className="label" htmlFor="nu-pass">First password</label>
          <div className="input-group">
            <input id="nu-pass" className="input" type="text" value={form.password} onChange={set('password')} required minLength={8} maxLength={72} autoComplete="off" spellCheck={false} />
            <button type="button" className="btn btn-secondary" onClick={() => setForm((f) => ({ ...f, password: tempPassword() }))}><Icon name="refresh" size={14} />Generate</button>
          </div>
          <label className="label" htmlFor="nu-name">Display Name (Gate Name)</label>
          <input id="nu-name" className="input" value={form.displayName} onChange={set('displayName')} required maxLength={60} />

          <label className="label">{world === 'clubs' ? 'Roles at the club' : 'Access'}</label>
          <AccessEditor value={access} onChange={setAccess} events={events} clubs={clubs} canMaster={master} world={world} />

          <label className="role-pick" style={{ margin: '.9rem 0' }}>
            <input type="checkbox" checked={form.mustChange} onChange={(e) => setForm((f) => ({ ...f, mustChange: e.target.checked }))} />
            Ask them to choose their own password at first sign-in
          </label>
          <button className="btn" style={{ width: '100%' }} disabled={busy}>{busy ? 'Creating…' : world === 'clubs' ? 'Add to the club' : 'Create user'}</button>
        </form>
      </div>

      <div className="card glass">
        <h2 className="card-title">{world === 'clubs' ? 'Club staff' : world === 'events' ? 'Event staff' : 'Users'} ({data.total})</h2>
        <input className="input compact" style={{ marginBottom: '.8rem', width: '100%' }} placeholder="Search name or username…" aria-label="Search users" value={search} onChange={(e) => setSearch(e.target.value)} />
        {state.error && <LoadError what="users" message={state.error} onRetry={load} />}
        <div aria-busy={state.loading} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {state.loading && !data.users.length && <table className="table"><tbody><SkeletonRows rows={4} cols={2} /></tbody></table>}
          {!state.loading && !state.error && !data.users.length && <div className="empty">{q ? 'No one matches that search.' : world === 'clubs' ? 'No club staff yet. Add someone on the left.' : 'No users yet.'}</div>}
          {data.users.map((u) => (
            <div key={u.id} className="row-card">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 600 }}>{u.displayName}{u.mustChangePassword && <span className="badge badge-warn" style={{ marginLeft: '.5rem' }} title="Has not chosen their own password yet">temporary password</span>}</div>
                <div style={{ fontSize: '0.875rem', color: 'var(--text-secondary)' }}>@{u.username}</div>
                <div className="badges">{summary(u)}</div>
              </div>
              <button className="icon-btn" onClick={() => setEditing({ user: u, access: accessFromUser(u) })} title="Edit access" aria-label={`Edit access of ${u.username}`}><Icon name="edit" /></button>
              <button className="icon-btn" onClick={() => resetPassword(u)} title="Reset password" aria-label={`Reset password of ${u.username}`}><Icon name="key" /></button>
              <button className="icon-btn danger" onClick={() => remove(u)} title={master ? 'Delete user' : `Remove from my ${world === 'clubs' ? 'clubs' : 'events'}`} aria-label={`${master ? 'Delete' : 'Remove'} ${u.username}`}><Icon name="trash" /></button>
            </div>
          ))}
        </div>
        {data.total > LIMIT && <Pager page={page} pages={Math.max(1, Math.ceil(data.total / LIMIT))} total={data.total} onPage={setPage} noun="users" />}
      </div>

      {editing && (
        <Modal label={`Edit access of ${editing.user.username}`} onClose={() => setEditing(null)}>
          <div className="sheet-head" style={{ justifyContent: 'space-between' }}>
            <h2>Access: {editing.user.displayName}</h2>
            <button className="icon-btn" onClick={() => setEditing(null)} aria-label="Close"><Icon name="x" /></button>
          </div>
          <AccessEditor value={editing.access} onChange={(a) => setEditing((x) => ({ ...x, access: a }))} events={events} clubs={clubs} canMaster={master} world={world} />
          <div className="sheet-actions" style={{ marginTop: '1rem' }}>
            <button type="button" className="btn" onClick={saveAccess}>Save access</button>
            <button type="button" className="btn btn-secondary" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

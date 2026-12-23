import { useEffect } from 'react';
import { Outlet, NavLink, Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useConflicts } from '../contexts/ConflictsContext';
import { useDialog } from '../hooks/useDialog';
import Icon from './Icon';
import Brand from './Brand';
import InstallButton from './InstallButton';
import ThemeToggle from './ThemeToggle';
import WorkspaceSwitcher from './WorkspaceSwitcher';
import { isClubPath } from '../lib/workspace';
import { pendingCount, clearCache, offlineSupported } from '../lib/offline';
import { hasRole, hasAnyClubRole, auditClubIds, auctionClubIds, FLOOR_ROLES, roleSummary } from '../lib/roles';
import AccountView from '../views/AccountView';

export default function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { open, latest, dismissLatest, clubAlert, dismissClub } = useConflicts();
  const dialog = useDialog();

  // The live notification fades after a while; the red badge and the dashboard banner stay until reviewed.
  useEffect(() => {
    if (!latest) return undefined;
    const t = setTimeout(dismissLatest, 12000);
    return () => clearTimeout(t);
  }, [latest, dismissLatest]);

  // A club-floor notification is about a table being served right now, so it fades on its own.
  useEffect(() => {
    if (!clubAlert) return undefined;
    const t = setTimeout(dismissClub, 14000);
    return () => clearTimeout(t);
  }, [clubAlert, dismissClub]);

  const handleLogout = async () => {
    if (offlineSupported() && user) {
      const n = await pendingCount(user.id).catch(() => 0);
      if (n > 0 && !(await dialog.confirm({
        title: 'Scans not uploaded yet',
        message: `${n} scan${n === 1 ? ' has' : 's have'} not been uploaded (no connection). ${n === 1 ? 'It stays' : 'They stay'} saved on this phone and upload${n === 1 ? 's' : ''} when ${user.username} signs in again with a connection.`,
        confirmLabel: 'Log out anyway', cancelLabel: 'Stay signed in', danger: true,
      }))) return;
      clearCache().catch(() => {});   // attendee names/codes must not stay on a shared phone
    }
    logout();
    navigate('/login');
  };

  // The club and the door are different jobs with different screens, so each world gets its own
  // navigation. Which one is showing follows the URL, not a setting to get out of step with.
  const onClub = isClubPath(pathname);
  // Shown to a viewer too: for them "Set up" opens read-only, which is the whole point of the role.
  const auditIds = auditClubIds(user);
  const aucIds = auctionClubIds(user);
  const clubAdmin = hasAnyClubRole(user)
    && (auditIds === null || auditIds.length > 0 || aucIds === null || aucIds.length > 0);
  // An auctioneer has no floor. Offering it would be a tab onto a screen that is empty for them -
  // and on a projector it is one stray tap away from a page nobody in the room should see.
  const onFloor = hasAnyClubRole(user, ...FLOOR_ROLES);
  const links = onClub
    ? [
      ...(onFloor ? [['/club', 'Floor', 'users']] : []),
      ...(clubAdmin ? [['/club/manage', onFloor ? 'Set up' : 'Auction', onFloor ? 'shield' : 'flash']] : []),
    ]
    : [
      ...(hasRole(user, 'admin', 'scanner') ? [['/scan', 'Scan', 'scan'], ['/history', 'My Scans', 'history'], ['/dashboard', 'Live', 'chart']] : []),
      ...(hasRole(user, 'distributor') ? [['/send', 'Send tickets', 'whatsapp']] : []),
      ...(hasRole(user, 'admin') ? [['/admin', 'Admin', 'shield']] : []),
    ];

  // signed in with a temporary password: choosing a new one comes first, nothing else is reachable
  if (user?.mustChangePassword) return <div className="shell"><main className="main"><AccountView forced /></main></div>;

  return (
    <div className="shell">
      {user && (
        <>
          <header className="app-header">
            {/* The Day & Night mark is the events brand; the club side is the venue's own, so it goes without. */}
            {!onClub && <div className="brand"><Brand /></div>}

            <WorkspaceSwitcher />

            <nav className="nav-desktop" aria-label="Main">
              {links.map(([to, label, icon]) => (
                <NavLink key={to} to={to} end={to === '/club'} className="nav-link"><Icon name={icon} size={16} />{label}{to === '/dashboard' && open > 0 && <span className="nav-badge" aria-label={`${open} tickets need review`}>{open}</span>}</NavLink>
              ))}
            </nav>

            <div className="user-chip">
              <span className="avatar" aria-hidden="true">{(user.displayName || user.username || '?').slice(0, 1).toUpperCase()}</span>
              <span className="user-meta">
                <b>{user.displayName}</b>
                <small>{roleSummary(user)}</small>
              </span>
              <ThemeToggle />
              <InstallButton iconOnly label="Install app" />
              <Link className="icon-btn" to="/account" title="Change password" aria-label="Change password"><Icon name="key" /></Link>
              <button className="icon-btn" onClick={handleLogout} title="Log out" aria-label="Log out"><Icon name="logout" /></button>
            </div>
          </header>

          <nav className="tabbar" aria-label="Main">
            {links.map(([to, label, icon]) => (
              <NavLink key={to} to={to} end={to === '/club'} className="tabbar-link"><Icon name={icon} size={22} /><span>{label}</span>{to === '/dashboard' && open > 0 && <span className="nav-badge tab-badge" aria-label={`${open} tickets need review`}>{open}</span>}</NavLink>
            ))}
          </nav>
        </>
      )}

      {latest && (
        <div className="toast" role="alert">
          <Icon name="alert" size={20} />
          <div className="toast-text">
            <b>{latest.kind === 'offline_conflict' ? 'Ticket admitted twice (offline)' : 'Ticket scanned at two counters'}</b>
            <span>{latest.ticket_code} · {latest.attendee_name || 'attendee'} — {latest.first_gate} &amp; {latest.second_gate}</span>
          </div>
          <Link to="/dashboard" className="btn btn-secondary" onClick={dismissLatest}>Review</Link>
          <button type="button" className="icon-btn" onClick={dismissLatest} aria-label="Dismiss"><Icon name="x" size={16} /></button>
        </div>
      )}

      {clubAlert && (
        <div className={`toast ${clubAlert.level === 'error' ? 'toast-bad' : 'toast-warn'}`} role="alert">
          <Icon name="alert" size={20} />
          <div className="toast-text">
            <b>{clubAlert.title}</b>
            <span>
              {clubAlert.club?.tableLabel ? `Table ${clubAlert.club.tableLabel}` : clubAlert.club?.cardCode}
              {clubAlert.club?.actor ? ` · ${clubAlert.club.actor}` : ''} — {clubAlert.message}
            </span>
          </div>
          <Link to={clubAlert.clubId ? `/club?club=${clubAlert.clubId}` : '/club'} className="btn btn-secondary" onClick={dismissClub}>Open</Link>
          <button type="button" className="icon-btn" onClick={dismissClub} aria-label="Dismiss"><Icon name="x" size={16} /></button>
        </div>
      )}

      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}

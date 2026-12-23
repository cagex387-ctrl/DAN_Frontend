import { useLocation, useNavigate } from 'react-router-dom';
import Icon from './Icon';
import { useAuth } from '../contexts/AuthContext';
import { hasAnyEventRole, hasAnyClubRole } from '../lib/roles';
import { isClubPath } from '../lib/workspace';

/**
 * The two worlds this app covers, and the switch between them:
 *
 *   Events - the ticketed door: scanning, check-in, sending tickets, event administration.
 *   Club   - the floor: tables, prepaid cards, orders, bills.
 *
 * They share nothing but the account, so they get separate navigation instead of one mixed menu.
 * Anyone who works in only one world never sees this switch at all - it would only ask them to
 * choose between where they work and somewhere they cannot go.
 */
export default function WorkspaceSwitcher() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const events = hasAnyEventRole(user);
  const clubs = hasAnyClubRole(user);
  if (!events || !clubs) return null;

  const onClub = isClubPath(pathname);
  return (
    <div className="workspace-switch" role="group" aria-label="Switch between events and the club">
      <button type="button" className={`ws-btn ${onClub ? '' : 'on'}`} aria-pressed={!onClub}
        onClick={() => navigate('/scan')}>
        <Icon name="ticket" size={15} /><span className="ws-label">Events</span>
      </button>
      <button type="button" className={`ws-btn ${onClub ? 'on' : ''}`} aria-pressed={onClub}
        onClick={() => navigate('/club')}>
        <Icon name="users" size={15} /><span className="ws-label">Club</span>
      </button>
    </div>
  );
}

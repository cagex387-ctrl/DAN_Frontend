import { Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { hasRole, hasAnyClubRole, auditClubIds, auctionClubIds, homePath } from '../lib/roles';

/**
 * `allowedRoles` gates on EVENT roles. `club` gates on having any job at a club, and `clubAdmin` on
 * running one. They are separate props on purpose: an event scanner must not reach the floor just
 * because "scanner" is a role somewhere in the system.
 */
export default function ProtectedRoute({ children, allowedRoles, club, clubAdmin }) {
  const { user } = useAuth();

  if (!user) return <Navigate to="/login" replace />;
  if (user.mustChangePassword) return <Navigate to="/" replace />;   // the layout shows the "choose a password" screen
  if (allowedRoles && !hasRole(user, ...allowedRoles)) return <Navigate to={homePath(user)} replace />;
  if (club && !hasAnyClubRole(user)) return <Navigate to={homePath(user)} replace />;
  // The club set-up screen is also where a viewer reads the club's record, so the gate is "may you
  // read this club's whole record", not "may you change it". What can actually be changed in there
  // is decided per club by the screen itself, and by the server on every write.
  if (clubAdmin) {
    // An auctioneer reaches the same screen for the Auction tab alone; ClubManageView decides
    // which tabs they actually get, and the server refuses every write they are not entitled to.
    const ids = auditClubIds(user);
    const auc = auctionClubIds(user);
    const may = ids === null || ids.length > 0 || auc === null || auc.length > 0;
    if (!may) return <Navigate to={homePath(user)} replace />;
  }

  return children;
}

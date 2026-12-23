import { lazy, Suspense, useMemo } from 'react';
import { useNavigate, useParams, useLocation, Navigate } from 'react-router-dom';
import Icon from '../components/Icon';
import { PanelBoundary, LoadError, SkeletonBlock } from '../components/LoadState';
import { useAuth } from '../contexts/AuthContext';
import { useEvents } from '../contexts/eventsContext';
import { canAdminEvent, isMaster } from '../lib/roles';

// Each tool loads only when its tab is opened.
const PANELS = {
  events: lazy(() => import('../components/admin/EventsPanel')),
  tickets: lazy(() => import('../components/admin/TicketsPanel')),
  whatsapp: lazy(() => import('../components/admin/WhatsAppTicketsPanel')),
  users: lazy(() => import('../components/admin/UsersPanel')),
  reports: lazy(() => import('../components/admin/ReportsPanel')),
  logs: lazy(() => import('../components/admin/LogsPanel')),
};

const TABS = [
  ['events', 'Events & Import', 'calendar'],
  ['tickets', 'Barcodes', 'ticket'],
  ['whatsapp', 'WhatsApp Tickets', 'whatsapp'],
  ['users', 'Users', 'users'],
  ['reports', 'Reports', 'chart'],
  ['logs', 'Logs', 'file'],
];

export default function AdminView() {
  const { user } = useAuth();
  const { tab = 'events' } = useParams();
  const navigate = useNavigate();
  const { search } = useLocation();
  const { events: all, status, error, reload } = useEvents();
  // the admin tools only ever see the events this person administers (a master: all of them)
  const events = useMemo(() => all.filter((e) => canAdminEvent(user, e.id)), [all, user]);

  if (!PANELS[tab]) return <Navigate to={`/admin/events${search}`} replace />;
  const Panel = PANELS[tab];

  // roving tabindex + arrow keys, the standard keyboard pattern for tabs
  const onKeyDown = (e) => {
    const i = TABS.findIndex(([id]) => id === tab);
    const next = e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i - 1 + TABS.length) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    navigate(`/admin/${TABS[next][0]}${search}`);
    requestAnimationFrame(() => document.getElementById(`tab-${TABS[next][0]}`)?.focus());
  };

  return (
    <div className="page">
      <h1 className="page-title" style={{ marginBottom: '1.25rem' }}>Administration{!isMaster(user) && <small className="muted" style={{ fontWeight: 400, fontSize: '.9rem' }}> · event admin</small>}</h1>
      <div className="tabs" role="tablist" aria-label="Administration sections" onKeyDown={onKeyDown}>
        {TABS.map(([id, name, icon]) => (
          <button key={id} id={`tab-${id}`} role="tab" aria-selected={tab === id} aria-controls="admin-panel" tabIndex={tab === id ? 0 : -1}
            className={`tab ${tab === id ? 'active' : ''}`} onClick={() => navigate(`/admin/${id}${search}`)}>
            <Icon name={icon} size={16} />{name}
          </button>
        ))}
      </div>

      <div id="admin-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} tabIndex={-1}>
        {status === 'error' && <LoadError what="your events" message={error} onRetry={reload} />}
        {status === 'loading' ? <div className="card glass"><SkeletonBlock lines={4} /></div> : (
          <PanelBoundary resetKey={tab}>
            <Suspense fallback={<div className="card glass"><SkeletonBlock lines={4} /></div>}>
              <Panel events={events} refresh={reload} world="events" />
            </Suspense>
          </PanelBoundary>
        )}
      </div>
    </div>
  );
}

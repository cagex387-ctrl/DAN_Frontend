import { useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useEvents } from '../contexts/eventsContext';
import { canDistributeEvent } from '../lib/roles';
import { LoadError, SkeletonBlock } from '../components/LoadState';
import WhatsAppTicketsPanel from '../components/admin/WhatsAppTicketsPanel';

// Home screen of the Distributor role: create a ticket for a buyer and send it on WhatsApp.
export default function SendView() {
  const { user } = useAuth();
  const { events: all, status, error, reload } = useEvents();
  const events = useMemo(() => all.filter((e) => canDistributeEvent(user, e.id)), [all, user]);

  return (
    <div className="page">
      <h1 className="page-title" style={{ marginBottom: '1.25rem' }}>Send tickets</h1>
      {status === 'error' && <LoadError what="your events" message={error} onRetry={reload} />}
      {status === 'loading' ? <div className="card glass"><SkeletonBlock lines={3} /></div> : <WhatsAppTicketsPanel events={events} />}
    </div>
  );
}

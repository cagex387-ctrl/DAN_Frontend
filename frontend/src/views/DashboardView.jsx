import { useState, useEffect } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

export default function DashboardView() {
  const { user } = useAuth();
  const [events, setEvents] = useState([]);
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [stats, setStats] = useState({ total: 0, checkedIn: 0, remaining: 0 });
  const [recentScans, setRecentScans] = useState([]);

  useEffect(() => {
    const fetchEvents = async () => {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/events`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
      });
      const data = await res.json();
      if (data.events) {
        setEvents(data.events);
        
        let targetEventId = null;
        if (user?.role === 'scanner' && user?.assignedEventId) {
          targetEventId = user.assignedEventId;
        } else if (data.events.length > 0) {
          targetEventId = data.events[0].id;
        }

        if (targetEventId) {
          loadEventData(targetEventId);
        }
      }
    };
    fetchEvents();
  }, [user]);

  const loadEventData = async (eventId) => {
    const res = await fetch(`${import.meta.env.VITE_API_URL}/api/events/${eventId}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
    });
    const data = await res.json();
    
    if (data.event) {
      setSelectedEvent(data.event);
      const total = data.event.tickets.length;
      const checkedIn = data.event.tickets.filter(t => t.checked_in).length;
      setStats({ total, checkedIn, remaining: total - checkedIn });
      setRecentScans(
        data.event.tickets
          .filter(t => t.checked_in && t.checked_in_at)
          .sort((a, b) => new Date(b.checked_in_at) - new Date(a.checked_in_at))
          .slice(0, 10)
      );
    }
  };

  useEffect(() => {
    if (!selectedEvent) return;
    const channel = supabase
      .channel('ticket-updates')
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'tickets', filter: `event_id=eq.${selectedEvent.id}` },
        (payload) => {
          const updatedTicket = payload.new;
          if (updatedTicket.checked_in) {
            setStats(prev => ({ ...prev, checkedIn: prev.checkedIn + 1, remaining: prev.remaining - 1 }));
            setRecentScans(prev => [updatedTicket, ...prev].slice(0, 10));
          }
        }
      )
      .subscribe();

    return () => supabase.removeChannel(channel);
  }, [selectedEvent]);

  const progressPercent = stats.total > 0 ? (stats.checkedIn / stats.total) * 100 : 0;

  return (
    <div style={{ padding: '3rem 2rem', maxWidth: '1200px', margin: '0 auto', width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: '3rem' }}>
        <div>
          <h1 style={{ fontSize: '2.5rem', marginBottom: '0.5rem' }} className="text-gradient">Command Center</h1>
          <p style={{ color: 'var(--text-secondary)' }}>Real-time gate analytics and insights.</p>
        </div>
        {user?.role === 'admin' ? (
          <select 
            className="input glass" 
            style={{ width: '300px', marginBottom: 0, borderColor: 'var(--border-color)' }}
            value={selectedEvent?.id || ''}
            onChange={(e) => loadEventData(e.target.value)}
          >
            <option value="">Select an event...</option>
            {events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        ) : (
          <div style={{ color: 'var(--primary-color)', fontWeight: 600, fontSize: '1.25rem' }}>
            {selectedEvent?.name || 'Loading Event...'}
          </div>
        )}
      </div>

      {!selectedEvent ? (
        <div className="card glass" style={{ textAlign: 'center', padding: '4rem' }}>
          <p style={{ color: 'var(--text-secondary)' }}>Please select an event to view analytics.</p>
        </div>
      ) : (
        <>
          {/* Progress Bar */}
          <div style={{ marginBottom: '3rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.75rem', fontWeight: 600 }}>
              <span style={{ color: 'var(--text-secondary)' }}>Event Capacity Fill</span>
              <span className="text-gradient">{Math.round(progressPercent)}%</span>
            </div>
            <div style={{ height: '0.5rem', backgroundColor: 'var(--surface-color)', borderRadius: '1rem', overflow: 'hidden' }}>
              <div style={{ 
                height: '100%', 
                width: `${progressPercent}%`, 
                background: 'linear-gradient(90deg, var(--primary-color) 0%, #4f46e5 100%)',
                transition: 'width 1s cubic-bezier(0.4, 0, 0.2, 1)',
                boxShadow: '0 0 10px var(--primary-glow)'
              }}></div>
            </div>
          </div>

          {/* Stats Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '2rem', marginBottom: '3rem' }}>
            <div className="card glass" style={{ borderTop: '4px solid var(--border-color)' }}>
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>Total Tickets</div>
              <div style={{ fontSize: '3.5rem', fontWeight: '700', lineHeight: 1 }}>{stats.total}</div>
            </div>
            
            <div className="card glass" style={{ borderTop: '4px solid var(--success-color)', position: 'relative', overflow: 'hidden' }}>
              <div style={{ position: 'absolute', top: '-50px', right: '-50px', width: '150px', height: '150px', background: 'var(--success-glow)', filter: 'blur(40px)', borderRadius: '50%' }}></div>
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>Checked In</div>
              <div style={{ fontSize: '3.5rem', fontWeight: '700', lineHeight: 1, color: 'var(--text-primary)' }}>{stats.checkedIn}</div>
            </div>
            
            <div className="card glass" style={{ borderTop: '4px solid var(--primary-color)' }}>
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>Remaining</div>
              <div style={{ fontSize: '3.5rem', fontWeight: '700', lineHeight: 1 }}>{stats.remaining}</div>
            </div>
          </div>

          {/* Live Feed */}
          <div className="card glass">
            <h3 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <span style={{ display: 'inline-block', width: '10px', height: '10px', backgroundColor: 'var(--success-color)', borderRadius: '50%', boxShadow: '0 0 10px var(--success-color)', animation: 'flash-success 2s infinite' }}></span>
              Live Scan Feed
            </h3>
            
            {recentScans.length === 0 ? (
              <div style={{ color: 'var(--text-secondary)', padding: '2rem 0', textAlign: 'center' }}>No scans yet.</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', textAlign: 'left', borderCollapse: 'collapse', whiteSpace: 'nowrap' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>
                      <th style={{ padding: '1rem 0.5rem', fontWeight: 500 }}>Time</th>
                      <th style={{ padding: '1rem 0.5rem', fontWeight: 500 }}>Attendee</th>
                      <th style={{ padding: '1rem 0.5rem', fontWeight: 500 }}>Ticket</th>
                      <th style={{ padding: '1rem 0.5rem', fontWeight: 500 }}>Gate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentScans.map((scan, index) => (
                      <tr 
                        key={scan.id} 
                        style={{ 
                          borderBottom: '1px solid rgba(255,255,255,0.05)',
                          animation: index === 0 ? 'flash-success 1s ease-out' : 'none',
                          transition: 'background-color 0.2s'
                        }}
                      >
                        <td style={{ padding: '1rem 0.5rem', color: 'var(--text-secondary)' }}>
                          {new Date(scan.checked_in_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </td>
                        <td style={{ padding: '1rem 0.5rem', fontWeight: 600 }}>{scan.attendee_name || 'Unknown'}</td>
                        <td style={{ padding: '1rem 0.5rem' }}>
                          <span style={{ 
                            background: 'rgba(99, 102, 241, 0.1)', 
                            color: 'var(--primary-color)',
                            border: '1px solid rgba(99, 102, 241, 0.2)',
                            padding: '0.25rem 0.75rem', 
                            borderRadius: '100px',
                            fontSize: '0.75rem',
                            fontWeight: 600
                          }}>
                            {scan.ticket_type}
                          </span>
                        </td>
                        <td style={{ padding: '1rem 0.5rem', color: 'var(--text-secondary)' }}>{scan.checked_in_by}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

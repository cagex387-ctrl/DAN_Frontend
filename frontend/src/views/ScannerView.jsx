import { useState, useEffect } from 'react';
import TicketScanner from '../components/TicketScanner';
import { useAuth } from '../contexts/AuthContext';

export default function ScannerView() {
  const [events, setEvents] = useState([]);
  const [selectedEventId, setSelectedEventId] = useState(localStorage.getItem('dan_selected_event') || '');
  const [gateId, setGateId] = useState(localStorage.getItem('dan_gate_id') || '');
  const [scanResult, setScanResult] = useState(null); // { type: 'success' | 'error', message: string, data?: any }
  const [isProcessing, setIsProcessing] = useState(false);
  
  const { user } = useAuth();

  useEffect(() => {
    const fetchEvents = async () => {
      try {
        const res = await fetch(`${import.meta.env.VITE_API_URL}/api/events`, {
          headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
        });
        const data = await res.json();
        if (data.events) {
          setEvents(data.events);
          
          if (user?.assignedEventId) {
            // Force the assigned event if it exists
            setSelectedEventId(user.assignedEventId);
          } else if (data.events.length > 0 && !localStorage.getItem('dan_selected_event')) {
            // Default to first event
            setSelectedEventId(data.events[0].id);
          }
        }
      } catch (error) {
        console.error("Failed to fetch events", error);
      }
    };
    fetchEvents();
    
    if (user?.displayName && !localStorage.getItem('dan_gate_id')) {
      setGateId(user.displayName);
    }
  }, [user]);

  // Persist selections so they survive page refreshes
  useEffect(() => {
    if (selectedEventId) localStorage.setItem('dan_selected_event', selectedEventId);
  }, [selectedEventId]);

  useEffect(() => {
    if (gateId) localStorage.setItem('dan_gate_id', gateId);
  }, [gateId]);

  const handleScanSuccess = async (decodedText) => {
    // If we're already processing a scan, ignore rapid subsequent scans
    if (isProcessing) return;
    
    if (!selectedEventId) {
      setScanResult({ type: 'error', message: 'Please select an event first' });
      return;
    }

    setIsProcessing(true);

    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/checkin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token')}`
        },
        body: JSON.stringify({
          ticketCode: decodedText,
          eventId: selectedEventId,
          gateId: gateId || 'Unknown Gate'
        })
      });

      const data = await res.json();

      if (res.ok && data.valid) {
        setScanResult({ type: 'success', message: 'Access Granted', data });
      } else {
        setScanResult({ type: 'error', message: data.message || 'Invalid Ticket', data });
      }
    } catch (error) {
      console.error(error);
      setScanResult({ type: 'error', message: 'Network error. Try again.' });
    } finally {
      // Clear result and allow next scan after 2.5 seconds
      setTimeout(() => {
        setScanResult(null);
        setIsProcessing(false);
      }, 2500);
    }
  };

  const isSuccess = scanResult?.type === 'success';
  const isError = scanResult?.type === 'error';

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%' }}>
      
      {/* Sleek top control bar */}
      <div className="glass" style={{ padding: '1rem', display: 'flex', gap: '1rem', zIndex: 20 }}>
        {user?.role === 'admin' ? (
          <select 
            className="input" 
            value={selectedEventId} 
            onChange={(e) => setSelectedEventId(e.target.value)}
            style={{ marginBottom: 0, flex: 2, background: 'rgba(255,255,255,0.05)', border: 'none' }}
          >
            <option value="">Select Event...</option>
            {events.map(e => (
              <option key={e.id} value={e.id}>{e.name}</option>
            ))}
          </select>
        ) : (
          <div style={{ flex: 2, display: 'flex', alignItems: 'center', color: 'var(--primary-color)', fontWeight: 600 }}>
            {events.find(e => e.id === selectedEventId)?.name || 'Loading Event...'}
          </div>
        )}
        
        <input 
          type="text" 
          className="input" 
          value={gateId} 
          onChange={(e) => setGateId(e.target.value)} 
          placeholder="Gate"
          style={{ marginBottom: 0, flex: 1, background: 'rgba(255,255,255,0.05)', border: 'none', textAlign: 'center' }}
        />
      </div>

      {/* Main Scanner Area */}
      <div 
        style={{ 
          flex: 1, 
          display: 'flex', 
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          position: 'relative',
          padding: '1rem'
        }}
        className={`${isSuccess ? 'scan-success-pulse' : ''} ${isError ? 'scan-error-pulse' : ''}`}
      >
        <TicketScanner 
          onScanSuccess={handleScanSuccess} 
          isProcessing={isProcessing} 
        />
        
        {/* Animated Bottom Sheet Notification */}
        <div className={`bottom-sheet ${scanResult ? 'show' : ''} ${isSuccess ? 'success' : 'error'}`}>
          <div style={{ fontSize: '1.5rem' }}>
            {isSuccess ? '✅' : '❌'}
          </div>
          <div>
            <div style={{ fontSize: '1.25rem', letterSpacing: '-0.025em' }}>{scanResult?.message}</div>
            {scanResult?.data?.attendeeName && (
              <div style={{ fontSize: '0.875rem', opacity: 0.9, marginTop: '0.125rem' }}>
                {scanResult.data.attendeeName} • {scanResult.data.ticketType || 'General'}
              </div>
            )}
          </div>
        </div>
        
      </div>
    </div>
  );
}

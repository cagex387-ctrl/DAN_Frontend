import { useState, useEffect } from 'react';

export default function AdminView() {
  const [events, setEvents] = useState([]);
  const [eventName, setEventName] = useState('');
  const [eventDate, setEventDate] = useState('');
  
  const [csvFile, setCsvFile] = useState(null);
  const [selectedEventId, setSelectedEventId] = useState('');
  const [uploadStatus, setUploadStatus] = useState('');

  // User Management State
  const [users, setUsers] = useState([]);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState('scanner');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newAssignedEventId, setNewAssignedEventId] = useState('');

  useEffect(() => {
    fetchEvents();
    fetchUsers();
  }, []);

  const fetchEvents = async () => {
    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/events`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
      });
      const data = await res.json();
      if (data.events) setEvents(data.events);
    } catch (e) {
      console.error(e);
    }
  };

  const handleCreateEvent = async (e) => {
    e.preventDefault();
    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token')}`
        },
        body: JSON.stringify({ name: eventName, date: eventDate })
      });
      if (res.ok) {
        setEventName('');
        setEventDate('');
        fetchEvents();
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleUploadCSV = async (e) => {
    e.preventDefault();
    if (!csvFile || !selectedEventId) return;
    
    setUploadStatus('Uploading...');
    
    const formData = new FormData();
    formData.append('csvFile', csvFile);
    formData.append('eventId', selectedEventId);

    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/events/import`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${localStorage.getItem('token')}` },
        body: formData
      });
      const data = await res.json();
      if (res.ok) {
        setUploadStatus(`Success! Imported ${data.count} tickets.`);
        setCsvFile(null);
      } else {
        setUploadStatus(`Error: ${data.message}`);
      }
    } catch (e) {
      setUploadStatus('Network error.');
    }
  };

  const fetchUsers = async () => {
    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/users`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
      });
      const data = await res.json();
      if (data.users) setUsers(data.users);
    } catch (e) {
      console.error(e);
    }
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localStorage.getItem('token')}`
        },
        body: JSON.stringify({ 
          username: newUsername, 
          password: newPassword, 
          role: newRole, 
          displayName: newDisplayName,
          assignedEventId: newAssignedEventId || null
        })
      });
      if (res.ok) {
        setNewUsername('');
        setNewPassword('');
        setNewDisplayName('');
        setNewAssignedEventId('');
        fetchUsers();
      } else {
        const err = await res.json();
        alert(err.message);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteUser = async (id) => {
    if (!window.confirm("Are you sure you want to delete this user?")) return;
    try {
      const res = await fetch(`${import.meta.env.VITE_API_URL}/api/users/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${localStorage.getItem('token')}` }
      });
      if (res.ok) {
        fetchUsers();
      } else {
        const err = await res.json();
        alert(err.message);
      }
    } catch (e) {
      console.error(e);
    }
  };

  return (
    <div style={{ padding: '3rem 2rem', maxWidth: '1200px', margin: '0 auto', width: '100%' }}>
      <h1 style={{ fontSize: '2.5rem', marginBottom: '3rem' }} className="text-gradient">Event Administration</h1>
      
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(400px, 1fr))', gap: '2rem' }}>
        
        {/* Create Event Card */}
        <div className="card glass">
          <h2 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ color: 'var(--primary-color)' }}>🗓️</span> Create New Event
          </h2>
          <form onSubmit={handleCreateEvent}>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Event Name</label>
              <input 
                type="text" 
                className="input"
                value={eventName} 
                onChange={e => setEventName(e.target.value)} 
                required 
                placeholder="e.g. Summer Music Festival 2026"
              />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Event Date</label>
              <input 
                type="date" 
                className="input"
                value={eventDate} 
                onChange={e => setEventDate(e.target.value)} 
              />
            </div>
            <button type="submit" className="btn" style={{ width: '100%', marginTop: '1rem' }}>Create Event</button>
          </form>
        </div>

        {/* Import Tickets Card */}
        <div className="card glass">
          <h2 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ color: 'var(--primary-color)' }}>🎟️</span> Import Tickets CSV
          </h2>
          <form onSubmit={handleUploadCSV}>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Target Event</label>
              <select 
                className="input"
                value={selectedEventId} 
                onChange={e => setSelectedEventId(e.target.value)} 
                required
              >
                <option value="">Select Event...</option>
                {events.map(ev => (
                  <option key={ev.id} value={ev.id}>{ev.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>CSV File</label>
              <div 
                style={{ 
                  border: '2px dashed var(--border-color)', 
                  padding: '2rem', 
                  borderRadius: 'var(--border-radius-sm)', 
                  textAlign: 'center',
                  marginBottom: '1.25rem',
                  backgroundColor: 'rgba(255,255,255,0.02)',
                  cursor: 'pointer'
                }}
                onClick={() => document.getElementById('csv-upload').click()}
              >
                {csvFile ? csvFile.name : 'Click to select CSV file'}
                <input 
                  id="csv-upload"
                  type="file" 
                  accept=".csv" 
                  style={{ display: 'none' }}
                  onChange={e => setCsvFile(e.target.files[0])} 
                  required 
                />
              </div>
            </div>
            <button type="submit" className="btn" style={{ width: '100%', marginTop: '1rem' }}>Import Tickets</button>
            {uploadStatus && (
              <div style={{ 
                marginTop: '1rem', 
                padding: '1rem', 
                borderRadius: 'var(--border-radius-sm)', 
                background: uploadStatus.includes('Success') ? 'rgba(16, 185, 129, 0.1)' : 'rgba(244, 63, 94, 0.1)',
                color: uploadStatus.includes('Success') ? 'var(--success-color)' : 'var(--error-color)',
                textAlign: 'center',
                fontWeight: 600
              }}>
                {uploadStatus}
              </div>
            )}
          </form>
        </div>
        
      </div>

      <h2 style={{ fontSize: '2rem', marginTop: '4rem', marginBottom: '2rem' }} className="text-gradient">User Management</h2>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(400px, 1fr))', gap: '2rem' }}>
        
        {/* Create User Card */}
        <div className="card glass">
          <h2 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ color: 'var(--primary-color)' }}>👤</span> Create New User
          </h2>
          <form onSubmit={handleCreateUser}>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Username</label>
              <input type="text" className="input" value={newUsername} onChange={e => setNewUsername(e.target.value)} required />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Password</label>
              <input type="password" className="input" value={newPassword} onChange={e => setNewPassword(e.target.value)} required />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Display Name (Gate Name)</label>
              <input type="text" className="input" value={newDisplayName} onChange={e => setNewDisplayName(e.target.value)} required />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Role</label>
              <select className="input" value={newRole} onChange={e => setNewRole(e.target.value)}>
                <option value="scanner">Scanner</option>
                <option value="admin">Admin</option>
              </select>
            </div>
            {newRole === 'scanner' && (
              <div>
                <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Assigned Event (Optional)</label>
                <select className="input" value={newAssignedEventId} onChange={e => setNewAssignedEventId(e.target.value)}>
                  <option value="">No Assignment (Scanner chooses)</option>
                  {events.map(ev => (
                    <option key={ev.id} value={ev.id}>{ev.name}</option>
                  ))}
                </select>
              </div>
            )}
            <button type="submit" className="btn" style={{ width: '100%', marginTop: '1rem' }}>Create User</button>
          </form>
        </div>

        {/* List Users Card */}
        <div className="card glass">
          <h2 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ color: 'var(--primary-color)' }}>👥</span> Active Users
          </h2>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {users.map(u => {
              const assignedEvent = events.find(e => e.id === u.assignedEventId);
              return (
                <div key={u.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '1rem', background: 'rgba(255,255,255,0.02)', borderRadius: 'var(--border-radius-sm)', border: '1px solid rgba(255,255,255,0.05)' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{u.displayName}</div>
                    <div style={{ fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                      @{u.username} • <span style={{ color: u.role === 'admin' ? 'var(--primary-color)' : 'inherit' }}>{u.role}</span>
                      {assignedEvent && (
                        <span style={{ color: 'var(--success-color)', marginLeft: '0.5rem' }}>
                          • 🎟️ {assignedEvent.name}
                        </span>
                      )}
                    </div>
                  </div>
                  <button 
                    onClick={() => handleDeleteUser(u.id)}
                    style={{ background: 'transparent', border: 'none', color: 'var(--error-color)', cursor: 'pointer', padding: '0.5rem' }}
                    title="Delete User"
                  >
                    🗑️
                  </button>
                </div>
              );
            })}
          </div>
        </div>

      </div>

    </div>
  );
}

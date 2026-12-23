import { useState } from 'react';
import { fileToLogo, fileToPoster } from '../../lib/image';
import Icon from '../Icon';
import EventLogo from '../EventLogo';
import { DEFAULT_TYPES, fmtDay } from '../../lib/events';

// Every date from `first` to `last` inclusive (max 31).
function range(first, last) {
  if (!first || !last || last < first) return first ? [first] : [];
  const out = [];
  for (let d = new Date(`${first}T00:00:00Z`); d <= new Date(`${last}T00:00:00Z`) && out.length < 31; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const tzList = (() => {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return ['Asia/Kolkata', 'UTC']; }
})();

const toForm = (ev) => ({
  name: ev?.name || '',
  venue: ev?.venue || '',
  capacity: ev?.capacity ?? '',
  logoUrl: ev?.logo_url || null,
  posterUrl: ev?.poster_url || null,
  timeLabel: ev?.time_label || '',
  days: ev?.days?.length ? ev.days.map(String) : [],
  timezone: ev?.timezone || 'Asia/Kolkata',
  types: ev ? (ev.ticket_types || []).map((t) => ({ id: t.id, name: t.name, people: t.people, mode: t.mode, perks: t.perks || '' })) : DEFAULT_TYPES.map((t) => ({ ...t })),
});

/** Create / edit an event: branding, event days, timezone and ticket types (people, entry rule, perks). */
export default function EventForm({ initial, submitLabel, onSubmit, onCancel }) {
  const [form, setForm] = useState(() => toForm(initial));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [extraDay, setExtraDay] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const pickLogo = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const logoUrl = await fileToLogo(file);
      setForm((f) => ({ ...f, logoUrl }));
      setMsg(null);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  };

  const pickPoster = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const posterUrl = await fileToPoster(file);
      setForm((f) => ({ ...f, posterUrl }));
      setMsg(null);
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    }
  };

  // Days: first/last inputs generate the range; chips fine-tune it.
  const first = form.days[0] || '';
  const last = form.days[form.days.length - 1] || '';
  const setRange = (f, l) => setForm((x) => ({ ...x, days: range(f, l || f) }));
  const removeDay = (d) => setForm((f) => ({ ...f, days: f.days.filter((x) => x !== d) }));
  const addDay = () => {
    if (!extraDay) return;
    setForm((f) => ({ ...f, days: [...new Set([...f.days, extraDay])].sort() }));
    setExtraDay('');
  };

  const setType = (i, patch) => setForm((f) => ({ ...f, types: f.types.map((t, j) => (j === i ? { ...t, ...patch } : t)) }));
  const addType = () => setForm((f) => ({ ...f, types: [...f.types, { name: '', people: 1, mode: 'once', perks: '' }] }));
  const removeType = (i) => setForm((f) => ({ ...f, types: f.types.filter((_, j) => j !== i) }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await onSubmit({
        name: form.name, venue: form.venue, logoUrl: form.logoUrl, posterUrl: form.posterUrl, timeLabel: form.timeLabel, days: form.days, timezone: form.timezone,
        capacity: form.capacity === '' ? null : Number(form.capacity),
        ticketTypes: form.types.map((t) => ({ ...t, people: Number(t.people) || 1 })),
      });
      if (!initial) setForm(toForm(null));
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <div className="logo-edit">
        <EventLogo event={{ name: form.name, logo_url: form.logoUrl }} size={64} />
        <div>
          <label className="btn btn-secondary" style={{ cursor: 'pointer' }}>
            <Icon name="image" size={16} />{form.logoUrl ? 'Change event logo' : 'Upload event logo'}
            <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={pickLogo} />
          </label>
          {form.logoUrl && <button type="button" className="btn btn-secondary" style={{ marginLeft: '.5rem' }} onClick={() => setForm((f) => ({ ...f, logoUrl: null }))}>Remove</button>}
          <div className="muted" style={{ fontSize: '.78rem', marginTop: '.35rem' }}>Event logo: shown under &quot;Organised by&quot; on tickets and in the app. Resized automatically (kept small).</div>
        </div>
      </div>

      <div className="logo-edit">
        {form.posterUrl
          ? <img src={form.posterUrl} alt="Poster" style={{ width: 48, height: 64, objectFit: 'cover', borderRadius: 8 }} />
          : <div className="muted" style={{ width: 48, height: 64, borderRadius: 8, border: '1px dashed var(--border-color)', display: 'grid', placeItems: 'center' }}><Icon name="image" size={18} /></div>}
        <div>
          <label className="btn btn-secondary" style={{ cursor: 'pointer' }}>
            <Icon name="image" size={16} />{form.posterUrl ? 'Change ticket poster' : 'Upload ticket poster'}
            <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={pickPoster} />
          </label>
          {form.posterUrl && <button type="button" className="btn btn-secondary" style={{ marginLeft: '.5rem' }} onClick={() => setForm((f) => ({ ...f, posterUrl: null }))}>Remove</button>}
          <div className="muted" style={{ fontSize: '.78rem', marginTop: '.35rem' }}>Ticket poster: the big square picture on the WhatsApp ticket. Separate from the logo; resized automatically.</div>
        </div>
      </div>

      <label className="label">Event name (label)</label>
      <input className="input" value={form.name} onChange={set('name')} required maxLength={120} placeholder="e.g. Day & Night Fest 2026" />
      <label className="label">Venue</label>
      <input className="input" value={form.venue} onChange={set('venue')} maxLength={200} placeholder="e.g. City Arena, Hall 2" />
      <label className="label">Timing (shown on the ticket)</label>
      <input className="input" value={form.timeLabel} onChange={set('timeLabel')} maxLength={60} placeholder="e.g. 5:00 PM onwards till 10:00 PM" />

      <fieldset className="fieldset">
        <legend>Event days</legend>
        <div style={{ display: 'flex', gap: '.75rem', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 140 }}>
            <label className="label">First day</label>
            <input type="date" className="input" value={first} onChange={(e) => setRange(e.target.value, last >= e.target.value ? last : e.target.value)} />
          </div>
          <div style={{ flex: 1, minWidth: 140 }}>
            <label className="label">Last day</label>
            <input type="date" className="input" value={last} min={first} onChange={(e) => setRange(first || e.target.value, e.target.value)} />
          </div>
        </div>
        <div className="day-chips">
          {form.days.length === 0 && <span className="muted" style={{ fontSize: '.85rem' }}>No days set — tickets are accepted on any date.</span>}
          {form.days.map((d) => (
            <span key={d} className="day-chip">{fmtDay(d)}<button type="button" onClick={() => removeDay(d)} aria-label={`Remove ${d}`}><Icon name="x" size={12} /></button></span>
          ))}
        </div>
        <div style={{ display: 'flex', gap: '.5rem', marginTop: '.6rem' }}>
          <input type="date" className="input compact" value={extraDay} onChange={(e) => setExtraDay(e.target.value)} aria-label="Add a single day" />
          <button type="button" className="btn btn-secondary" onClick={addDay} disabled={!extraDay}><Icon name="plus" size={14} />Add day</button>
        </div>
        <label className="label" style={{ marginTop: '.9rem' }}>Timezone</label>
        <input className="input" list="tz-list" value={form.timezone} onChange={set('timezone')} />
        <datalist id="tz-list">{tzList.map((z) => <option key={z} value={z} />)}</datalist>
        <div className="muted" style={{ fontSize: '.78rem' }}>Used to decide which day a scan belongs to (midnight in this timezone).</div>
      </fieldset>

      <fieldset className="fieldset">
        <legend>Ticket types &amp; perks</legend>
        {form.types.length === 0 && <p className="muted" style={{ fontSize: '.85rem', marginBottom: '.6rem' }}>No ticket types — every ticket admits 1 person once.</p>}
        <div className="types-grid">
          {form.types.map((t, i) => (
            <div key={t.id || i} className="type-row">
              <input className="input compact" placeholder="Name (e.g. Couple)" value={t.name} onChange={(e) => setType(i, { name: e.target.value })} maxLength={40} required aria-label="Ticket type name" />
              <label className="type-people">People<input type="number" min="1" max="50" className="input compact" value={t.people} onChange={(e) => setType(i, { people: e.target.value })} aria-label="People admitted per scan" /></label>
              <select className="input compact" value={t.mode} onChange={(e) => setType(i, { mode: e.target.value })} aria-label="Entry rule">
                <option value="once">One entry, any event day</option>
                <option value="daily">One entry per day</option>
              </select>
              <input className="input compact type-perks" placeholder="Perks (shown to gate staff)" value={t.perks} onChange={(e) => setType(i, { perks: e.target.value })} maxLength={200} aria-label="Perks" />
              <button type="button" className="icon-btn danger" onClick={() => removeType(i)} aria-label="Remove ticket type"><Icon name="trash" /></button>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', marginTop: '.6rem' }}>
          <button type="button" className="btn btn-secondary" onClick={addType}><Icon name="plus" size={14} />Add type</button>
          <button type="button" className="btn btn-secondary" onClick={() => setForm((f) => ({ ...f, types: DEFAULT_TYPES.map((t, i) => ({ ...t, id: f.types[i]?.name === t.name ? f.types[i].id : undefined })) }))}>Use standard types</button>
        </div>
        <div className="muted" style={{ fontSize: '.78rem', marginTop: '.5rem' }}>
          <b>People</b> = how many people one scan admits (Couple 2, Family 4). <b>One entry per day</b> = a pass such as VIP / Complimentary that works once on each event day.
        </div>
      </fieldset>

      <label className="label">Capacity (optional)</label>
      <input type="number" min="0" className="input" value={form.capacity} onChange={set('capacity')} />

      <div style={{ display: 'flex', gap: '.5rem' }}>
        <button className="btn" style={{ flex: 1 }} disabled={busy}>{busy ? 'Saving…' : submitLabel}</button>
        {onCancel && <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>}
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-ok' : 'alert-error'}`} style={{ marginTop: '1rem' }}>{msg.text}</div>}
    </form>
  );
}

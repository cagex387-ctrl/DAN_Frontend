import Icon from '../Icon';
import { ALL_ROLES, GLOBAL_ROLES, CLUB_ROLES, ROLE_LABELS, ROLE_HINTS, CLUB_ROLE_HINTS } from '../../lib/roles';

const toggle = (list, v) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/**
 * Who a person is, and where.
 *
 *   Events - admin / scanner / distributor, per event (or on every event, master-only)
 *   Clubs  - admin / till / waiter / biller, per club
 *
 * `world` limits the editor to one side. The event screens pass 'events' and the club screens
 * 'clubs', so whoever is setting up a gate is never shown a list of waiter roles they do not care
 * about - and the side not shown is left untouched when saved, never cleared.
 *
 * A master switch sits above both and means everything, everywhere.
 */
export default function AccessEditor({ value, onChange, events, clubs = [], canMaster, world }) {
  const set = (patch) => onChange({ ...value, ...patch });
  const showEvents = world !== 'clubs';
  const showClubs = world !== 'events';

  return (
    <div className="access-editor">
      {canMaster && (
        <label className={`role-pick ${value.isMaster ? 'on' : ''}`} style={{ marginBottom: '.6rem' }}>
          <input type="checkbox" checked={value.isMaster} onChange={(e) => set({ isMaster: e.target.checked })} />
          Master admin <span className="muted" style={{ fontWeight: 400 }}>· every event and every club, can create them</span>
        </label>
      )}

      {!value.isMaster && (
        <>
          {showEvents && <EventAccess value={value} set={set} events={events} canMaster={canMaster} solo={!showClubs} />}
          {showClubs && <ClubAccess value={value} set={set} clubs={clubs} solo={!showEvents} />}
          {world && (
            <p className="muted" style={{ fontSize: '.74rem', marginTop: '.5rem' }}>
              {world === 'events'
                ? 'Club roles are set up under Club → Set up → Staff. Saving here leaves them as they are.'
                : 'Event roles are set up under Admin → Users. Saving here leaves them as they are.'}
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ── Events: the ticketed door ──────────────────────────────────────────────
function EventAccess({ value, set, events, canMaster, solo }) {
  const used = new Set(value.rows.map((r) => r.eventId));
  const free = events.filter((e) => !used.has(e.id));

  return (
    <section className={`access-world ${solo ? 'solo' : ''}`}>
      <h4 className="access-world-head"><Icon name="ticket" size={14} />Events <span className="muted">· tickets and the gate</span></h4>

      {canMaster && (
        <div style={{ marginBottom: '.7rem' }}>
          <div className="muted" style={{ fontSize: '.78rem', marginBottom: '.25rem' }}>On ALL events (optional)</div>
          <div className="role-picks small">
            {GLOBAL_ROLES.map((r) => (
              <label key={r} className={`role-pick ${value.globalRoles.includes(r) ? 'on' : ''}`}>
                <input type="checkbox" checked={value.globalRoles.includes(r)} onChange={() => set({ globalRoles: toggle(value.globalRoles, r) })} />{ROLE_LABELS[r]}
              </label>
            ))}
          </div>
        </div>
      )}

      {events.length === 0 ? <p className="muted" style={{ fontSize: '.82rem' }}>No events to give access to.</p> : (
        <>
          <div className="muted" style={{ fontSize: '.78rem', marginBottom: '.25rem' }}>Roles on specific events</div>
          {value.rows.map((row, i) => (
            <div key={row.eventId} className="access-row">
              <select className="input compact" value={row.eventId} aria-label="Event"
                onChange={(e) => set({ rows: value.rows.map((r, j) => (j === i ? { ...r, eventId: e.target.value } : r)) })}>
                {[events.find((e) => e.id === row.eventId), ...free].filter(Boolean).map((ev) => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
              </select>
              <div className="role-picks small" role="group" aria-label="Roles on this event">
                {ALL_ROLES.map((r) => (
                  <label key={r} className={`role-pick ${row.roles.includes(r) ? 'on' : ''}`}>
                    <input type="checkbox" checked={row.roles.includes(r)}
                      onChange={() => set({ rows: value.rows.map((x, j) => (j === i ? { ...x, roles: toggle(x.roles, r) } : x)) })} />{ROLE_LABELS[r]}
                  </label>
                ))}
              </div>
              <button type="button" className="icon-btn danger" onClick={() => set({ rows: value.rows.filter((_, j) => j !== i) })} aria-label="Remove this event" title="Remove this event"><Icon name="x" size={16} /></button>
            </div>
          ))}
          {free.length > 0 && (
            <button type="button" className="btn btn-secondary" style={{ marginTop: '.4rem' }}
              onClick={() => set({ rows: [...value.rows, { eventId: free[0].id, roles: ['scanner'] }] })}>
              <Icon name="plus" size={14} />Add an event
            </button>
          )}
          <Legend roles={ALL_ROLES} hints={ROLE_HINTS} />
        </>
      )}
    </section>
  );
}

// ── Clubs: the floor ───────────────────────────────────────────────────────
function ClubAccess({ value, set, clubs, solo }) {
  const rows = value.clubRows || [];
  const used = new Set(rows.map((r) => r.clubId));
  const free = clubs.filter((c) => !used.has(c.id));

  return (
    <section className={`access-world ${solo ? 'solo' : ''}`}>
      <h4 className="access-world-head"><Icon name="users" size={14} />Clubs <span className="muted">· tables, cards and the till</span></h4>

      {clubs.length === 0 ? (
        <p className="muted" style={{ fontSize: '.82rem' }}>No clubs to give access to yet.</p>
      ) : (
        <>
          {rows.map((row, i) => (
            <div key={row.clubId} className="access-row">
              <select className="input compact" value={row.clubId} aria-label="Club"
                onChange={(e) => set({ clubRows: rows.map((r, j) => (j === i ? { ...r, clubId: e.target.value } : r)) })}>
                {[clubs.find((c) => c.id === row.clubId), ...free].filter(Boolean).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <div className="role-picks small" role="group" aria-label="Roles at this club">
                {CLUB_ROLES.map((r) => (
                  <label key={r} className={`role-pick ${row.roles.includes(r) ? 'on' : ''}`}>
                    <input type="checkbox" checked={row.roles.includes(r)}
                      onChange={() => set({ clubRows: rows.map((x, j) => (j === i ? { ...x, roles: toggle(x.roles, r) } : x)) })} />{ROLE_LABELS[r]}
                  </label>
                ))}
              </div>
              <button type="button" className="icon-btn danger" onClick={() => set({ clubRows: rows.filter((_, j) => j !== i) })} aria-label="Remove this club" title="Remove this club"><Icon name="x" size={16} /></button>
            </div>
          ))}
          {free.length > 0 && (
            <button type="button" className="btn btn-secondary" style={{ marginTop: '.4rem' }}
              onClick={() => set({ clubRows: [...rows, { clubId: free[0].id, roles: ['waiter'] }] })}>
              <Icon name="plus" size={14} />Add a club
            </button>
          )}
          <Legend roles={CLUB_ROLES} hints={CLUB_ROLE_HINTS} />
          <p className="muted" style={{ fontSize: '.76rem', marginTop: '.4rem' }}>
            Keep these apart: whoever tops a card up should not also be the one billing it.
          </p>
        </>
      )}
    </section>
  );
}

function Legend({ roles, hints }) {
  return (
    <dl className="role-legend">
      {roles.map((r) => <div key={r}><dt>{ROLE_LABELS[r]}</dt><dd>{hints[r]}</dd></div>)}
    </dl>
  );
}

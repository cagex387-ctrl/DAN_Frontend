import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useLocation, Navigate } from 'react-router-dom';
import Icon from '../components/Icon';
import ClubPicker from '../components/club/ClubPicker';
import { PanelBoundary, LoadError, SkeletonBlock } from '../components/LoadState';
import { useAuth } from '../contexts/AuthContext';
import { useClubs, useSelectedClub } from '../contexts/clubsContext';
import { useToast } from '../contexts/toastContext';
import { useDialog } from '../hooks/useDialog';
import { canAdminClub, canAuditClub, canRunAuction, canViewClub, isMaster } from '../lib/roles';
import { clubs as clubsApi } from '../lib/club';
import { TablesSection, MenuSection, SettingsSection, ReportSection } from '../components/club/ManagePanels';
import NightSection from '../components/club/NightPanel';
import UsersPanel from '../components/admin/UsersPanel';
import GuestsPanel from '../components/club/GuestsPanel';
import AuctionPanel from '../components/club/AuctionPanel';
import CardListPanel from '../components/club/CardListPanel';

// `admin` marks a section that exists only to CHANGE something. A viewer - the read-only club role -
// is shown everything else, read-only, rather than being locked out of the whole screen: the point
// of that role is for an owner or an accountant to be able to look.
const TABS = [
  ['tables', 'Tables & cards', 'users'],
  ['cards', 'Card list', 'scan'],
  ['guests', 'Guests', 'ticket'],
  ['menu', 'Menu', 'ticket'],
  ['auction', 'Auction', 'flash'],
  ['staff', 'Staff', 'key', 'admin'],
  ['settings', 'Settings', 'shield'],
  ['night', 'Nights', 'calendar'],
  ['report', 'Report', 'chart'],
];

/**
 * Setting up a club: its floor plan, which card sits on which table, the menu and the money rules.
 *
 * This is the club world's own admin screen. It is deliberately NOT a tab inside event
 * Administration - a club has no tickets, no gates and no door, so putting the two in one place was
 * what made them confusing.
 */
export default function ClubManageView() {
  const { user } = useAuth();
  const { clubs: all, status, error, reload } = useClubs();
  const navigate = useNavigate();
  const { search } = useLocation();
  const { tab = 'tables' } = useParams();

  // Clubs this person may read the whole record of: the ones they run, plus the ones they are a
  // viewer at. What they may CHANGE is decided per club below.
  // Plus the clubs whose AUCTION they run: an auctioneer has no audit rights and would otherwise
  // be told they do not work here, on the one screen that is their entire job.
  const clubList = useMemo(
    () => all.filter((c) => canAuditClub(user, c.id) || canRunAuction(user, c.id)),
    [all, user],
  );
  const [clubId, setClubId] = useSelectedClub(clubList);
  const canWrite = canAdminClub(user, clubId);
  const mayAudit = canAuditClub(user, clubId);
  const mayAuction = canRunAuction(user, clubId);
  const onFloor = canViewClub(user, clubId);
  // An auctioneer gets the Auction tab and nothing else. Every other tab reads the club's record,
  // which is exactly what that role is defined not to have.
  const tabs = useMemo(() => TABS.filter(([id, , , need]) => {
    if (id === 'auction') return mayAuction || mayAudit;
    if (need === 'admin') return canWrite;
    return mayAudit;
  }), [canWrite, mayAudit, mayAuction]);

  // Six tabs do not fit a phone, so the strip scrolls - and arriving on Nights or Report put the
  // active tab off the right-hand edge, leaving no visible indication of which section was open.
  // `block: 'nearest'` keeps this to the horizontal strip: it will not yank the page up or down
  // when the tab is already in view vertically.
  useEffect(() => {
    document.getElementById(`clubtab-${tab}`)?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [tab]);

  // An unknown tab - or one this person may not see, such as Staff for a viewer - falls back rather
  // than rendering a panel they have no business in.
  // Falls back to the first tab this person actually has, not to Tables: an auctioneer has no
  // Tables tab, and sending them there was an infinite redirect into a screen they may not read.
  if (tabs.length && !tabs.some(([id]) => id === tab)) {
    return <Navigate to={`/club/manage/${tabs[0][0]}${search}`} replace />;
  }

  const onKeyDown = (e) => {
    const i = tabs.findIndex(([id]) => id === tab);
    const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length
      : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length
        : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    navigate(`/club/manage/${tabs[next][0]}${search}`);
    requestAnimationFrame(() => document.getElementById(`clubtab-${tabs[next][0]}`)?.focus());
  };

  if (status === 'error') return <div className="page"><LoadError what="your clubs" message={error} onRetry={reload} /></div>;
  if (status === 'loading') return <div className="page"><div className="card glass"><SkeletonBlock lines={4} /></div></div>;

  const clubRecord = clubList.find((c) => c.id === clubId);
  const clubName = clubRecord?.name;

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title">{canWrite ? 'Club set-up' : mayAudit ? 'Club records' : 'Auction'}</h1>
        <div className="toolbar" style={{ margin: 0 }}>
          {clubList.length > 0 && <ClubPicker clubs={clubList} value={clubId} onChange={setClubId} style={{ maxWidth: 240 }} />}
          {onFloor && <Link className="btn btn-secondary" to={`/club?club=${clubId}`}><Icon name="users" size={16} />Back to the floor</Link>}
        </div>
      </div>

      <ClubList clubs={all} onChanged={reload} />

      {clubList.length === 0 ? (
        <div className="card glass">
          <p className="muted">
            {isMaster(user)
              ? 'Create a club above to lay out its floor.'
              : 'You do not run a club, you are not a viewer at one, and you are not the auctioneer anywhere. A master admin can give you one of those.'}
          </p>
        </div>
      ) : (
        <>
          <div className="tabs" role="tablist" aria-label="Club set-up sections" onKeyDown={onKeyDown}>
            {tabs.map(([id, name, icon]) => (
              <button key={id} id={`clubtab-${id}`} role="tab" aria-selected={tab === id} aria-controls="club-panel"
                tabIndex={tab === id ? 0 : -1} className={`tab ${tab === id ? 'active' : ''}`}
                onClick={() => navigate(`/club/manage/${id}${search}`)}>
                <Icon name={icon} size={16} />{name}
              </button>
            ))}
          </div>

          <div id="club-panel" role="tabpanel" aria-labelledby={`clubtab-${tab}`} tabIndex={-1}>
            {!canWrite && (
              <p className="muted" style={{ fontSize: '.82rem', marginBottom: '.8rem' }}>
                <Icon name="shield" size={13} /> You are a viewer at {clubName || 'this club'}: everything
                here is readable and nothing can be changed.
              </p>
            )}
            <PanelBoundary resetKey={tab}>
              {tab === 'tables' && <TablesSection clubId={clubId} clubName={clubName} canWrite={canWrite} />}
              {/* Who holds which card. The floor answers "what is happening at table 12"; this
                  answers "where is this guest and what is on their card". */}
              {tab === 'cards' && <CardListPanel clubId={clubId} clubName={clubName} canWrite={canWrite} />}
              {tab === 'guests' && <GuestsPanel clubId={clubId} currency={clubRecord?.currency || 'INR'} canWrite={canWrite} />}
              {tab === 'menu' && <MenuSection clubId={clubId} canWrite={canWrite} />}
              {tab === 'auction' && <AuctionPanel clubId={clubId} canWrite={mayAuction} />}
              {/* The club's own people. The same screen as Admin -> Users, limited to club roles,
                  so a club admin never has to read past a list of gate scanners. */}
              {tab === 'staff' && <UsersPanel world="clubs" />}
              {tab === 'settings' && <SettingsSection clubId={clubId} canWrite={canWrite} />}
              {/* The trading night: where it starts, when it rolls over, and the z-report that
                  freezes it. Separate from Report, which is the club's whole history. */}
              {tab === 'night' && <NightSection clubId={clubId} clubName={clubName} clubRecord={clubRecord} canWrite={canWrite} onClubChanged={reload} />}
              {tab === 'report' && <ReportSection clubId={clubId} clubName={clubName} />}
            </PanelBoundary>
          </div>
        </>
      )}
    </div>
  );
}

/** The clubs themselves. Only a master creates or deletes one; a club admin can rename their own. */
function ClubList({ clubs, onChanged }) {
  const { user } = useAuth();
  const toast = useToast();
  const dialog = useDialog();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: '', venue: '' });
  const master = isMaster(user);

  // This card is renaming, deleting and creating clubs - none of which is why anyone opens Tables,
  // Menu, Staff, Settings, Nights or Report. On a phone it was about 215px of furniture sitting
  // above the tabs on all six of those screens, pushing the actual work below the fold every time.
  // So it starts shut on a phone and open where there is room for it; either way it is one tap.
  // Read once, at mount: this is a sensible starting state, not a layout that has to track resizes.
  const [shown, setShown] = useState(() => {
    try { return !window.matchMedia('(max-width: 768px)').matches; } catch { return true; }
  });

  const create = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) { toast.error('The club needs a name.'); return; }
    try {
      await clubsApi.create({ name: form.name.trim(), venue: form.venue.trim() || undefined });
      setForm({ name: '', venue: '' });
      setOpen(false);
      toast.ok('Club created');
      onChanged();
    } catch (err) { toast.error(err.message); }
  };

  const rename = async (c) => {
    const name = await dialog.prompt({ title: `Rename ${c.name}`, label: 'Name', defaultValue: c.name, required: true, maxLength: 80 });
    if (name === null) return;
    try { await clubsApi.update(c.id, { name }); toast.ok('Renamed'); onChanged(); }
    catch (e) { toast.error(e.message); }
  };

  const remove = async (c) => {
    if (!await dialog.confirm({
      title: `Delete ${c.name}?`,
      message: 'Its tables, cards, menu, bills and ledger go with it. Only possible once every card is settled.',
      confirmLabel: 'Delete the club', danger: true, requireText: c.name,
    })) return;
    try { await clubsApi.remove(c.id); toast.ok('Club deleted'); onChanged(); }
    catch (e) { toast.error(e.message); }
  };

  if (!master && clubs.length <= 1) return null;   // nothing to choose between, nothing to manage

  return (
    <div className="card glass" style={{ marginBottom: '1.25rem' }}>
      <div className="creds-head">
        {/* The button lives inside the heading rather than replacing it, so the card still has a
            real <h3> for anyone navigating by headings. */}
        <h3 className="card-title" style={{ margin: 0 }}>
          <button type="button" className="disclosure" aria-expanded={shown} aria-controls="club-list-body"
            onClick={() => setShown((v) => !v)}>
            <Icon name="right" size={14} />
            Clubs<span className="muted"> ({clubs.length})</span>
          </button>
        </h3>
        {master && (
          // Opening the form also opens the card: on a phone it is shut, and a form that appears
          // inside something collapsed is a button that does nothing.
          <button type="button" className="btn btn-secondary"
            onClick={() => { setOpen((v) => !v); setShown(true); }}>
            <Icon name={open ? 'x' : 'plus'} size={15} />{open ? 'Cancel' : 'New club'}
          </button>
        )}
      </div>

      <div id="club-list-body" hidden={!shown}>
      {open && master && (
        <form className="sheet-form" onSubmit={create} style={{ marginBottom: '.8rem' }}>
          <div className="menu-form">
            <div className="grid-3">
              <label>Name<input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={80} placeholder="e.g. Skybar Lucknow" /></label>
              <label>Venue (optional)<input className="input" value={form.venue} onChange={(e) => setForm({ ...form, venue: e.target.value })} maxLength={120} placeholder="Address or area" /></label>
            </div>
          </div>
          <button className="btn" type="submit"><Icon name="save" size={15} />Create the club</button>
        </form>
      )}

      {clubs.length === 0 ? <p className="muted">No clubs yet.</p> : (
        <ul className="club-list">
          {clubs.map((c) => (
            <li key={c.id}>
              <span className="cl-name">
                <b>{c.name}</b>
                {c.venue && <small className="muted"> · {c.venue}</small>}
                {!c.active && <span className="chip" style={{ marginLeft: '.4rem' }}>closed</span>}
              </span>
              {c.canAdmin && (
                <span className="row-actions">
                  <button className="icon-btn" onClick={() => rename(c)} title="Rename" aria-label={`Rename ${c.name}`}><Icon name="edit" size={15} /></button>
                  {master && <button className="icon-btn danger" onClick={() => remove(c)} title="Delete" aria-label={`Delete ${c.name}`}><Icon name="trash" size={15} /></button>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      </div>
    </div>
  );
}

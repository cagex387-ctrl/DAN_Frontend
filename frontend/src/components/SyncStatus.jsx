import Icon from './Icon';

// Small status pill for the scanner bar: tells staff whether this phone can keep scanning without a signal.
export default function SyncStatus({ sync }) {
  const { reachable, cached, pending, syncing, ready } = sync;

  let tone = 'ok';
  let icon = 'wifi';
  let text = `Ready · ${cached.toLocaleString()}`;
  let title = 'Online. Tickets are saved on this phone, so scanning keeps working if the signal drops.';

  if (!reachable) {
    tone = pending ? 'warn' : 'off';
    icon = 'wifiOff';
    text = pending ? `Offline · ${pending} to sync` : (ready ? 'Offline · scanning' : 'Offline');
    title = ready ? 'No connection. Scans are saved here and upload automatically when the signal returns.' : 'No connection and no saved ticket list yet.';
  } else if (pending) {
    tone = 'warn';
    icon = 'refresh';
    text = syncing ? `Syncing ${pending}…` : `${pending} to sync`;
    title = 'Uploading scans that were captured offline.';
  } else if (!ready) {
    tone = 'warn';
    icon = 'download';
    text = 'Downloading tickets…';
    title = 'Saving the ticket list on this phone for offline use.';
  }

  return (
    <button type="button" className={`sync-pill sync-${tone}`} onClick={sync.syncNow} title={`${title} Tap to sync now.`} aria-label={text}>
      <Icon name={icon} size={14} className={syncing ? 'spin' : ''} />{text}
    </button>
  );
}

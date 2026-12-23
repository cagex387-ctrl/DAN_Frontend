import { useState, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { isClubPath } from '../lib/workspace';
import { useRegisterSW } from 'virtual:pwa-register/react';
import Icon from './Icon';
import { apiUrl } from '../lib/api';
import { netState, netOk, netMessage } from '../lib/net';

/**
 * Shown on every screen the moment a call fails for want of a connection - not only when the phone
 * says it is offline, because venue wifi with a dead uplink says it is online all night. While it is
 * up it checks the server every few seconds and lowers itself as soon as an answer comes back.
 */
export function OfflineBanner() {
  const { pathname } = useLocation();
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const [failed, setFailed] = useState(() => netState());
  const [back, setBack] = useState(false);

  useEffect(() => {
    const up = () => setOnline(true); const down = () => setOnline(false);
    let timer;
    const change = (e) => {
      setFailed(e.detail);
      if (!e.detail) { setBack(true); clearTimeout(timer); timer = setTimeout(() => setBack(false), 2500); }
    };
    window.addEventListener('online', up); window.addEventListener('offline', down);
    window.addEventListener('net:change', change);
    return () => {
      window.removeEventListener('online', up); window.removeEventListener('offline', down);
      window.removeEventListener('net:change', change);
      clearTimeout(timer);
    };
  }, []);

  // Probe while down, so the banner clears on its own instead of waiting for the next tap.
  const isDown = !online || !!failed;
  useEffect(() => {
    if (!isDown) return undefined;
    const t = setInterval(() => {
      fetch(apiUrl('/health'), { cache: 'no-store' }).then((r) => { if (r.ok) netOk(); }, () => {});
    }, 4000);
    return () => clearInterval(t);
  }, [isDown]);

  // The big screen faces the room: a red bar across a projector helps nobody, and it reconnects by itself.
  if (/\/screen$|^\/tv\//.test(pathname)) return null;

  if (!isDown) {
    return back ? (
      <div className="status-bar online" role="status"><Icon name="check" size={16} /><span>Back online.</span></div>
    ) : null;
  }

  const guest = pathname.startsWith('/bid/');
  let text;
  if (failed?.write) text = netMessage({ method: 'POST', timedOut: failed.timedOut });
  else if (guest) text = 'No signal. Prices may be out of date until the connection is back.';
  // The gate queues scans on the phone; the club floor does not and must not pretend otherwise -
  // a balance cannot be checked without the server, so a queued order could overspend a card.
  else if (isClubPath(pathname)) text = 'No connection. Tables, top-ups and bills need the internet — nothing is saved on this phone, so wait for the signal before taking money.';
  else text = 'No connection. Scans are saved on this phone and upload when the connection is back; other screens show the last saved data.';

  return (
    <div className={`status-bar offline ${failed?.write ? 'failed' : ''}`} role="alert" aria-live="assertive">
      <Icon name="wifiOff" size={16} />
      <span>{text}</span>
      {failed?.write && <button type="button" className="icon-btn" onClick={() => netOk()} aria-label="Dismiss"><Icon name="x" size={14} /></button>}
    </div>
  );
}

/**
 * A new version was downloaded in the background. It is never applied by itself, so a scan in progress is never
 * interrupted: the person taps Reload when it suits them.
 */
export function UpdateBar() {
  const { needRefresh: [needRefresh, setNeedRefresh], updateServiceWorker } = useRegisterSW({
    onRegisteredSW(_url, reg) { if (reg) setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000); },
  });
  if (!needRefresh) return null;
  return (
    <div className="status-bar update" role="status">
      <Icon name="refresh" size={16} />
      <span>A new version is ready.</span>
      <button type="button" className="btn" onClick={() => updateServiceWorker(true)}>Reload</button>
      <button type="button" className="icon-btn" onClick={() => setNeedRefresh(false)} aria-label="Later"><Icon name="x" size={14} /></button>
    </div>
  );
}

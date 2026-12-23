import { useState } from 'react';
import Icon from './Icon';
import { useInstall, promptInstall } from '../lib/install';
import Modal from './Modal';

function Steps({ s }) {
  if (s.ios) {
    return (
      <>
        <p className="muted" style={{ marginBottom: '.9rem' }}>
          iPhone and iPad don't show an install pop-up. Add the app to your Home Screen like this:
        </p>
        <ol className="install-steps">
          {s.iosNonSafari && <li>Open this page in <b>Safari</b> (recommended) — or use the browser's Share menu if it offers "Add to Home Screen".</li>}
          <li>Tap the <b>Share</b> button <Icon name="share" size={18} style={{ verticalAlign: '-4px' }} /> at the bottom (or top) of the screen.</li>
          <li>Scroll down and tap <b>Add to Home Screen</b>.</li>
          <li>Tap <b>Add</b>. Open <b>Day &amp; Night</b> from your Home Screen.</li>
        </ol>
        <p className="muted" style={{ fontSize: '.8rem', marginTop: '.9rem' }}>
          Works on iOS 16.4 or newer. The camera works inside the installed app; iPhones can't vibrate, and may ask for camera permission each time the app opens.
        </p>
      </>
    );
  }
  return (
    <>
      <p className="muted" style={{ marginBottom: '.9rem' }}>Your browser didn't offer a one-tap install. Do it from the browser menu:</p>
      <ol className="install-steps">
        <li>Open the browser menu <b>⋮</b> (top-right in Chrome / Edge).</li>
        <li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li>
        <li>Confirm. The app appears on your home screen.</li>
      </ol>
      <p className="muted" style={{ fontSize: '.8rem', marginTop: '.9rem' }}>
        Don't see it? Open this page in <b>Chrome</b>, make sure the address starts with <b>https://</b>, and reload once.
      </p>
    </>
  );
}

/** "Install app" button. Hidden once the app is installed (running standalone). */
export default function InstallButton({ className = 'btn btn-secondary btn-block', label = 'Install app', iconOnly = false }) {
  const s = useInstall();
  const [open, setOpen] = useState(false);
  if (s.installed) return null;

  const click = async () => {
    if (s.canPrompt) await promptInstall();   // Android / desktop: native install dialog
    else setOpen(true);                       // iOS & others: show how
  };

  return (
    <>
      {iconOnly ? (
        <button type="button" className="icon-btn" onClick={click} title={label} aria-label={label}><Icon name="download" /></button>
      ) : (
        <button type="button" className={className} onClick={click}><Icon name="download" size={16} />{label}</button>
      )}
      {open && (
        <Modal label="Install the app" onClose={() => setOpen(false)}>
          <div className="sheet-head" style={{ justifyContent: 'space-between' }}>
            <h2>Install the app</h2>
            <button className="icon-btn" onClick={() => setOpen(false)} aria-label="Close"><Icon name="x" /></button>
          </div>
          <Steps s={s} />
          <div className="sheet-actions" style={{ marginTop: '1rem' }}>
            <button type="button" className="btn" onClick={() => setOpen(false)} data-autofocus>Got it</button>
          </div>
        </Modal>
      )}
    </>
  );
}

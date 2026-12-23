import { useEffect, useRef, useState } from 'react';
import Icon from './Icon';
import { TICKET_FORMATS } from '../lib/scanFormats';

const TICK_MS = 60;

/**
 * Detector selection:
 *  - Android/Chrome: the browser's native, hardware-accelerated BarcodeDetector.
 *  - iOS Safari / others: ZXing-C++ compiled to WebAssembly (far more accurate on 1D barcodes than
 *    the old pure-JS decoder). Loaded lazily, so it never costs anything on devices that don't need it.
 */
async function createDetector(formats) {
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      if (formats.every((f) => supported.includes(f))) return new window.BarcodeDetector({ formats });
    } catch { /* fall through to WASM */ }
  }
  const [{ BarcodeDetector, prepareZXingModule }, wasm] = await Promise.all([
    import('barcode-detector/ponyfill'),
    import('../../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm?url'),
  ]);
  prepareZXingModule({
    overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasm.default : prefix + path) },
    fireImmediately: true,
  });
  return new BarcodeDetector({ formats });
}

function friendlyError(err) {
  const name = err?.name;
  if (!navigator.mediaDevices?.getUserMedia) return 'This page must be opened over HTTPS to use the camera.';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Camera permission was denied. Allow camera access for this site in your browser settings.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device.';
  if (name === 'NotReadableError') return 'The camera is in use by another app. Close it and retry.';
  return String(err?.message || err || 'Unknown camera error');
}

/**
 * `formats` is what this camera may read; the two worlds pass different lists (see lib/scanFormats).
 * It is joined into a string for the effect's dependency list, because an array literal from the
 * caller is a new identity on every render and would restart the camera continuously.
 */
export default function TicketScanner({ onScanSuccess, isProcessing, formats = TICKET_FORMATS }) {
  const videoRef = useRef(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [torch, setTorch] = useState({ available: false, on: false });
  const trackRef = useRef(null);

  // Always call the latest handler / pause flag without restarting the camera.
  const handlerRef = useRef(onScanSuccess);
  const pausedRef = useRef(isProcessing);
  useEffect(() => { handlerRef.current = onScanSuccess; }, [onScanSuccess]);
  useEffect(() => { pausedRef.current = isProcessing; }, [isProcessing]);

  const formatKey = formats.join(',');
  const qrOnly = formatKey === 'qr_code';

  useEffect(() => {
    let stopped = false;
    let stream = null;
    let timer = null;
    let busy = false;
    let last = { text: '', t: 0 };

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('no-media');
        const [detector, media] = await Promise.all([
          createDetector(formatKey.split(',')),
          navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          }),
        ]);
        stream = media;
        if (stopped) { media.getTracks().forEach((t) => t.stop()); return; }

        const video = videoRef.current;
        video.srcObject = media;
        video.setAttribute('playsinline', '');   // required by iOS to render inline
        video.muted = true;
        await video.play();

        const track = media.getVideoTracks()[0];
        trackRef.current = track;
        const caps = track.getCapabilities?.() || {};
        try { if (caps.focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch { /* optional */ }
        setTorch({ available: !!caps.torch, on: false });
        setReady(true);

        const tick = async () => {
          if (stopped) return;
          if (!pausedRef.current && !busy && video.readyState >= 2) {
            busy = true;
            try {
              const codes = await detector.detect(video);
              if (codes.length && !stopped) {
                const { rawValue, format } = codes[0];
                if (rawValue) {
                  // 1D barcodes: require the same value twice in a row to rule out misreads. QR is accepted at once.
                  const now = Date.now();
                  const confirmed = format === 'qr_code' || (last.text === rawValue && now - last.t < 1500);
                  last = { text: rawValue, t: now };
                  if (confirmed) handlerRef.current?.(rawValue);
                }
              }
            } catch { /* a bad frame — try the next one */ }
            busy = false;
          }
          timer = setTimeout(tick, TICK_MS);
        };
        tick();
      } catch (err) {
        if (!stopped) setError(friendlyError(err));
      }
    })();

    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      trackRef.current = null;
    };
  }, [formatKey]);

  const toggleTorch = async () => {
    const next = !torch.on;
    try {
      await trackRef.current?.applyConstraints({ advanced: [{ torch: next }] });
      setTorch((t) => ({ ...t, on: next }));
    } catch { /* not supported on this camera */ }
  };

  if (error) {
    return (
      <div className="card" style={{ textAlign: 'center', padding: '2rem', maxWidth: 560 }}>
        <h3 style={{ color: 'var(--error-color)', marginBottom: '.75rem' }}>Camera unavailable</h3>
        <p className="muted">{error}</p>
        <button className="btn" style={{ marginTop: '1rem' }} onClick={() => location.reload()}>Retry</button>
      </div>
    );
  }

  return (
    <div className="scanner-container">
      <video ref={videoRef} playsInline muted autoPlay />
      {!ready && <div className="scanner-loading"><span className="spinner" />Starting camera…</div>}
      {/* A QR code is square, so the guide is too - aiming a wide 1D frame at one makes people
          hold the card further away than they need to. */}
      <div className="scanner-overlay"><div className={`scanner-target ${qrOnly ? 'square' : ''}`} /></div>
      {torch.available && (
        <button type="button" className={`torch ${torch.on ? 'on' : ''}`} onClick={toggleTorch} aria-label="Toggle flashlight" aria-pressed={torch.on}>
          <Icon name="flash" />
        </button>
      )}
    </div>
  );
}

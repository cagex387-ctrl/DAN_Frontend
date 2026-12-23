// Scan feedback: every outcome sounds and vibrates differently so staff can tell
// them apart without looking at the screen.
//
//   success   → rising two-tone chime · one short buzz
//   duplicate → two mid beeps         · two pulses
//   invalid   → long low buzz         · three long pulses
//   error     → same as invalid
//
// Browsers only allow audio after a user gesture, so unlock() is called on the first tap.
// iOS Safari has no vibration API (navigator.vibrate is undefined) — sound still works there.

const KEY = 'dan_sound';
let ctx = null;

export const isSoundOn = () => {
  try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; }
};
export const setSoundOn = (on) => {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* ignore */ }
  if (on) unlock();
};

export function unlock() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!ctx && AC) ctx = new AC();
    if (ctx?.state === 'suspended') ctx.resume();
  } catch { /* audio unavailable */ }
}

function tone(freq, start, dur, type = 'sine', gain = 0.3) {
  if (!ctx) return;
  const t0 = ctx.currentTime + start;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

const PROFILES = {
  success:   { vibrate: [80],                       play: () => { tone(880, 0, 0.09); tone(1320, 0.09, 0.14); } },
  duplicate: { vibrate: [100, 70, 100],             play: () => { tone(520, 0, 0.12, 'square', 0.18); tone(520, 0.18, 0.12, 'square', 0.18); } },
  invalid:   { vibrate: [260, 90, 260, 90, 260],    play: () => tone(170, 0, 0.55, 'sawtooth', 0.28) },
  error:     { vibrate: [260, 90, 260, 90, 260],    play: () => tone(170, 0, 0.55, 'sawtooth', 0.28) },
};

export function feedback(kind) {
  const p = PROFILES[kind] || PROFILES.error;
  try { navigator.vibrate?.(p.vibrate); } catch { /* unsupported */ }
  if (!isSoundOn()) return;
  try {
    unlock();
    p.play();
  } catch { /* never let feedback break scanning */ }
}

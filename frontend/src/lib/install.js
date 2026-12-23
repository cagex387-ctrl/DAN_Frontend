// "Install app" support.
//  - Android / desktop Chrome & Edge fire `beforeinstallprompt`; we keep that event and replay it from our own button
//    (Chrome only shows its banner occasionally and never again after a dismissal).
//  - iOS has no install prompt at all: the only way is Safari's Share -> "Add to Home Screen", so we show instructions.
// The listeners are registered when this module is imported (main.jsx), early enough not to miss the event.
import { useSyncExternalStore } from 'react';

const standaloneNow = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;

const ua = navigator.userAgent || '';
export const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isIOSChrome = isIOS && /CriOS|FxiOS|EdgiOS/.test(ua);

let deferred = null;
let installed = standaloneNow();
const listeners = new Set();
const compute = () => ({ installed, canPrompt: !!deferred, ios: isIOS, iosNonSafari: isIOSChrome });
let snapshot = compute();
const emit = () => { snapshot = compute(); listeners.forEach((l) => l()); };

window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; emit(); });
window.addEventListener('appinstalled', () => { installed = true; deferred = null; emit(); });
window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', () => { installed = standaloneNow(); emit(); });

export async function promptInstall() {
  if (!deferred) return 'unavailable';
  deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null; // a prompt can only be used once
  emit();
  return outcome;
}

const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
export const useInstall = () => useSyncExternalStore(subscribe, () => snapshot);

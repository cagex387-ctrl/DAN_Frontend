// How the app looks, in two independent dimensions:
//   theme   - light or dark (light = high-contrast for sunlight at outdoor gates)
//   palette - which colour family: `default` (the Day & Night cyan) or `club` (the venue's maroon & gold)
// The palette belongs to the club side only. The events side (door scanning, tickets) is always the
// Day & Night cyan; club pages (/club..., /bid/...) wear maroon & gold unless this device was
// explicitly switched back to cyan in club Settings.
// Both live on <html> as data attributes and are read straight back out of localStorage by a tiny
// script in index.html before first paint, so there is no flash of the wrong colours on load.
// Each is a device preference, not an account setting: the projector, the till tablet and a
// manager's phone can all be set differently, which is the point.
import { useEffect, useSyncExternalStore } from 'react';

const KEY = 'dan_theme';
const PKEY = 'dan_palette';

// The browser chrome colour (Android address bar, iOS status bar). Must match --bg for each
// combination, or the PWA gets a visible seam above the header.
const COLORS = {
  default: { light: '#f5f8fb', dark: '#060d14' },
  club: { light: '#fdf6ec', dark: '#2a0509' },
};

export function getTheme() {
  try { const v = localStorage.getItem(KEY); if (v === 'light' || v === 'dark') return v; } catch { /* storage blocked */ }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

// Club pages: the venue's own surfaces. Kept in step with the pre-paint script in index.html.
export const isClubSurface = (pathname) => /^\/(club|bid)(\/|$)/.test(pathname);

// The club palette preference for this device - maroon & gold unless someone chose otherwise.
export function getPalette() {
  try { const v = localStorage.getItem(PKEY); if (v === 'default') return v; } catch { /* storage blocked */ }
  return 'club';
}

// What the page at `pathname` should actually wear.
export const paletteFor = (pathname = window.location.pathname) => (isClubSurface(pathname) ? getPalette() : 'default');

export function applyTheme(theme, palette = paletteFor()) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.palette = palette;
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', (COLORS[palette] || COLORS.default)[theme]);
}

export function setTheme(theme) {
  try { localStorage.setItem(KEY, theme); } catch { /* ignore */ }
  applyTheme(theme);
  window.dispatchEvent(new Event('themechange'));
}

export function setPalette(palette) {
  try { localStorage.setItem(PKEY, palette); } catch { /* ignore */ }
  applyTheme(getTheme());
  window.dispatchEvent(new Event('themechange'));
}

export const toggleTheme = () => setTheme(getTheme() === 'light' ? 'dark' : 'light');

applyTheme(getTheme());

// Some surfaces are not the device owner's to configure. The guest bidding page opens on a stranger's
// phone, which has no settings screen and never will, and it is the venue's public face for the
// evening - so it wears the venue's colours whatever this browser last chose, and puts the choice
// back on the way out. Light or dark is left alone: that is the phone's own business.
export function useForcedPalette(palette) {
  useEffect(() => {
    const was = document.documentElement.dataset.palette || 'default';
    applyTheme(getTheme(), palette);
    return () => applyTheme(getTheme(), was);
  }, [palette]);
}

const subscribe = (cb) => { window.addEventListener('themechange', cb); return () => window.removeEventListener('themechange', cb); };
export const useTheme = () => useSyncExternalStore(subscribe, getTheme);
export const usePalette = () => useSyncExternalStore(subscribe, getPalette);

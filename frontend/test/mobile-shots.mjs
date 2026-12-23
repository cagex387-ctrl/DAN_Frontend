// Photographs the club screens at phone width, so a layout regression is something you can see
// rather than something a waiter reports on a Saturday night.
//
//   npm run shots                        every screen, 390x844 (iPhone 14)
//   npm run shots -- floor card-bill     only those screens
//   npm run shots -- --width=360         a narrower phone
//   npm run shots -- --full              the whole page, not just the first screen
//   npm run shots -- --theme=light       light theme (default is dark: it is a nightclub)
//   npm run shots -- --out=../shots-before      somewhere else, to diff against afterwards
//   npm run shots -- --base=http://localhost:4173   against `vite preview` instead of the dev server
//
// Needs only the Vite dev server. The API comes from test/fixtures.mjs, so there is no database, no
// service-role key and nothing written anywhere - and the picture is the same every run, which is
// the whole point of a screenshot you intend to compare.
//
// Use `npm run audit:mobile` for the measurements; this is for looking.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { CLUB_ID, installFixtures } from './fixtures.mjs';
import { screenNames, pick, CAMERA_ARGS } from './screens.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const WIDTH = Number(flag('width', 390));
const HEIGHT = Number(flag('height', 844));
const BASE = flag('base', 'http://localhost:5173').replace(/\/$/, '');
const FULL = args.includes('--full');
const THEME = flag('theme', 'dark');
const OUT = path.resolve(flag('out', path.join(import.meta.dirname, 'shots')));
const only = args.filter((a) => !a.startsWith('--'));

const wanted = pick(only);
if (!wanted.length) {
  console.error(`No screen called ${only.join(', ')}. There is: ${screenNames()}`);
  process.exit(1);
}

fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ args: CAMERA_ARGS });
try {
  console.log(`${WIDTH}x${HEIGHT}${FULL ? ', full page' : ''}, ${THEME} -> ${OUT}\n`);

  for (const screen of wanted) {
    // A fresh context per screen: the role is baked into the fixtures at install time, and the till
    // is signed in as somebody else entirely.
    const ctx = await browser.newContext({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      permissions: ['camera'],
    });
    const page = await ctx.newPage();
    await installFixtures(page, { role: screen.role || 'admin', ...(screen.fixtures || {}) });
    // index.html reads the theme before first paint, so it must be set before the first load.
    await page.addInitScript((t) => { try { localStorage.setItem('dan_theme', t); } catch { /* blocked */ } }, THEME);

    try {
      // Not networkidle: the floor re-reads itself every 8s, so the network never goes quiet there.
      await page.goto(BASE + screen.path(CLUB_ID), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(screen.waitFor, { timeout: 15000 });
      await page.waitForTimeout(800);          // let skeletons settle into real content
      if (screen.act) await screen.act(page);
    } catch (e) {
      console.warn(`  ${screen.name}: ${String(e.message).split('\n')[0].slice(0, 90)} - shooting it anyway`);
    }

    const file = path.join(OUT, `${screen.name}.png`);
    await page.screenshot({ path: file, fullPage: FULL });
    console.log(`  ${screen.name} -> ${path.basename(file)}`);
    await ctx.close();
  }
} finally {
  await browser.close();
}

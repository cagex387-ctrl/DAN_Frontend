// Measures every club screen at phone widths and names what does not fit.
//
//   npm run audit:mobile                     every screen at 320, 360, 390, 440
//   npm run audit:mobile -- floor card-bill  only those
//   npm run audit:mobile -- --widths=360     one width
//   npm run audit:mobile -- --theme=light
//
// Needs only the Vite dev server (npm run dev). The API is stubbed from test/fixtures.mjs, so this
// runs with no database, no credentials and no writes anywhere.
//
// Why measure instead of reading the CSS: three times in this project a confident reading of the
// stylesheet was wrong. Controls that looked merely scrollable were entirely off-screen; a sheet
// that looked like a min-width problem was a header problem two levels up. The browser is the only
// authority on what a phone shows, so the browser is asked.
//
// What it reports, per screen and width:
//   PAGE SCROLLS SIDEWAYS  documentElement is wider than the viewport. Always a bug on a phone.
//   clipped                an element extends past the right edge with no scroller to reach it,
//                          i.e. content a finger cannot get to.
//   small target           an interactive element under 44x44 CSS px, which is the smallest thing
//                          a thumb hits reliably (the WCAG 2.5.5 figure).
//   overlap                two text boxes sharing pixels - the signature of a grid row that has
//                          been given less width than its cells need.
import { chromium } from 'playwright';
import { CLUB_ID, installFixtures } from './fixtures.mjs';
import { screenNames, pick, CAMERA_ARGS } from './screens.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const WIDTHS = flag('widths', '320,360,390,440').split(',').map(Number);
const HEIGHT = Number(flag('height', 844));
const BASE = flag('base', 'http://localhost:5173').replace(/\/$/, '');
const THEME = flag('theme', 'dark');
const only = args.filter((a) => !a.startsWith('--'));

const wanted = pick(only);
if (!wanted.length) {
  console.error(`No screen called ${only.join(', ')}. There is: ${screenNames()}`);
  process.exit(1);
}

// Runs inside the page. Everything it needs has to be in here - it cannot close over module scope.
function measure(vw) {
  const inScroller = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o === 'auto' || o === 'scroll') return true;
    }
    return false;
  };
  const describe = (el) => {
    const cls = String(el.className || '').split(/\s+/).filter(Boolean).slice(0, 3).join('.');
    const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 34);
    return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${text ? ` "${text}"` : ''}`;
  };

  // Content under a fixed or sticky bar is SUPPOSED to slide beneath it. Comparing the two
  // produces an overlap on every screen and tells you nothing, so those subtrees sit out the
  // overlap check (they are still checked for clipping, where they can genuinely be at fault).
  const pinned = (el) => {
    for (let p = el; p; p = p.parentElement) {
      const pos = getComputedStyle(p).position;
      if (pos === 'fixed' || pos === 'sticky') return true;
    }
    return false;
  };

  const clipped = [];
  const small = [];
  const boxes = [];

  for (const el of document.querySelectorAll('body *')) {
    const b = el.getBoundingClientRect();
    if (b.width <= 0 || b.height <= 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;

    // Past the right edge, and not inside something you can swipe.
    if (b.right > vw + 1 && !inScroller(el)) {
      clipped.push({ what: describe(el), right: Math.round(b.right), over: Math.round(b.right - vw) });
    }

    // Thumb-sized? Only for things that are actually tapped - and the thing that is tapped is not
    // always the element itself. A checkbox inside its own <label> is hit anywhere on the label, so
    // a 20px box inside a 44px label is fine; flagging it would only teach you to skim past this
    // report. Tabs are excluded for the same reason: `.tabs` has its own 44px rule by role.
    const tappable = el.matches('button, a[href], input:not([type="hidden"]), select, textarea, [role="tab"], [role="button"]');
    const label = el.closest('label');
    const target = label && label.contains(el) ? label.getBoundingClientRect() : b;
    if (tappable && (target.width < 44 || target.height < 44) && !el.closest('.tabs')) {
      small.push({ what: describe(el), size: `${Math.round(target.width)}x${Math.round(target.height)}` });
    }

    // Leaf text nodes only: a parent always overlaps its child, which is not a fault.
    //
    // getClientRects(), not getBoundingClientRect(): an inline element that wraps across two lines
    // has ONE bounding rect spanning both of them, which runs straight through whatever sits beside
    // it on either line. That is how `<b>name</b> <small>· venue</small>` reads as an overlap when
    // it is merely wrapped. The per-line boxes are what is actually painted, so they are what gets
    // compared.
    if (!el.children.length && (el.textContent || '').trim() && !pinned(el)) {
      boxes.push({ el, rects: [...el.getClientRects()] });
    }
  }

  const overlaps = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const c = boxes[j];
      if (a.el.contains(c.el) || c.el.contains(a.el)) continue;
      let hit = false;
      for (const ra of a.rects) {
        for (const rc of c.rects) {
          const w = Math.min(ra.right, rc.right) - Math.max(ra.left, rc.left);
          const h = Math.min(ra.bottom, rc.bottom) - Math.max(ra.top, rc.top);
          // 3px of slack: sub-pixel rounding and font metrics routinely produce a 1px kiss.
          if (w > 3 && h > 3) { hit = true; break; }
        }
        if (hit) break;
      }
      if (hit) overlaps.push(`${describe(a.el)}  ×  ${describe(c.el)}`);
    }
  }

  return {
    docWidth: document.documentElement.scrollWidth,
    docHeight: document.documentElement.scrollHeight,
    clipped: clipped.slice(0, 6),
    small: small.slice(0, 6),
    overlaps: [...new Set(overlaps)].slice(0, 4),
  };
}

const browser = await chromium.launch({ args: CAMERA_ARGS });
let problems = 0;
try {
  for (const width of WIDTHS) {
    console.log(`\n${'='.repeat(64)}\n  ${width} x ${HEIGHT}, ${THEME}\n${'='.repeat(64)}`);

    for (const screen of wanted) {
      const ctx = await browser.newContext({
        viewport: { width, height: HEIGHT },
        isMobile: true,
        hasTouch: true,
        permissions: ['camera'],
      });
      const page = await ctx.newPage();
      await installFixtures(page, { role: screen.role || 'admin', ...(screen.fixtures || {}) });
      // index.html reads the theme before first paint, so it must be set before the first load.
      await page.addInitScript((t) => { try { localStorage.setItem('dan_theme', t); } catch { /* blocked */ } }, THEME);

      let note = '';
      try {
        // Not networkidle: the floor re-reads itself every 8s, so the network never goes quiet.
        await page.goto(BASE + screen.path(CLUB_ID), { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(screen.waitFor, { timeout: 15000 });
        await page.waitForTimeout(700);
        if (screen.act) await screen.act(page);
      } catch (e) {
        note = ` [could not reach it: ${String(e.message).split('\n')[0].slice(0, 70)}]`;
      }

      const r = await page.evaluate(measure, width);
      const sideways = r.docWidth > width + 1;
      const bad = sideways || r.clipped.length || r.overlaps.length;
      problems += (sideways ? 1 : 0) + r.clipped.length + r.overlaps.length;

      const head = `${bad ? 'FAIL' : 'ok  '}  ${screen.name.padEnd(16)} doc=${String(r.docWidth).padStart(4)} h=${String(r.docHeight).padStart(5)}`;
      console.log(head + (sideways ? `  <-- PAGE SCROLLS SIDEWAYS by ${r.docWidth - width}px` : '') + note);

      for (const c of r.clipped) console.log(`        clipped +${c.over}px  ${c.what}`);
      for (const o of r.overlaps) console.log(`        overlap        ${o}`);
      for (const s of r.small) console.log(`        small target ${s.size}  ${s.what}`);

      await ctx.close();
    }
  }
} finally {
  await browser.close();
}

console.log(`\n${problems === 0 ? 'Nothing overflows, nothing overlaps.' : `${problems} layout problem(s) above.`}`);
process.exit(problems === 0 ? 0 : 1);

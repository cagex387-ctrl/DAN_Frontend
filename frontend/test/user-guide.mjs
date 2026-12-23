// Build the PDF user guides into "User Guide/" at the repository root.
//
//   npm run dev                 (in another terminal - the screenshots come from the dev server)
//   npm run guides
//
// The words are in test/user-guide-content.mjs. The pictures are taken fresh every time with the
// fixture data from test/fixtures.mjs, so the guides always show the app as it is now - and never a
// real guest, card or phone number. The screenshots live in a temporary folder and are deleted once
// the PDFs are written; only the PDFs are kept.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { GUIDES } from './user-guide-content.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT = path.join(ROOT, 'User Guide');
const SHOTS = fs.mkdtempSync(path.join(os.tmpdir(), 'dan-guide-'));
const LOGO = fs.readFileSync(path.join(ROOT, 'frontend', 'public', 'brand-logo.png')).toString('base64');
const EDITION = new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });

// ── 1. The pictures ─────────────────────────────────────────────────────────
const phone = new Set(); const wide = new Set();
for (const g of GUIDES) for (const s of g.sections) for (const n of s.shots || []) (s.landscape ? wide : phone).add(n);
const shoot = (names, width, height, dir) => {
  if (!names.size) return;
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'mobile-shots.mjs'), ...names,
    `--width=${width}`, `--height=${height}`, `--out=${dir}`], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('Taking the screenshots failed - is the dev server running (npm run dev)?');
};
shoot(phone, 390, 844, path.join(SHOTS, 'phone'));
shoot(wide, 1280, 720, path.join(SHOTS, 'wide'));
// PNG screenshots are several times the size of a JPEG that looks the same on paper, and these PDFs
// get sent around on WhatsApp. Re-encoded in the browser, so the builder needs nothing installed.
const jpeg = {};
async function toJpeg(browser) {
  const page = await browser.newPage();
  for (const dir of ['phone', 'wide']) {
    const d = path.join(SHOTS, dir);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.png'))) {
      const b64 = fs.readFileSync(path.join(d, f)).toString('base64');
      const out = await page.evaluate(async (src) => {
        const im = new Image(); im.src = src; await im.decode();
        const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
        c.getContext('2d').drawImage(im, 0, 0);
        return c.toDataURL('image/jpeg', 0.8);
      }, `data:image/png;base64,${b64}`);
      jpeg[`${dir}/${f.replace(/\.png$/, '')}`] = out;
    }
  }
  await page.close();
}
const img = (name, landscape) => jpeg[`${landscape ? 'wide' : 'phone'}/${name}`] || null;

// ── 2. The pages ────────────────────────────────────────────────────────────
const CSS = `
@page { size: A4; margin: 16mm 15mm 18mm; }
* { box-sizing: border-box; }
body { font-family: 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif; color: #2b1a1c; font-size: 10.5pt; line-height: 1.5; margin: 0; }
.cover { height: 261mm; padding: 22mm 18mm; color: #f7ead3; page-break-after: always; border-radius: 5mm;
  background: radial-gradient(120% 80% at 50% 0%, #7a1020 0%, #3a0a12 55%, #1f0407 100%); display: flex; flex-direction: column; }
.cover .contents { margin-top: 8mm; color: #f1dfc4; }
.cover .contents b { display: block; color: #e8c86a; letter-spacing: .14em; text-transform: uppercase; font-size: 8.5pt; margin-bottom: 2mm; }
.cover .contents ol { margin: 0; padding-left: 5mm; font-size: 10.5pt; line-height: 1.75; }
.cover img { height: 22mm; width: auto; align-self: flex-start; }
.cover .kicker { color: #e8c86a; letter-spacing: .18em; text-transform: uppercase; font-size: 10pt; font-weight: 700; }
.cover h1 { font-size: 34pt; line-height: 1.1; margin: 4mm 0 6mm; color: #fff; }
.cover .intro { font-size: 13pt; max-width: 150mm; color: #f1dfc4; }
.cover .rule { height: 1.2mm; width: 40mm; background: linear-gradient(90deg, #f7e08f, #c49a2c); margin: 10mm 0 5mm; border-radius: 1mm; }
.cover .ed { font-size: 9.5pt; color: #cdb99a; }
h2 { font-size: 16pt; color: #6b0f1d; margin: 0 0 3mm; padding-bottom: 2mm; border-bottom: .6mm solid #e3c67a; }
h4 { margin: 4mm 0 1mm; color: #6b0f1d; font-size: 11pt; }
section { break-inside: avoid; page-break-inside: avoid; margin: 0 0 9mm; }
section.long { break-inside: auto; page-break-inside: auto; }
.row { display: grid; grid-template-columns: 1fr auto; gap: 7mm; align-items: start; }
.shots { display: flex; gap: 4mm; }
figure { margin: 0; }
.phone { width: 52mm; border: 2.2mm solid #1d1416; border-radius: 6mm; overflow: hidden; background: #000; box-shadow: 0 1.5mm 4mm rgba(0,0,0,.18); }
.phone img { width: 100%; display: block; }
.two .phone { width: 46mm; }
.wide { width: 100%; margin-top: 3mm; border: 1.6mm solid #1d1416; border-radius: 3mm; overflow: hidden; }
.wide img { width: 100%; display: block; }
figcaption { font-size: 8.5pt; color: #7a6a6c; margin-top: 2mm; max-width: 100mm; }
ol, ul { padding-left: 6mm; margin: 1mm 0 2mm; }
li { margin: .8mm 0; }
p { margin: 1.5mm 0; }
.tip, .warn { border-left: 1.2mm solid #c49a2c; background: #fbf4e3; padding: 2mm 3mm; border-radius: 0 2mm 2mm 0; }
.warn { border-left-color: #b42318; background: #fdecea; }
table.t { border-collapse: collapse; width: 100%; margin: 2mm 0; font-size: 9.8pt; }
table.t th, table.t td { border: .3mm solid #e6d6c4; padding: 1.6mm 2.2mm; text-align: left; vertical-align: top; }
table.t th { background: #6b0f1d; color: #fff; font-weight: 600; }
table.t tr:nth-child(even) td { background: #fbf6ef; }
small { color: #7a6a6c; }
`;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function sectionHtml(s) {
  const pics = (s.shots || []).map((n) => img(n, s.landscape)).filter(Boolean);
  const long = !pics.length && s.body.length > 1800;
  if (s.landscape && pics.length) {
    return `<section><h2>${esc(s.title)}</h2>${s.body}${pics.map((p) => `<div class="wide"><img src="${p}"></div>`).join('')}
      ${s.caption ? `<figcaption>${esc(s.caption)}</figcaption>` : ''}</section>`;
  }
  if (!pics.length) return `<section class="${long ? 'long' : ''}"><h2>${esc(s.title)}</h2>${s.body}</section>`;
  return `<section><h2>${esc(s.title)}</h2>
    <div class="row${pics.length > 1 ? ' two' : ''}">
      <div>${s.body}</div>
      <figure><div class="shots">${pics.map((p) => `<div class="phone"><img src="${p}"></div>`).join('')}</div>
        ${s.caption ? `<figcaption>${esc(s.caption)}</figcaption>` : ''}</figure>
    </div></section>`;
}

function guideHtml(g) {
  // The contents go on the cover: a page of its own for five lines is a page of paper for nothing.
  const contents = `<div class="contents"><b>In this guide</b><ol>${g.sections
    .map((s) => `<li>${esc(s.title.replace(/^\d+\.\s*/, ''))}</li>`).join('')}</ol></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(g.title)}</title><style>${CSS}</style></head><body>
    <div class="cover">
      <img src="data:image/png;base64,${LOGO}" alt="">
      <div class="kicker" style="margin-top:auto">${g.guest ? 'Guest manual' : `Staff guide · ${esc(g.role)}`}</div>
      <h1>${esc(g.title)}</h1>
      <div class="intro">${esc(g.intro)}</div>
      <div class="rule"></div>
      <div class="ed">DAN · ${EDITION}</div>
      ${contents}
    </div>
    ${g.sections.map(sectionHtml).join('\n')}
  </body></html>`;
}

// ── 3. The PDFs ─────────────────────────────────────────────────────────────
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
try {
  await toJpeg(browser);
  for (const g of GUIDES) {
    const page = await browser.newPage();
    await page.setContent(guideHtml(g), { waitUntil: 'load' });
    const file = path.join(OUT, `${g.file}.pdf`);
    await page.pdf({
      path: file, format: 'A4', printBackground: true, displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="font-size:7.5pt;color:#8a7a7c;width:100%;padding:0 15mm;display:flex;justify-content:space-between;font-family:Segoe UI,sans-serif">
        <span>DAN · ${esc(g.title)}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
      margin: { top: '16mm', bottom: '18mm', left: '15mm', right: '15mm' },
    });
    console.log(`  ${path.basename(file)}  ${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
    await page.close();
  }
} finally {
  await browser.close();
  fs.rmSync(SHOTS, { recursive: true, force: true });   // the pictures live only inside the PDFs
}
console.log(`\nWritten to ${OUT}`);

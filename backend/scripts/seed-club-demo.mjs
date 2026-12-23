// Demo floor and menu for a club, so the app can be shown and tried on something that looks like a
// real venue instead of an empty grid.
//
//   node backend/scripts/seed-club-demo.mjs                # the only club, if there is just one
//   node backend/scripts/seed-club-demo.mjs "DAN TEST"     # by name (or by club id)
//   node backend/scripts/seed-club-demo.mjs --dry          # show what it would do, change nothing
//
// IDEMPOTENT, and additive only. It never edits or deletes anything that is already there: a menu
// item whose name exists is skipped, and each zone is topped up to its target rather than re-seeded.
// That matters because this points at the same database as the live app - the one club in it has a
// real card with a real ledger behind it, and a seed script is not worth losing that over.
//
// Prices are in paise, as everywhere else in this codebase. Never floats for money.
import fs from 'node:fs';
import path from 'node:path';

const envPath = path.join(import.meta.dirname, '..', '.env');
const env = Object.fromEntries(
  (fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '')
    .split('\n').map((l) => l.trim().match(/^([A-Z_]+)=(.*)$/)).filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
);
const URL_ = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!URL_ || !KEY) {
  console.error('No Supabase credentials. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or fill backend/.env.');
  process.exit(1);
}

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const want = args.filter((a) => !a.startsWith('--')).join(' ').trim();

const H = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
async function db(method, p, body, extra) {
  const res = await fetch(URL_ + p, {
    method, headers: { ...H, ...extra }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 400)}`);
  return text.trim() ? JSON.parse(text) : null;
}
const rep = { Prefer: 'return=representation' };
const rupees = (n) => Math.round(n * 100);     // one place where major units are allowed: the list below

// ── The floor ──────────────────────────────────────────────────────────────
// Four zones, because a real venue is not one undifferentiated grid: the bar is two-seaters you
// turn over all night, the booths are where the money is, and the terrace closes when it rains.
// Each zone gets its own label prefix so the numbering reads naturally on the tile.
const FLOOR = [
  { zone: 'Main floor', prefix: 'M', groups: [{ seats: 4, count: 8 }, { seats: 6, count: 4 }] },
  { zone: 'Terrace', prefix: 'TR', groups: [{ seats: 4, count: 6 }, { seats: 8, count: 2 }] },
  { zone: 'VIP booths', prefix: 'V', groups: [{ seats: 8, count: 4 }, { seats: 10, count: 2 }] },
  { zone: 'Bar counter', prefix: 'B', groups: [{ seats: 2, count: 10 }] },
];

// ── The menu ───────────────────────────────────────────────────────────────
// Deliberately long and in real categories. A 50-item menu is the shape the ordering screen has to
// cope with, and a few of these are priced to make the balance rules easy to try: one bottle is
// more than a typical top-up, so a waiter serving it hits the lien warning straight away.
const MENU = [
  ['Spirits — bottle', [
    ['Blenders Pride (bottle)', 3200], ['Antiquity Blue (bottle)', 3600],
    ['Black Dog Triple Gold (bottle)', 4800], ['Signature (bottle)', 2900],
    ['Absolut Vodka (bottle)', 4200], ['Smirnoff (bottle)', 2800],
    ['Bacardi White (bottle)', 2600], ['Old Monk (bottle)', 1800],
    ['Bombay Sapphire (bottle)', 4500], ["Jack Daniel's (bottle)", 9500],
    ['Chivas Regal 12 (bottle)', 11500], ['Glenlivet 12 (bottle)', 14500],
  ]],
  ['Spirits — 30ml', [
    ['Blenders Pride (30ml)', 320], ['Black Dog (30ml)', 420], ['Signature (30ml)', 290],
    ["Jack Daniel's (30ml)", 650], ['Chivas 12 (30ml)', 780], ['Glenlivet 12 (30ml)', 950],
    ['Absolut (30ml)', 350], ['Old Monk (30ml)', 180], ['Bombay Sapphire (30ml)', 420],
  ]],
  ['Cocktails', [
    ['Mojito', 450], ['Virgin Mojito', 320], ['Long Island Iced Tea', 650],
    ['Cosmopolitan', 550], ['Whiskey Sour', 550], ['Old Fashioned', 700],
    ['Espresso Martini', 650], ['Margarita', 550], ['Blue Lagoon', 480], ['Pina Colada', 520],
  ]],
  ['Beer', [
    ['Kingfisher Premium (pint)', 280], ['Kingfisher Ultra (pint)', 320],
    ['Bira 91 White (pint)', 350], ['Heineken (pint)', 380], ['Corona (bottle)', 450],
    ['Beer tower (3L)', 1600],
  ]],
  ['Shots', [
    ['Tequila shot', 300], ['Jagerbomb', 450], ['B-52', 400], ['Shot tray (6)', 1650],
  ]],
  ['Mixers & water', [
    ['Soda', 80], ['Tonic water', 120], ['Coke / Thums Up', 100], ['Red Bull', 180],
    ['Mineral water (1L)', 60], ['Fresh lime soda', 140], ['Cranberry juice', 150],
  ]],
  ['Food', [
    ['Peanut masala', 180], ['Papad masala', 120], ['French fries', 220],
    ['Honey chilli potato', 280], ['Veg spring rolls', 260], ['Paneer tikka (8 pc)', 420],
    ['Chicken tikka (8 pc)', 480], ['Chilli chicken', 450], ['Chicken wings (6)', 420],
    ['Nachos with salsa', 320],
  ]],
];

// ── Pick the club ──────────────────────────────────────────────────────────
const clubs = await db('GET', '/rest/v1/clubs?select=id,name,venue&order=name');
if (!clubs.length) {
  console.error('There are no clubs yet. Create one in the app first (a master admin does that).');
  process.exit(1);
}
let club;
if (want) {
  club = clubs.find((c) => c.id === want) || clubs.find((c) => c.name.toLowerCase() === want.toLowerCase());
  if (!club) {
    console.error(`No club called "${want}". There is: ${clubs.map((c) => c.name).join(', ')}`);
    process.exit(1);
  }
} else if (clubs.length === 1) {
  [club] = clubs;
} else {
  console.error(`Which club? Pass a name or an id. There is: ${clubs.map((c) => c.name).join(', ')}`);
  process.exit(1);
}
console.log(`${dry ? '[dry run] ' : ''}Club: ${club.name}${club.venue ? ` (${club.venue})` : ''}  ${club.id}\n`);

// ── Tables ─────────────────────────────────────────────────────────────────
// club_tables_seed picks up numbering from the highest existing label with the same prefix, so a
// second run would happily add another twelve. Count what is there first and seed only the shortfall.
const existing = await db('GET', `/rest/v1/club_tables?club_id=eq.${club.id}&select=label,seats,zone`);
console.log(`Tables already on the floor: ${existing.length}`);

let added = 0;
for (const z of FLOOR) {
  const mine = existing.filter((t) => new RegExp(`^${z.prefix}[0-9]+$`, 'i').test(t.label));
  const need = z.groups
    .map((g) => ({ ...g, have: mine.filter((t) => t.seats === g.seats).length }))
    .map((g) => ({ seats: g.seats, count: Math.max(0, g.count - g.have), prefix: z.prefix, zone: z.zone }))
    .filter((g) => g.count > 0);

  if (!need.length) {
    console.log(`  ${z.zone}: already complete (${mine.length} tables)`);
    continue;
  }
  const plan = need.map((g) => `${g.count}x ${g.seats}-seat`).join(', ');
  if (dry) { console.log(`  ${z.zone}: would add ${plan}`); continue; }

  const r = await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: club.id, p_spec: need });
  if (r.outcome !== 'ok') throw new Error(`${z.zone}: ${r.message || r.outcome}`);
  added += r.created;
  console.log(`  ${z.zone}: added ${r.created} (${plan})`);
}

// Make sure every table carrying a zone's prefix says which zone it is in - a table seeded before
// the zones existed would otherwise sit in the grid with no zone. The labels are matched exactly
// rather than with a LIKE pattern, so the prefix "B" cannot sweep up some other table beginning
// with a B, and only a blank zone is ever written: an admin's own naming stands.
if (!dry) {
  const all = await db('GET', `/rest/v1/club_tables?club_id=eq.${club.id}&select=label,zone`);
  for (const z of FLOOR) {
    const re = new RegExp(`^${z.prefix}[0-9]+$`, 'i');
    const fix = all.filter((t) => !t.zone && re.test(t.label)).map((t) => t.label);
    if (!fix.length) continue;
    await db('PATCH',
      `/rest/v1/club_tables?club_id=eq.${club.id}&label=in.(${fix.map((l) => `"${l}"`).join(',')})`,
      { zone: z.zone });
    console.log(`  ${z.zone}: zone set on ${fix.length} table${fix.length === 1 ? '' : 's'}`);
  }
}

// ── Menu ───────────────────────────────────────────────────────────────────
const have = new Set(
  (await db('GET', `/rest/v1/club_menu_items?club_id=eq.${club.id}&select=name`))
    .map((m) => m.name.trim().toLowerCase()),
);
const rows = [];
for (const [category, items] of MENU) {
  for (const [name, price] of items) {
    if (have.has(name.trim().toLowerCase())) continue;
    rows.push({ club_id: club.id, name, category, price_minor: rupees(price) });
  }
}
console.log(`\nMenu items already there: ${have.size}`);
if (!rows.length) {
  console.log('  nothing to add');
} else if (dry) {
  console.log(`  would add ${rows.length} items across ${MENU.length} categories`);
} else {
  // In batches, so one long request cannot time out halfway and leave it unclear what landed.
  for (let i = 0; i < rows.length; i += 25) {
    const chunk = rows.slice(i, i + 25);
    await db('POST', '/rest/v1/club_menu_items', chunk, rep);
    console.log(`  added ${chunk.length}: ${chunk[0].name} … ${chunk[chunk.length - 1].name}`);
  }
}

if (!dry) {
  const [t, m] = await Promise.all([
    db('GET', `/rest/v1/club_tables?club_id=eq.${club.id}&select=id`),
    db('GET', `/rest/v1/club_menu_items?club_id=eq.${club.id}&select=id`),
  ]);
  console.log(`\nDone. ${t.length} tables (${added} new), ${m.length} menu items.`);
  console.log('No card, order, bill or ledger row was touched.');
}

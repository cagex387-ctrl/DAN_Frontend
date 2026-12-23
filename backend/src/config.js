import 'dotenv/config';

const isProd = process.env.NODE_ENV === 'production';

const required = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
};

const jwtSecret = required('JWT_SECRET');
if (isProd && jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters in production');
}

export const config = {
  isProd,
  port: Number(process.env.PORT) || 3001,
  supabaseUrl: required('SUPABASE_URL'),
  supabaseKey: required('SUPABASE_SERVICE_ROLE_KEY'),
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '12h',
  // Comma-separated. Empty = same-origin only (when this server also serves the frontend).
  corsOrigins: (process.env.FRONTEND_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Folder with the built frontend (optional) — enables single-container deploys.
  staticDir: process.env.STATIC_DIR || '',
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  logRetentionDays: Number(process.env.LOG_RETENTION_DAYS) || 90,
  // The club's write-behind mirror into a Google Sheet (see src/lib/mirror.js). Off unless both a
  // service account and a sheet id are present: a half-configured mirror must not look switched on.
  mirror: {
    on: process.env.CLUB_MIRROR_ENABLED !== 'false',
    sheetId: (process.env.CLUB_MIRROR_SHEET_ID || '').trim(),
    tab: (process.env.CLUB_MIRROR_TAB || '').trim() || 'Ledger',
    // 15s is a compromise: fast enough that the sheet is a usable live view of the floor, slow
    // enough to batch a busy minute into one API call rather than sixty.
    intervalMs: Math.max(5_000, Number(process.env.CLUB_MIRROR_INTERVAL_MS) || 15_000),
    batch: Math.min(500, Math.max(1, Number(process.env.CLUB_MIRROR_BATCH) || 200)),
    keepDays: Math.max(1, Number(process.env.CLUB_MIRROR_KEEP_DAYS) || 30),
  },
};

import { createClient } from '@supabase/supabase-js';
import { config } from '../config.js';

// A dropped connection between this server and Supabase ("TypeError: fetch failed") is rare but real - the load test
// hit it once in ~1,400 scans. Reads (GET/HEAD) are always safe to repeat, so retry them quietly. Writes are NOT
// retried here (a lost response could hide an applied write); the idempotent check-in call retries itself, see lib/checkin.js.
const fetchWithRetry = async (input, init = {}) => {
  const safe = ['GET', 'HEAD'].includes(String(init.method || 'GET').toUpperCase());
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(input, init);
    } catch (e) {
      if (!safe || attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
    }
  }
};

// Service role client - bypasses RLS, server-side only
export const supabase = createClient(config.supabaseUrl, config.supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: fetchWithRetry },
});

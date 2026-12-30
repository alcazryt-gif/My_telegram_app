// ============================================================
// Zero-dependency Supabase PostgREST helper (service role, server only).
// Never import this file from the frontend.
// ============================================================
const base = () => (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const key = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const configured = () => Boolean(base() && key());

async function request(path, { method = 'GET', body, prefer, range } = {}) {
  const headers = { apikey: key(), Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  if (range) headers.Range = range;
  const res = await fetch(`${base()}/rest/v1/${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  let count = null;
  const cr = res.headers.get('content-range');
  if (cr && cr.includes('/')) {
    const n = cr.split('/')[1];
    if (n !== '*') count = Number(n);
  }
  return { ok: res.ok, status: res.status, data, count, error: res.ok ? null : (data && data.message) || String(text).slice(0, 200) || `HTTP ${res.status}` };
}

const select = (table, query = '', opts) => request(`${table}?${query}`, opts);

async function count(table, query = '') {
  const r = await request(`${table}?select=id${query ? '&' + query : ''}`, { prefer: 'count=exact', range: '0-0' });
  if (!r.ok) throw new Error(`count ${table}: ${r.error}`);
  return r.count == null ? 0 : r.count;
}

const insert = (table, rows, { returning = true, upsert = false, onConflict } = {}) =>
  request(`${table}${upsert && onConflict ? `?on_conflict=${onConflict}` : ''}`, {
    method: 'POST', body: rows,
    prefer: `${upsert ? 'resolution=merge-duplicates,' : ''}return=${returning ? 'representation' : 'minimal'}`
  });

// Paginated select (PostgREST hosted caps may limit rows per response).
async function selectPages(table, query, { pageSize = 1000, maxPages = 5 } = {}) {
  const out = [];
  for (let p = 0; p < maxPages; p++) {
    const r = await request(`${table}?${query}`, { range: `${p * pageSize}-${(p + 1) * pageSize - 1}` });
    if (!r.ok) throw new Error(`select ${table}: ${r.error}`);
    const rows = Array.isArray(r.data) ? r.data : [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

// IST calendar day (UTC+05:30) — matches the daily_leaderboard view.
const istDay = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);

module.exports = { configured, request, select, count, insert, selectPages, istDay };

// ============================================================
// Server-side Telegram Mini App initData verification (HMAC-SHA256).
// Canonical version used by api/mcq.js and api/attempt.js.
// Export contract:
//   verifyInitData(raw)  -> { ok:true, user } | { ok:false, reason }
//   authFromRequest(req) -> same, reading X-Telegram-Init-Data
//                           or `Authorization: tma <initData>`
// ============================================================
const crypto = require('crypto');

function verifyInitData(initDataRaw, { maxAgeSec = 86400 } = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, reason: 'bot_token_missing' };
  if (!initDataRaw || typeof initDataRaw !== 'string') return { ok: false, reason: 'init_data_missing' };

  let params;
  try { params = new URLSearchParams(initDataRaw); } catch { return { ok: false, reason: 'init_data_malformed' }; }

  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, reason: 'hash_missing' };

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest();
  const given = Buffer.from(hash, 'hex');
  if (given.length !== calc.length || !crypto.timingSafeEqual(calc, given)) {
    return { ok: false, reason: 'hash_mismatch' };
  }

  const authDate = Number(params.get('auth_date') || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!authDate || now - authDate > maxAgeSec) return { ok: false, reason: 'expired' };
  if (authDate - now > 120) return { ok: false, reason: 'clock_skew' };

  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { /* ignore */ }
  if (!user || !user.id) return { ok: false, reason: 'user_missing' };

  return { ok: true, user };
}

function authFromRequest(req) {
  const header = req.headers['x-telegram-init-data'] || '';
  const auth = req.headers.authorization || '';
  const raw = header || (auth.toLowerCase().startsWith('tma ') ? auth.slice(4).trim() : '');
  return verifyInitData(raw);
}

module.exports = { verifyInitData, authFromRequest };

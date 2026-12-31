// ============================================================
// GET /api/mcq?subject=<name|mixed>&revision=0|1
// Auth: X-Telegram-Init-Data (verified HMAC).
// Serves a random UNSEEN bank question; if the user has exhausted
// the pool, forges one live via Gemini and adds it to the bank
// (hybrid rolling bank). The answer NEVER leaves the server here —
// scoring is verified in api/attempt.js.
// ============================================================
const { authFromRequest } = require('./_auth');
const sb = require('./_supabase');
const { generateOne, SUBJECTS } = require('./_gemini');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
    const auth = authFromRequest(req);
    if (!auth.ok) return res.status(401).json({ error: 'Telegram auth failed', reason: auth.reason });
    if (!sb.configured()) return res.status(503).json({ error: 'Supabase not configured' });

    const u = auth.user;
    const url = new URL(req.url, 'http://local');
    const subject = url.searchParams.get('subject') || 'mixed';
    const revision = url.searchParams.get('revision') === '1';
    if (subject !== 'mixed' && !SUBJECTS.some((s) => s.name === subject)) {
      return res.status(400).json({ error: 'Unknown subject' });
    }

    const up = await sb.insert('users', {
      telegram_id: u.id, username: u.username || null, first_name: u.first_name || null,
      last_name: u.last_name || null, photo_url: u.photo_url || null, last_seen_at: new Date().toISOString()
    }, { upsert: true, onConflict: 'telegram_id', returning: false });
    if (!up.ok) return res.status(503).json({ error: 'users upsert failed — check schema.sql', detail: up.error });

    const filters = [];
    if (subject !== 'mixed') filters.push(`subject=eq.${encodeURIComponent(subject)}`);
    if (revision) filters.push('high_yield=eq.true');
    const fq = filters.join('&');

    const [bank, attempts, bad] = await Promise.all([
      sb.selectPages('questions', `select=id${fq ? '&' + fq : ''}&order=id.asc`, { pageSize: 1000, maxPages: 10 }),
      sb.selectPages('attempts',
        `telegram_id=eq.${u.id}&select=question_id${subject !== 'mixed' ? `&subject=eq.${encodeURIComponent(subject)}` : ''}&order=question_id.asc`,
        { pageSize: 1000, maxPages: 20 }),
      sb.select('question_reports', 'retired=eq.true&select=question_id') // removed after reports
    ]);

    const attempted = new Set(attempts.map((a) => a.question_id));
    if (bad.ok && Array.isArray(bad.data)) bad.data.forEach((r) => attempted.add(r.question_id));
    const unseen = bank.filter((q) => !attempted.has(q.id));

    let mode = 'bank', row, remaining = unseen.length;
    if (unseen.length) {
      const pick = unseen[Math.floor(Math.random() * unseen.length)];
      const full = await sb.select('questions', `id=eq.${pick.id}&select=*`);
      if (!full.ok || !full.data.length) throw new Error(full.error || 'Question vanished');
      row = full.data[0];
      remaining = unseen.length - 1;
    } else {
      mode = 'live';
      const genSubject = subject === 'mixed' ? SUBJECTS[Math.floor(Math.random() * SUBJECTS.length)].name : subject;
      const gen = await generateOne({ subject: genSubject, highYield: revision });
      const ins = await sb.insert('questions', { ...gen, source: 'live' });
      if (!ins.ok) throw new Error(ins.error);
      row = ins.data[0];
      remaining = 0;
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      mode, day: sb.istDay(), remaining,
      question: {
        id: row.id, subject: row.subject, topic: row.topic,
        difficulty: row.difficulty, highYield: row.high_yield,
        vignette: row.vignette, options: row.options
      }
    });
  } catch (e) {
    console.error('mcq', e);
    return res.status(502).json({ error: 'Could not load a question', detail: String(e.message || e) });
  }
};

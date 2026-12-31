// ============================================================
// GET  /api/mcq?subject=<name|mixed>&revision=0|1
// POST /api/mcq  { action: "duel", subject }  start a 5-question duel
// GET  /api/mcq?duel=<id>                     join or reopen a duel
// GET  /api/mcq?duels=1                       the user's last 10 duels
// Auth: X-Telegram-Init-Data (verified HMAC).
// Serves a random UNSEEN bank question; if the user has exhausted
// the pool, forges one live via Gemini and adds it to the bank
// (hybrid rolling bank). The answer NEVER leaves the server here —
// scoring is verified in api/attempt.js.
// ============================================================
const { authFromRequest } = require('./_auth');
const sb = require('./_supabase');
const { generateOne, SUBJECTS } = require('./_gemini');

const crypto = require('crypto');

const DUEL_SIZE = 5;
const NOT_SET_UP = 'Duels are not set up yet. Run the new SQL in Supabase.';

// Ids of bank questions this user has not answered, leaving out ones removed after reports.
async function unseenFor(u, subject, revision) {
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
  return bank.filter((q) => !attempted.has(q.id));
}

// Duels in the shape the app shows. Scores come from each player's first attempts,
// and are only given for players who have answered every question.
async function describeDuels(u, duels) {
  if (!duels.length) return [];
  const ids = duels.map((d) => `"${d.id}"`).join(',');
  const pl = await sb.select('duel_players', `duel_id=in.(${ids})&select=duel_id,telegram_id&order=joined_at.asc`);
  if (!pl.ok) throw new Error(pl.error);
  const people = [...new Set(pl.data.map((p) => p.telegram_id))];
  const qids = [...new Set(duels.flatMap((d) => d.question_ids))];
  const [users, atts, bad] = await Promise.all([
    sb.select('users', `telegram_id=in.(${people.join(',')})&select=telegram_id,first_name,username`),
    sb.selectPages('attempts', `telegram_id=in.(${people.join(',')})&question_id=in.(${qids.join(',')})&select=telegram_id,question_id,is_correct,time_ms&order=telegram_id.asc,question_id.asc`, { pageSize: 1000, maxPages: 10 }),
    sb.select('question_reports', `retired=eq.true&question_id=in.(${qids.join(',')})&select=question_id`)
  ]);
  const removed = new Set(bad.ok && Array.isArray(bad.data) ? bad.data.map((r) => r.question_id) : []);
  const names = new Map((users.ok ? users.data : []).map((x) => [String(x.telegram_id), x.first_name || x.username]));
  const byKey = new Map(atts.map((a) => [`${a.telegram_id}|${a.question_id}`, a]));
  const name = (id) => names.get(String(id)) || 'A friend';

  return duels.map((d) => {
    const live = d.question_ids.filter((q) => !removed.has(q));
    const players = pl.data.filter((p) => p.duel_id === d.id).map((p) => {
      const got = live.map((q) => byKey.get(`${p.telegram_id}|${q}`)).filter(Boolean);
      const base = { name: name(p.telegram_id), me: String(p.telegram_id) === String(u.id), done: got.length, total: live.length };
      if (got.length < live.length) return base;
      return { ...base, correct: got.filter((a) => a.is_correct).length, timeMs: got.reduce((s, a) => s + (Number(a.time_ms) || 0), 0) };
    }).sort((a, b) => (b.done >= b.total) - (a.done >= a.total) || (b.correct || 0) - (a.correct || 0) || (a.timeMs || 0) - (b.timeMs || 0));
    return {
      id: d.id, subject: d.subject, by: name(d.created_by), mine: String(d.created_by) === String(u.id), total: live.length, players,
      left: live.filter((q) => !byKey.has(`${u.id}|${q}`))
    };
  });
}

// One duel, with the questions this user still has to answer (never the answers).
async function sendDuel(u, d, res) {
  const [{ left, ...out }] = await describeDuels(u, [d]);
  let questions = [];
  if (left.length) {
    const qs = await sb.select('questions', `id=in.(${left.join(',')})&select=id,subject,topic,difficulty,vignette,options`);
    if (!qs.ok) throw new Error(qs.error);
    questions = left.map((id) => qs.data.find((q) => q.id === id)).filter(Boolean);
  }
  return res.json({ ...out, questions });
}

const joinDuel = (u, id) => sb.insert('duel_players', { duel_id: id, telegram_id: u.id }, { upsert: true, onConflict: 'duel_id,telegram_id', returning: false });

async function createDuel(u, subject, res) {
  const pool = (await unseenFor(u, subject, false)).map((q) => q.id);
  if (pool.length < DUEL_SIZE) {
    return res.status(409).json({ error: `There aren't ${DUEL_SIZE} new questions left for you here today. Try another subject or Mixed.` });
  }
  for (let i = 0; i < DUEL_SIZE; i++) { // shuffle the first five places
    const j = i + crypto.randomInt(pool.length - i);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const d = { id: crypto.randomBytes(6).toString('hex'), created_by: u.id, subject, question_ids: pool.slice(0, DUEL_SIZE) };
  const ins = await sb.insert('duels', d, { returning: false });
  if (!ins.ok) return res.status(503).json({ error: NOT_SET_UP, detail: ins.error });
  const joined = await joinDuel(u, d.id);
  if (!joined.ok) throw new Error(joined.error);
  return sendDuel(u, d, res);
}

async function openDuel(u, id, res) {
  if (!/^[0-9a-f]{12}$/.test(id)) return res.status(400).json({ error: 'This duel link is not valid.' });
  const r = await sb.select('duels', `id=eq.${id}&select=*`);
  if (!r.ok) return res.status(503).json({ error: NOT_SET_UP, detail: r.error });
  if (!r.data.length) return res.status(404).json({ error: 'This duel could not be found.' });
  const joined = await joinDuel(u, id);
  if (!joined.ok) throw new Error(joined.error);
  return sendDuel(u, r.data[0], res);
}

async function myDuels(u, res) {
  const mine = await sb.select('duel_players', `telegram_id=eq.${u.id}&select=duel_id&order=joined_at.desc&limit=10`);
  if (!mine.ok) return res.status(503).json({ error: NOT_SET_UP, detail: mine.error });
  if (!mine.data.length) return res.json({ duels: [] });
  const order = mine.data.map((m) => m.duel_id);
  const r = await sb.select('duels', `id=in.(${order.map((id) => `"${id}"`).join(',')})&select=*`);
  if (!r.ok) throw new Error(r.error);
  const duels = await describeDuels(u, r.data.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)));
  return res.json({ duels: duels.map(({ left, ...d }) => d) });
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });
    const auth = authFromRequest(req);
    if (!auth.ok) return res.status(401).json({ error: 'Telegram auth failed', reason: auth.reason });
    if (!sb.configured()) return res.status(503).json({ error: 'Supabase not configured' });

    const u = auth.user;
    const url = new URL(req.url, 'http://local');
    let body = {};
    if (req.method === 'POST') {
      body = req.body || {};
      if (typeof body === 'string') { try { body = JSON.parse(body) || {}; } catch { body = {}; } }
      if (body.action !== 'duel') return res.status(400).json({ error: 'Unknown action' });
    }
    const subject = String(body.subject || url.searchParams.get('subject') || 'mixed');
    const revision = url.searchParams.get('revision') === '1';
    if (subject !== 'mixed' && !SUBJECTS.some((s) => s.name === subject)) {
      return res.status(400).json({ error: 'Unknown subject' });
    }

    const up = await sb.insert('users', {
      telegram_id: u.id, username: u.username || null, first_name: u.first_name || null,
      last_name: u.last_name || null, photo_url: u.photo_url || null, last_seen_at: new Date().toISOString()
    }, { upsert: true, onConflict: 'telegram_id', returning: false });
    if (!up.ok) return res.status(503).json({ error: 'users upsert failed — check schema.sql', detail: up.error });

    res.setHeader('Cache-Control', 'no-store');
    if (body.action === 'duel') return await createDuel(u, subject, res);
    if (url.searchParams.get('duel')) return await openDuel(u, url.searchParams.get('duel'), res);
    if (url.searchParams.get('duels')) return await myDuels(u, res);

    const unseen = await unseenFor(u, subject, revision);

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

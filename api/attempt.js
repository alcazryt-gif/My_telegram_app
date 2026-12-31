// ============================================================
// POST /api/attempt   { questionId, selected, timeMs }
//   Verified first-attempt scoring. Correctness is computed HERE
//   against questions.answer; unique(telegram_id, question_id)
//   guarantees only the first attempt ever scores. Returns the
//   reveal payload + the user's authoritative today standing.
//
// POST /api/attempt   { action: "guess", questionId, guessed }
//   Marks or unmarks the user's own answer as a guess. Never
//   changes the score.
//
// GET /api/attempt?view=rank     -> today's IST leaderboard + me
// GET /api/attempt?view=profile  -> totals, streak, last 7 days,
//                                   per-subject mastery for Profile
// GET /api/attempt?view=mistakes -> the user's wrong first attempts,
//                                   as question ids grouped by subject,
//                                   with the IST day of each mistake
// GET /api/attempt?view=mistakes&subject=<name>
//                                -> those questions in full, answers
//                                   included (already revealed to them)
// GET /api/attempt?view=questions&ids=<id,id,...>
//                                -> up to 50 questions in full, only ones
//                                   this user has already answered
// Auth: X-Telegram-Init-Data on every call.
// ============================================================
const { authFromRequest } = require('./_auth');
const sb = require('./_supabase');

const prevDay = (d) => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
const shiftDay = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const istDateOf = (ts) => new Date(new Date(ts).getTime() + 19800000).toISOString().slice(0, 10);

// Daily quest XP, worked out from ranked first attempts only, so it can't be
// faked and needs no extra table. Keep in step with DAILY_QUESTS in index.html.
function questProgress(results) { // one day's is_correct values, oldest first
  let run = 0, bestRun = 0;
  for (const ok of results) { run = ok ? run + 1 : 0; if (run > bestRun) bestRun = run; }
  const answered = results.length;
  return { answered, run, bestRun, xp: (answered >= 10 ? 50 : 0) + (bestRun >= 5 ? 75 : 0) + (answered >= 15 ? 40 : 0) };
}

async function questsToday(u, day) {
  const from = new Date(Date.parse(day + 'T00:00:00Z') - 19800000).toISOString(); // IST midnight
  const r = await sb.select('attempts', `telegram_id=eq.${u.id}&created_at=gte.${from}&select=is_correct&order=created_at.asc`);
  return r.ok && Array.isArray(r.data) ? { day, ...questProgress(r.data.map((a) => a.is_correct)) } : null;
}

// Reads attempts with the `guessed` column, or without it if its SQL has not been run.
async function readAttempts(withGuess, without, opts) {
  try { return await sb.selectPages('attempts', withGuess, opts); }
  catch (e) { console.error('guessed column', e); return sb.selectPages('attempts', without, opts); }
}

// What everyone chose on one question, and the middle time taken.
const PEERS_MIN = 5; // below this many students, percentages would mislead
async function peersFor(qid) {
  const r = await sb.select('attempts', `question_id=eq.${qid}&select=selected,time_ms&order=created_at.desc&limit=1000`);
  if (!r.ok || !Array.isArray(r.data)) return null;
  const counts = [0, 0, 0, 0];
  for (const a of r.data) if (counts[a.selected] !== undefined) counts[a.selected]++;
  const total = counts.reduce((s, n) => s + n, 0);
  if (total < PEERS_MIN) return { enough: false, need: PEERS_MIN, total };
  const times = r.data.map((a) => Number(a.time_ms)).filter((t) => t > 0).sort((a, b) => a - b);
  return { enough: true, need: PEERS_MIN, total, counts, medianMs: times.length ? times[Math.floor(times.length / 2)] : 0 };
}

async function touchUser(u) {
  await sb.insert('users', {
    telegram_id: u.id, username: u.username || null, first_name: u.first_name || null,
    last_name: u.last_name || null, photo_url: u.photo_url || null, last_seen_at: new Date().toISOString()
  }, { upsert: true, onConflict: 'telegram_id', returning: false });
}

module.exports = async (req, res) => {
  try {
    const auth = authFromRequest(req);
    if (!auth.ok) return res.status(401).json({ error: 'Telegram auth failed', reason: auth.reason });
    if (!sb.configured()) return res.status(503).json({ error: 'Supabase not configured' });
    const u = auth.user;
    const day = sb.istDay();
    res.setHeader('Cache-Control', 'no-store');

    // ---------------- GET: rank / profile ----------------
    if (req.method === 'GET') {
      const view = new URL(req.url, 'http://local').searchParams.get('view') || 'rank';

      if (view === 'rank') {
        const [top, me, total] = await Promise.all([
          sb.select('daily_leaderboard', `day=eq.${day}&order=rank.asc&limit=50`),
          sb.select('daily_leaderboard', `day=eq.${day}&telegram_id=eq.${u.id}`),
          sb.request(`daily_leaderboard?day=eq.${day}&select=telegram_id`, { prefer: 'count=exact', range: '0-0' })
        ]);
        if (!top.ok) throw new Error(top.error);
        if (!me.ok) throw new Error(me.error);
        return res.json({ day, total: total.count || 0, top: top.data, me: me.data[0] || null });
      }

      if (view === 'profile') {
        await touchUser(u);
        const [meToday, userRow, atts] = await Promise.all([
          sb.select('daily_leaderboard', `day=eq.${day}&telegram_id=eq.${u.id}`),
          sb.select('users', `telegram_id=eq.${u.id}&select=created_at,first_name,last_name,username,photo_url`),
          readAttempts(`telegram_id=eq.${u.id}&select=subject,is_correct,created_at,guessed&order=created_at.desc`,
            `telegram_id=eq.${u.id}&select=subject,is_correct,created_at&order=created_at.desc`, { pageSize: 1000, maxPages: 20 })
        ]);
        if (!meToday.ok) throw new Error(meToday.error);

        let correct = 0;
        const byDay = new Map();
        const bySub = new Map();
        for (const a of atts) {
          if (a.is_correct) correct++;
          const d = istDateOf(a.created_at);
          const de = byDay.get(d) || { answered: 0, correct: 0, results: [] };
          de.results.unshift(a.is_correct); // attempts arrive newest first
          de.answered++; if (a.is_correct) de.correct++;
          byDay.set(d, de);
          const se = bySub.get(a.subject) || { answered: 0, correct: 0 };
          se.answered++; if (a.is_correct) se.correct++;
          bySub.set(a.subject, se);
        }
        const answered = atts.length;
        const totals = {
          answered, correct,
          accuracy: answered ? Math.round((correct / answered) * 1000) / 10 : 0,
          score: correct * 4 - (answered - correct)
        };

        totals.guessed = atts.filter((a) => a.guessed).length;
        totals.lucky = atts.filter((a) => a.guessed && a.is_correct).length;
        let questXp = 0;
        for (const e of byDay.values()) questXp += questProgress(e.results).xp;
        totals.questXp = questXp;
        totals.xp = totals.score + questXp; // rank XP; the daily leaderboard stays +4 / -1

        let streak = 0, cursor = day;
        if (!byDay.has(cursor)) cursor = prevDay(cursor); // today not played yet: streak survives until IST midnight
        while (byDay.has(cursor)) { streak++; cursor = prevDay(cursor); }
        let bestStreak = 0, run = 0, last = null;
        for (const d of [...byDay.keys()].sort()) {
          run = last && prevDay(d) === last ? run + 1 : 1;
          if (run > bestStreak) bestStreak = run;
          last = d;
        }
        const last7 = [];
        for (let i = 6; i >= 0; i--) {
          const d = shiftDay(day, -i);
          const e = byDay.get(d) || { answered: 0, correct: 0 };
          last7.push({ date: d, answered: e.answered, correct: e.correct });
        }
        const subjects = [...bySub.entries()].map(([subject, s]) => ({
          subject, answered: s.answered, correct: s.correct,
          accuracy: Math.round((s.correct / s.answered) * 1000) / 10
        })).sort((a, b) => a.accuracy - b.accuracy);

        return res.json({
          day, user: { telegram_id: u.id, ...(userRow.ok && userRow.data[0] ? userRow.data[0] : {}) },
          today: meToday.data[0] || null, totals, streak, bestStreak, last7, subjects,
          quests: { day, ...questProgress(byDay.has(day) ? byDay.get(day).results : []) }
        });
      }

      if (view === 'mistakes') {
        const subject = new URL(req.url, 'http://local').searchParams.get('subject');
        // Wrong answers, plus right ones the student marked as a guess.
        const pick = (which) => `telegram_id=eq.${u.id}&${which}&select=question_id,subject,selected,created_at`
          + `${subject ? `&subject=eq.${encodeURIComponent(subject)}` : ''}&order=created_at.desc,question_id.asc`;
        const [all, bad] = await Promise.all([readAttempts(pick('or=(is_correct.is.false,guessed.is.true)'), pick('is_correct=eq.false'),
          { pageSize: 1000, maxPages: 5 }),
          sb.select('question_reports', 'retired=eq.true&select=question_id')]);
        // Questions removed after reports had a bad key, so they are not the student's mistakes.
        const removed = new Set(bad.ok && Array.isArray(bad.data) ? bad.data.map((r) => r.question_id) : []);
        const wrong = all.filter((a) => !removed.has(a.question_id));

        if (!subject) {
          const bySub = new Map();
          for (const a of wrong) {
            if (!bySub.has(a.subject)) bySub.set(a.subject, []);
            bySub.get(a.subject).push(a);
          }
          return res.json({ subjects: [...bySub.entries()].map(([name, rows]) => ({
            subject: name, ids: rows.map((a) => a.question_id), days: rows.map((a) => istDateOf(a.created_at))
          })) });
        }

        // Fetch the questions in small groups so the request URL stays short.
        const chunks = [];
        for (let i = 0; i < wrong.length; i += 80) chunks.push(wrong.slice(i, i + 80).map((a) => a.question_id));
        const parts = await Promise.all(chunks.map((ids) => sb.select('questions',
          `id=in.(${ids.join(',')})&select=id,subject,topic,vignette,options,answer,explanation,distractors,pearl`)));
        const byId = new Map();
        for (const p of parts) {
          if (!p.ok) throw new Error(p.error);
          for (const q of p.data) byId.set(q.id, q);
        }
        return res.json({
          subject,
          questions: wrong.filter((a) => byId.has(a.question_id))
            .map((a) => ({ ...byId.get(a.question_id), selected: a.selected }))
        });
      }

      if (view === 'questions') {
        const ids = [...new Set((new URL(req.url, 'http://local').searchParams.get('ids') || '').toLowerCase().split(','))]
          .filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)).slice(0, 50);
        if (!ids.length) return res.json({ questions: [] });
        const list = ids.join(',');
        // Answers are included, so only questions this user has already answered are returned.
        const [mine, qs, bad] = await Promise.all([
          sb.select('attempts', `telegram_id=eq.${u.id}&question_id=in.(${list})&select=question_id,selected`),
          sb.select('questions', `id=in.(${list})&select=id,subject,topic,vignette,options,answer,explanation,distractors,pearl`),
          sb.select('question_reports', `retired=eq.true&question_id=in.(${list})&select=question_id`)
        ]);
        if (!mine.ok) throw new Error(mine.error);
        if (!qs.ok) throw new Error(qs.error);
        const chosen = new Map(mine.data.map((a) => [a.question_id, a.selected]));
        const removed = new Set(bad.ok && Array.isArray(bad.data) ? bad.data.map((r) => r.question_id) : []);
        return res.json({ questions: qs.data.filter((q) => chosen.has(q.id) && !removed.has(q.id)).map((q) => ({ ...q, selected: chosen.get(q.id) })) });
      }
      return res.status(400).json({ error: 'view must be rank, profile, mistakes or questions' });
    }

    // ---------------- POST: verified attempt ----------------
    if (req.method === 'POST') {
      let b = req.body;
      if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
      b = b || {};
      const qid = String(b.questionId || '');
      if (b.action === 'guess') {
        if (!/^[0-9a-f-]{36}$/i.test(qid)) return res.status(400).json({ error: 'Invalid question' });
        const up = await sb.request(`attempts?telegram_id=eq.${u.id}&question_id=eq.${qid}`, {
          method: 'PATCH', body: { guessed: b.guessed === true }, prefer: 'return=minimal'
        });
        if (!up.ok) return res.status(503).json({ error: 'Guess marks are not set up yet. Run the new SQL in Supabase.', detail: up.error });
        return res.json({ ok: true, guessed: b.guessed === true });
      }
      const selected = Number(b.selected);
      const timeMs = Math.max(0, Math.min(600000, Number(b.timeMs) || 0));
      if (!/^[0-9a-f-]{36}$/i.test(qid) || !Number.isInteger(selected) || selected < 0 || selected > 3) {
        return res.status(400).json({ error: 'Invalid attempt payload' });
      }

      const qr = await sb.select('questions', `id=eq.${qid}&select=*`);
      if (!qr.ok || !qr.data.length) return res.status(404).json({ error: 'Question not found' });
      const q = qr.data[0];
      const correct = selected === q.answer;

      const ins = await sb.insert('attempts', {
        telegram_id: u.id, question_id: q.id, subject: q.subject,
        selected, is_correct: correct, time_ms: timeMs
      });
      let already = false, prior = null;
      if (!ins.ok) {
        if (ins.status === 409) {
          already = true;
          const ex = await sb.select('attempts', `telegram_id=eq.${u.id}&question_id=eq.${qid}&select=*`);
          if (ex.ok && ex.data.length) prior = ex.data[0];
        } else throw new Error(ins.error);
      }

      await touchUser(u);
      const [me, quests, peers] = await Promise.all([
        sb.select('daily_leaderboard', `day=eq.${day}&telegram_id=eq.${u.id}`),
        questsToday(u, day),
        peersFor(q.id)
      ]);

      return res.json({
        correct: already && prior ? prior.is_correct : correct,
        selected: already && prior ? prior.selected : selected,
        answer: q.answer, explanation: q.explanation, distractors: q.distractors,
        pearl: q.pearl, topic: q.topic, subject: q.subject,
        alreadyAttempted: already, day, quests, peers,
        today: me.ok && me.data[0] ? me.data[0] : null
      });
    }

    return res.status(405).json({ error: 'GET or POST only' });
  } catch (e) {
    console.error('attempt', e);
    return res.status(502).json({ error: 'Attempt service failed', detail: String(e.message || e) });
  }
};

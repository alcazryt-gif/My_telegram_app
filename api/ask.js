// ============================================================
// POST /api/ask   { mode, ... }
//   mcq    { subject, prompt, revision }  typed-topic MCQ
//   doubt  { subject, prompt }            doubt answer
//   twist  { subject, vignette, options, answer, explanation }
//                                         same case, one clue changed
//   report { questionId, reason }         report a bank question
// Auth: X-Telegram-Init-Data (verified HMAC), so that only people
// inside the Telegram app can spend the Gemini quota.
// ============================================================
const { authFromRequest } = require('./_auth');
const sb = require('./_supabase');
const { generateOne, twistCase, reviewReport, solveDoubt, SUBJECTS } = require('./_gemini');

const REASONS = {
  wrong_answer: 'the marked answer is wrong',
  two_answers: 'the question is unclear or has more than one right answer',
  outdated: 'the guideline or fact used is outdated',
  typo: 'there is a spelling or wording mistake'
};
const REPORTS_TO_RETIRE = 3; // this many students are enough, whatever the AI says

// A question is removed for everyone when the AI review agrees with the first
// report, or when REPORTS_TO_RETIRE different students have reported it.
async function report(u, b, res) {
  const qid = String(b.questionId || '');
  const reason = String(b.reason || '');
  if (!/^[0-9a-f-]{36}$/i.test(qid) || !Object.hasOwn(REASONS, reason)) return res.status(400).json({ error: 'Invalid report' });

  const [qr, mine, before] = await Promise.all([
    sb.select('questions', `id=eq.${qid}&select=*`),
    sb.select('attempts', `telegram_id=eq.${u.id}&question_id=eq.${qid}&select=question_id`),
    sb.select('question_reports', `question_id=eq.${qid}&select=telegram_id,ai_valid,ai_note,retired`)
  ]);
  if (!before.ok) return res.status(503).json({ error: 'Reports are not set up yet. Run the question_reports SQL in Supabase.', detail: before.error });
  if (!qr.ok || !qr.data.length) return res.status(404).json({ error: 'Question not found' });
  if (!mine.ok || !mine.data.length) return res.status(403).json({ error: 'Answer the question before reporting it' });

  const others = before.data.filter((r) => String(r.telegram_id) !== String(u.id));
  const alreadyRetired = before.data.some((r) => r.retired);
  const saved = await sb.insert('question_reports',
    { question_id: qid, telegram_id: u.id, subject: qr.data[0].subject, reason },
    { upsert: true, onConflict: 'question_id,telegram_id', returning: false });
  if (!saved.ok) throw new Error(saved.error);
  if (alreadyRetired) return res.json({ ok: true, retired: true, note: '' });

  const reviewed = before.data.find((r) => typeof r.ai_valid === 'boolean');
  let review = reviewed ? { valid: reviewed.ai_valid, note: reviewed.ai_note || '' } : null;
  const patch = {};
  if (!review && reason !== 'typo') {
    try {
      review = await reviewReport({ question: qr.data[0], reason: REASONS[reason] });
      patch.ai_valid = review.valid;
      patch.ai_note = review.note;
    } catch (e) { console.error('review', e); } // the report itself is already saved
  }
  const retired = Boolean(review && !review.valid) || others.length + 1 >= REPORTS_TO_RETIRE;
  if (retired) patch.retired = true;
  if (Object.keys(patch).length) {
    const up = await sb.request(`question_reports?question_id=eq.${qid}&telegram_id=eq.${u.id}`, { method: 'PATCH', body: patch, prefer: 'return=minimal' });
    if (!up.ok) throw new Error(up.error);
  }
  return res.json({ ok: true, retired, note: review ? review.note : '' });
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') return res.json({ ok: true, service: 'ask', model: 'gemini-3.5-flash-lite' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const auth = authFromRequest(req);
    if (!auth.ok) return res.status(401).json({ error: 'Telegram auth failed', reason: auth.reason });

    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};
    const known = SUBJECTS.some((s) => s.name === b.subject) ? b.subject : '';
    if (b.mode === 'report') {
      if (!sb.configured()) return res.status(503).json({ error: 'Supabase not configured' });
      return await report(auth.user, b, res);
    }
    if (b.mode === 'twist') {
      const options = Array.isArray(b.options) ? b.options.slice(0, 4).map((o) => String(o || '').slice(0, 300)) : [];
      const answer = Number(b.answer);
      const vignette = String(b.vignette || '').slice(0, 2500);
      if (!known || options.length !== 4 || !Number.isInteger(answer) || answer < 0 || answer > 3 || vignette.length < 30) {
        return res.status(400).json({ error: 'Invalid case to twist' });
      }
      return res.json(await twistCase({ subject: known, vignette, options, answer, explanation: String(b.explanation || '').slice(0, 1500) }));
    }
    const mode = b.mode === 'doubt' ? 'doubt' : 'mcq';
    const revision = b.revision === true || b.revision === 1 || b.revision === '1'
      || b.revisionMode === true || b.revisionMode === 'true';

    if (mode === 'doubt') {
      const question = String(b.question || b.prompt || '').trim();
      if (question.length < 8) return res.status(400).json({ error: 'Doubt too short' });
      const out = await solveDoubt({ question: question.slice(0, 1200), subject: known });
      return res.json(out);
    }

    const focus = String(b.prompt || b.topic || '').trim().slice(0, 120);
    // Mixed: with a topic, Gemini picks the subject that fits it; without one, pick at random.
    const subject = known || (focus ? null : SUBJECTS[Math.floor(Math.random() * SUBJECTS.length)].name);
    const q = await generateOne({ subject, highYield: revision, focus });
    return res.json(q);
  } catch (e) {
    console.error('ask', e);
    return res.status(502).json({ error: 'Generation failed', detail: String(e.message || e) });
  }
};

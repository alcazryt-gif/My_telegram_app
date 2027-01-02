// ============================================================
// Daily deficit-based bank refill. Keeps `target` questions per
// subject UNSEEN by the busiest student in that subject, so the
// bank grows as students work through it.
// Scheduled by vercel.json at
// 18:00 UTC = 23:30 IST, topping subjects up before the IST day flips.
// Vercel Cron automatically sends `Authorization: Bearer $CRON_SECRET`.
//
// Manual usage (initial seeding / testing), all secret-protected:
//   curl -H "Authorization: Bearer $CRON_SECRET" \
//        "https://<app>.vercel.app/api/cron/refill?dry=1"          -> report deficits only
//   curl -H "Authorization: Bearer $CRON_SECRET" \
//        "https://<app>.vercel.app/api/cron/refill?subject=Anatomy" -> fill one subject now
//   Repeat per subject to seed the bank on day one; the cron then
//   maintains it. Each run works within a ~52s budget (maxDuration 60)
//   and reports remainingDeficit so the next run continues.
// ============================================================
const sb = require('../_supabase');
const { generateBatch, normVignette, SUBJECTS, claudeOn, aiUsed } = require('../_gemini');

const DEFAULT_TARGET = Number(process.env.REFILL_TARGET || 30); // unseen questions per subject
// Claude writes more slowly but allows many requests at once, so it gets
// smaller batches across more subjects. Gemini keeps the old settings.
const BATCH = claudeOn() ? 3 : 5;
const WORKERS = claudeOn() ? 10 : 3; // subjects filled at the same time
const BUDGET_MS = 52000;
const MIN_WINDOW_MS = claudeOn() ? 30000 : 16000; // don't start a batch with less than this left

module.exports = async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ error: 'CRON_SECRET not configured' });
    const url = new URL(req.url, 'http://local');
    const auth = req.headers.authorization || '';
    const ok = auth === `Bearer ${secret}` || req.headers['x-cron-secret'] === secret || url.searchParams.get('secret') === secret;
    if (!ok) return res.status(401).json({ error: 'Unauthorized' });
    if (!sb.configured()) return res.status(503).json({ error: 'Supabase not configured' });

    const t0 = Date.now();
    const only = url.searchParams.get('subject');
    const dry = url.searchParams.get('dry') === '1';
    const target = Math.min(100, Math.max(1, Number(url.searchParams.get('target')) || DEFAULT_TARGET));

    let names = SUBJECTS.map((s) => s.name);
    if (only) {
      if (!names.includes(only)) return res.status(400).json({ error: 'Unknown subject', allowed: names });
      names = [only];
    }

    // How many questions the busiest student has answered in each subject.
    const [counts, attempts] = await Promise.all([
      Promise.all(names.map((n) => sb.count('questions', `subject=eq.${encodeURIComponent(n)}`))),
      sb.selectPages('attempts',
        `select=telegram_id,subject${only ? `&subject=eq.${encodeURIComponent(only)}` : ''}&order=created_at.desc,question_id.asc`,
        { pageSize: 1000, maxPages: 20 })
    ]);
    const perStudent = new Map();
    const busiest = {};
    for (const a of attempts) {
      const k = `${a.telegram_id}|${a.subject}`;
      const n = (perStudent.get(k) || 0) + 1;
      perStudent.set(k, n);
      if (n > (busiest[a.subject] || 0)) busiest[a.subject] = n;
    }

    const plan = names
      .map((n, i) => ({ subject: n, before: counts[i], added: 0, target: target + (busiest[n] || 0) }))
      .filter((p) => p.before < p.target)
      .sort((a, b) => (b.target - b.before) - (a.target - a.before)); // largest deficit first

    if (dry) {
      return res.json({
        ok: true, dry: true, target, durationMs: Date.now() - t0,
        deficits: plan.map((p) => ({ subject: p.subject, stock: p.before, wanted: p.target, deficit: p.target - p.before })),
        remainingDeficit: plan.reduce((s, p) => s + (p.target - p.before), 0)
      });
    }

    const fill = async (p) => {
      while (p.before + p.added < p.target && Date.now() - t0 < BUDGET_MS - MIN_WINDOW_MS) {
        const need = p.target - p.before - p.added;
        const n = Math.min(BATCH, need);

        const recent = await sb.select('questions',
          `subject=eq.${encodeURIComponent(p.subject)}&select=topic,vignette&order=created_at.desc&limit=200`);
        const rows = recent.ok && Array.isArray(recent.data) ? recent.data : [];
        const avoid = [...new Set(rows.map((r) => r.topic).filter(Boolean))].slice(0, 40);
        const existing = new Set(rows.map((r) => normVignette(r.vignette)));

        let items = [];
        try { items = await generateBatch({ subject: p.subject, count: n, avoid, deadline: t0 + BUDGET_MS }); }
        catch (e) { p.error = String(e.message || e); break; }

        const seen = new Set();
        const fresh = [];
        for (const it of items) {
          const h = normVignette(it.vignette);
          if (!h || existing.has(h) || seen.has(h)) continue;
          seen.add(h);
          fresh.push({ ...it, source: 'cron' });
        }
        if (!fresh.length) { p.skipped = true; break; } // model kept repeating; move on

        const ins = await sb.insert('questions', fresh);
        if (!ins.ok) { p.error = ins.error; break; }
        p.added += fresh.length;
      }
    };
    const queue = [...plan];
    await Promise.all(Array.from({ length: WORKERS }, async () => {
      while (queue.length && Date.now() - t0 < BUDGET_MS - MIN_WINDOW_MS) await fill(queue.shift());
    }));

    const remainingDeficit = plan.reduce((s, p) => s + Math.max(0, p.target - p.before - p.added), 0);
    return res.json({
      ok: true, ranAt: new Date().toISOString(), durationMs: Date.now() - t0, target, ai: aiUsed(),
      results: plan.map((p) => ({
        subject: p.subject, wanted: p.target, before: p.before, added: p.added, after: p.before + p.added,
        ...(p.skipped ? { skipped: 'no fresh items' } : {}), ...(p.error ? { error: p.error } : {})
      })),
      remainingDeficit
    });
  } catch (e) {
    console.error('refill', e);
    return res.status(500).json({ error: 'Refill failed', detail: String(e.message || e) });
  }
};

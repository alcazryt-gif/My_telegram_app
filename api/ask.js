// api/ask.js — complete version with focus parameter
const { generateOne, solveDoubt, SUBJECTS } = require('./_gemini');

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') return res.json({ ok: true, service: 'ask', model: 'gemini-3.5-flash-lite' });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};
    const mode = b.mode === 'doubt' ? 'doubt' : 'mcq';
    const revision = b.revision === true || b.revision === 1 || b.revision === '1'
      || b.revisionMode === true || b.revisionMode === 'true';

    if (mode === 'doubt') {
      const question = String(b.question || b.prompt || '').trim();
      if (question.length < 8) return res.status(400).json({ error: 'Doubt too short' });
      const out = await solveDoubt({ question: question.slice(0, 1200), subject: String(b.subject || '').slice(0, 60) });
      return res.json(out);
    }

    let subject = String(b.subject || 'Mixed');
    if (!SUBJECTS.some((s) => s.name === subject)) {
      subject = SUBJECTS[Math.floor(Math.random() * SUBJECTS.length)].name;
    }
    const q = await generateOne({ subject, highYield: revision, focus: String(b.prompt || b.topic || '').trim().slice(0, 120) });
    return res.json(q);
  } catch (e) {
    console.error('ask', e);
    return res.status(502).json({ error: 'Generation failed', detail: String(e.message || e) });
  }
};

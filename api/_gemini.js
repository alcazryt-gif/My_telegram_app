// ============================================================
// Shared Gemini generation layer: item-writer prompts, JSON schemas,
// 503/429 retry with backoff, and strict validation before anything
// touches the question bank.
// ============================================================
const MODEL = 'gemini-3.5-flash-lite';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const SUBJECTS = [
  { name: 'Anatomy', group: 'Pre' }, { name: 'Physiology', group: 'Pre' }, { name: 'Biochemistry', group: 'Pre' },
  { name: 'Pharmacology', group: 'Para' }, { name: 'Pathology', group: 'Para' }, { name: 'Microbiology', group: 'Para' },
  { name: 'Forensic Medicine', group: 'Para' }, { name: 'PSM', group: 'Para' },
  { name: 'Medicine', group: 'Clinical' }, { name: 'Surgery', group: 'Clinical' },
  { name: 'Obstetrics & Gynaecology', group: 'Clinical' }, { name: 'Pediatrics', group: 'Clinical' },
  { name: 'Orthopedics', group: 'Clinical' }, { name: 'ENT', group: 'Clinical' },
  { name: 'Ophthalmology', group: 'Clinical' }, { name: 'Psychiatry', group: 'Clinical' },
  { name: 'Dermatology', group: 'Clinical' }, { name: 'Radiology', group: 'Clinical' },
  { name: 'Anesthesia', group: 'Clinical' }
];

const SYSTEM_MCQ = [
  'You are a senior NEET PG item-writer for an Indian medical PG entrance prep app.',
  'Educational exam prep only; never give real-world patient treatment advice.',
  'Never present items as official or recalled exam questions; all items are original practice.',
  'Write single-best-answer MCQs in the current NEET PG pattern: a clinical vignette (2-5 sentences, age/sex/presentation, vitals and labs where relevant, Indian units and epidemiology), 4 homogeneous plausible options, exactly one defensibly correct answer.',
  'Follow latest standard Indian guidelines and standard textbooks (NTEP, NACO, NVBDCP, IAP, FOGSI where relevant).',
  'Never use "All of the above" or "None of the above". Never label options inside the strings. Never reference option letters inside the vignette or explanation.',
  'answer is the 0-based index of the correct option. distractors is an array of exactly 3 short explanations for the WRONG options, ordered by their option index ascending (skip the correct index).',
  'explanation: 2-4 sentences on why the keyed answer is correct, exam-accurate. pearl: one crisp high-yield memory hook.',
  'topic: a specific 2-6 word subtopic. difficulty: easy|medium|hard. high_yield: true only for repeatedly-tested classic exam topics.',
  'Vary patient demographics, presentations and numeric values across items. No duplicate or near-duplicate stems.'
].join(' ');

const SYSTEM_DOUBT = [
  'You are a crisp, exam-focused NEET PG faculty mentor.',
  'Educational exam prep only; never give real-world patient treatment advice.',
  'Answer the doubt with exam accuracy for Indian PG entrance. directAnswer: <=120 words, straight to the point.',
  'keyTakeaway: one line the student must retain. commonTrap: the classic confusion or trap around this topic.',
  'pearl: one memory hook or mnemonic. No fluff, no greetings.'
].join(' ');

const MCQ_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    vignette: { type: 'string' },
    options: { type: 'array', items: { type: 'string' } },
    answer: { type: 'integer' },
    explanation: { type: 'string' },
    distractors: { type: 'array', items: { type: 'string' } },
    pearl: { type: 'string' },
    difficulty: { type: 'string', enum: ['easy', 'medium', 'hard'] },
    high_yield: { type: 'boolean' }
  },
  required: ['topic', 'vignette', 'options', 'answer', 'explanation', 'distractors', 'pearl', 'difficulty', 'high_yield']
};
const BATCH_SCHEMA = { type: 'object', properties: { questions: { type: 'array', items: MCQ_ITEM_SCHEMA } }, required: ['questions'] };
const DOUBT_SCHEMA = {
  type: 'object',
  properties: { directAnswer: { type: 'string' }, keyTakeaway: { type: 'string' }, commonTrap: { type: 'string' }, pearl: { type: 'string' } },
  required: ['directAnswer', 'keyTakeaway', 'commonTrap', 'pearl']
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call({ system, prompt, schema, temperature = 0.9, maxTokens = 4096, timeoutMs = 28000, retries = 3 }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not configured');
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json', responseSchema: schema }
  };
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(600 * Math.pow(2, attempt - 1) + Math.random() * 250);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body), signal: ctrl.signal
      });
      if (!r.ok) {
        const txt = await r.text().catch(() => '');
        lastErr = new Error(`Gemini ${r.status}: ${txt.slice(0, 180)}`);
        if ([429, 500, 502, 503, 504].includes(r.status) && attempt < retries) continue;
        throw lastErr;
      }
      const data = await r.json();
      const text = ((data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [])
        .map((p) => p.text || '').join('').trim();
      if (!text) { lastErr = new Error('Gemini returned empty content'); if (attempt < retries) continue; throw lastErr; }
      try { return JSON.parse(text); }
      catch { lastErr = new Error('Gemini returned malformed JSON'); if (attempt < retries) continue; throw lastErr; }
    } catch (e) {
      lastErr = e;
      const retryable = e.name === 'AbortError' || e.name === 'TypeError' || /Gemini (429|500|502|503|504)/.test(e.message || '');
      if (attempt < retries && retryable) continue;
      throw e;
    } finally { clearTimeout(t); }
  }
  throw lastErr || new Error('Gemini failed');
}

const normVignette = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 160);

function sanitizeMcq(it, subject) {
  if (!it || typeof it !== 'object') return null;
  const opts = Array.isArray(it.options) ? it.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
  if (opts.length !== 4 || new Set(opts.map((o) => o.toLowerCase())).size !== 4) return null;
  const ans = Number(it.answer);
  if (!Number.isInteger(ans) || ans < 0 || ans > 3) return null;
  const vignette = String(it.vignette || '').trim();
  if (vignette.length < 30) return null;
  const explanation = String(it.explanation || '').trim();
  if (explanation.length < 10) return null;
  const wrong = [0, 1, 2, 3].filter((i) => i !== ans);
  const dRaw = Array.isArray(it.distractors) ? it.distractors : [];
  return {
    subject,
    topic: String(it.topic || '').trim() || subject,
    difficulty: ['easy', 'medium', 'hard'].includes(it.difficulty) ? it.difficulty : 'medium',
    high_yield: it.high_yield === true || it.high_yield === 'true',
    vignette, options: opts, answer: ans, explanation,
    distractors: wrong.map((_, k) => String(dRaw[k] || '').trim()),
    pearl: String(it.pearl || '').trim()
  };
}

async function generateBatch({ subject, count, avoid = [], highYield = false, focus = '' }) {
  const prompt = [
    `Write ${count} distinct NEET PG MCQs for the subject "${subject}".`,
    highYield
      ? 'Every item must be a repeatedly-tested high-yield classic (set high_yield=true on all).'
      : 'Mix difficulty roughly 20% easy, 50% medium, 30% hard; mark about half as high_yield=true.',
    avoid.length ? `Do NOT reuse these recently covered angles/topics: ${avoid.join('; ')}.` : '',
    focus ? `Topic focus: ${focus}. Center the vignette on it.` : '',
    'Return JSON: {"questions":[...]}.'
  ].filter(Boolean).join(' ');
  const data = await call({ system: SYSTEM_MCQ, prompt, schema: BATCH_SCHEMA, temperature: 1.0, maxTokens: 4096, timeoutMs: 30000 });
  const items = Array.isArray(data.questions) ? data.questions : [];
  return items.map((it) => sanitizeMcq(it, subject)).filter(Boolean);
}

async function generateOne({ subject, highYield = false, focus = '' }) {
  const items = await generateBatch({ subject, count: 1, highYield, focus });
  if (!items.length) throw new Error('No valid question generated');
  return items[0];
}

async function solveDoubt({ question, subject }) {
  const prompt = `Subject context: ${subject || 'General NEET PG'}. Doubt: ${question}\nReturn JSON with directAnswer, keyTakeaway, commonTrap, pearl.`;
  const d = await call({ system: SYSTEM_DOUBT, prompt, schema: DOUBT_SCHEMA, temperature: 0.4, maxTokens: 1400, timeoutMs: 25000 });
  const out = {
    directAnswer: String(d.directAnswer || '').trim(),
    keyTakeaway: String(d.keyTakeaway || '').trim(),
    commonTrap: String(d.commonTrap || '').trim(),
    pearl: String(d.pearl || '').trim()
  };
  if (!out.directAnswer) throw new Error('Empty doubt answer');
  return out;
}

module.exports = { SUBJECTS, generateBatch, generateOne, solveDoubt, sanitizeMcq, normVignette };

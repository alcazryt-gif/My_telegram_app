// ============================================================
// Shared AI layer: item-writer prompts, JSON schemas, retry with backoff,
// and strict validation before anything touches the question bank.
// Uses Claude when ANTHROPIC_API_KEY is set, otherwise Gemini. If Claude
// refuses the key or the credit has run out, that call goes to Gemini instead.
// CLAUDE_MODEL (optional) picks another model, e.g. claude-sonnet-5-6.
// The file is still called _gemini.js so the files that import it need no change.
// Every new question is also answered blind by a
// second AI call (checkItems) and dropped if that answer differs from the key.
// ============================================================
const CLAUDE_MODEL = (process.env.CLAUDE_MODEL || '').trim() || 'claude-opus-5-6';
const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const LIMIT_MS = 52000; // finish inside Vercel's 60s limit
const CHECK_MS = 15000; // kept back for the accuracy check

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

const SYSTEM_CHECK = [
  'You are a careful NEET PG examiner checking draft MCQs before students see them.',
  'You are not told the intended answer. For each question, work it out yourself from standard textbooks and current Indian guidelines.',
  'reasoning: 1-3 sentences. answer: the 0-based index of the single best option.',
  'sound: false if any fact in the stem is wrong or contradictory, if no option is correct, or if two options are equally defensible; otherwise true.'
].join(' ');

const SYSTEM_REVIEW = [
  'You are a senior NEET PG examiner reviewing a practice MCQ that a student has reported.',
  'Work out the answer yourself from standard textbooks and current Indian guidelines before looking at the key.',
  'valid: false if the keyed answer is wrong or outdated, if another option is equally correct, or if the stem or explanation has a factual error that matters. Otherwise true. Spelling or wording slips alone do not make it invalid.',
  'note: one short plain sentence, written to the student, giving the medical reason.'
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
// Used when the student typed a topic without choosing a subject.
const MCQ_ANY_SUBJECT_SCHEMA = {
  ...MCQ_ITEM_SCHEMA,
  properties: { subject: { type: 'string', enum: SUBJECTS.map((s) => s.name) }, ...MCQ_ITEM_SCHEMA.properties },
  required: ['subject', ...MCQ_ITEM_SCHEMA.required]
};
const TWIST_SCHEMA = {
  ...MCQ_ITEM_SCHEMA,
  properties: { twist: { type: 'string' }, ...MCQ_ITEM_SCHEMA.properties },
  required: ['twist', ...MCQ_ITEM_SCHEMA.required]
};
const CHECK_SCHEMA = {
  type: 'object',
  properties: { results: { type: 'array', items: {
    type: 'object',
    properties: { reasoning: { type: 'string' }, answer: { type: 'integer' }, sound: { type: 'boolean' } },
    required: ['reasoning', 'answer', 'sound'], propertyOrdering: ['reasoning', 'answer', 'sound']
  } } },
  required: ['results']
};
const REVIEW_SCHEMA = {
  type: 'object',
  properties: { reasoning: { type: 'string' }, valid: { type: 'boolean' }, note: { type: 'string' } },
  required: ['reasoning', 'valid', 'note'], propertyOrdering: ['reasoning', 'valid', 'note']
};
const BATCH_SCHEMA = { type: 'object', properties: { questions: { type: 'array', items: MCQ_ITEM_SCHEMA } }, required: ['questions'] };
const DOUBT_SCHEMA = {
  type: 'object',
  properties: { directAnswer: { type: 'string' }, keyTakeaway: { type: 'string' }, commonTrap: { type: 'string' }, pearl: { type: 'string' } },
  required: ['directAnswer', 'keyTakeaway', 'commonTrap', 'pearl']
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const claudeKey = () => (process.env.ANTHROPIC_API_KEY || '').trim();
const claudeOn = () => Boolean(claudeKey());
let lastAi = '';
const aiUsed = () => lastAi; // which AI answered last, and why if it was not Claude

const fail = (message, flags) => Object.assign(new Error(message), flags);

// Claude needs additionalProperties: false on every object and rejects Gemini's propertyOrdering.
function claudeSchema(s) {
  const { propertyOrdering, ...out } = s;
  if (s.items) out.items = claudeSchema(s.items);
  if (s.properties) {
    out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, claudeSchema(v)]));
    out.additionalProperties = false;
  }
  return out;
}

async function askClaude({ system, prompt, schema, effort }, signal) {
  const headers = { 'Content-Type': 'application/json', 'x-api-key': claudeKey(), 'anthropic-version': '2026-10-21' };
  const body = {
    model: CLAUDE_MODEL,
    max_tokens: 16000, // includes Claude's thinking
    system,
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort, format: { type: 'json_schema', schema: claudeSchema(schema) } }
  };
  if (!/haiku/.test(CLAUDE_MODEL)) { // if a safety filter stops a question by mistake, another Claude model answers it
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }
  const r = await fetch(CLAUDE_URL, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw fail(`Claude ${r.status}: ${txt.slice(0, 180)}`, {
      retry: [408, 409, 429, 500, 502, 503, 504, 529].includes(r.status),
      useGemini: [401, 402, 403, 404].includes(r.status) || /credit balance/i.test(txt), // bad key, bad model name or no credit
      waitMs: (Number(r.headers.get('retry-after')) || 0) * 1000
    });
  }
  const data = await r.json();
  if (data.stop_reason !== 'end_turn') {
    throw fail(`Claude stopped early: ${data.stop_reason}`, { retry: data.stop_reason === 'schema_enforcement_failed' });
  }
  const last = (data.content || []).filter((b) => b.type === 'text').pop();
  return last ? last.text : '';
}

async function askGemini({ system, prompt, schema, temperature, maxTokens, thinking }, signal) {
  const r = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature, maxOutputTokens: maxTokens, responseMimeType: 'application/json', responseSchema: schema,
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}) }
    }),
    signal
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw fail(`Gemini ${r.status}: ${txt.slice(0, 180)}`, { retry: [429, 500, 502, 503, 504].includes(r.status) });
  }
  const data = await r.json();
  return ((data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [])
    .map((p) => p.text || '').join('').trim();
}

// One AI request with retries, never running past `deadline`.
// effort is for Claude; temperature, maxTokens and thinking are for Gemini.
async function call({ temperature = 0.9, maxTokens = 4096, effort = 'medium', timeoutMs = 35000, retries = 3, deadline = Date.now() + LIMIT_MS, ...rest }) {
  const args = { ...rest, temperature, maxTokens, effort };
  let claude = claudeOn();
  let note = '';
  if (!claude && !process.env.GEMINI_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured');
  for (let attempt = 0; ; attempt++) {
    const left = deadline - Date.now();
    if (left < 1000) throw new Error('Ran out of time');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, left));
    try {
      const text = await (claude ? askClaude : askGemini)(args, ctrl.signal);
      let out;
      try { out = JSON.parse(text); }
      catch { throw fail(`${claude ? 'Claude' : 'Gemini'} returned no usable JSON`, { retry: true }); }
      lastAi = claude ? CLAUDE_MODEL : GEMINI_MODEL + note;
      return out;
    } catch (e) {
      if (claude && e.useGemini && process.env.GEMINI_API_KEY) {
        console.error('Claude unavailable, using Gemini', e.message);
        claude = false;
        note = ` (${e.message})`;
        attempt = -1;
        continue;
      }
      const wait = Math.max(e.waitMs || 0, 600 * Math.pow(2, attempt) + Math.random() * 250);
      const retryable = e.retry || e.name === 'AbortError' || e.name === 'TypeError';
      if (!retryable || attempt >= retries || Date.now() + wait + 5000 > deadline) throw e;
      await sleep(wait);
    } finally { clearTimeout(t); }
  }
}

const normVignette = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 160);

const normVignetteFull = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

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

// The blind second check. Returns only the items whose key it agrees with.
async function checkItems(items, deadline) {
  if (!items.length) return [];
  const prompt = [
    `Check these ${items.length} question(s). Return JSON {"results":[...]} with exactly one result per question, in the same order.`,
    ...items.map((it, i) => `\nQuestion ${i + 1} (${it.subject}): ${it.vignette}\n${it.options.map((o, k) => `${k}: ${o}`).join('\n')}`)
  ].join('\n');
  const data = await call({ system: SYSTEM_CHECK, prompt, schema: CHECK_SCHEMA, temperature: 0, maxTokens: 8192, retries: 1, thinking: 'medium', effort: 'medium', deadline });
  const results = Array.isArray(data.results) ? data.results : [];
  if (results.length !== items.length) return []; // can't tell which result belongs to which question
  return items.filter((it, i) => results[i] && results[i].sound === true && Number(results[i].answer) === it.answer);
}

async function generateBatch({ subject, count, avoid = [], highYield = false, focus = '', deadline = Date.now() + LIMIT_MS }) {
  const prompt = [
    subject
      ? `Write ${count} distinct NEET PG MCQs for the subject "${subject}".`
      : `Write ${count} distinct NEET PG MCQs. Set subject to the NEET PG subject that fits the topic best.`,
    highYield
      ? 'Every item must be a repeatedly-tested high-yield classic (set high_yield=true on all).'
      : 'Mix difficulty roughly 20% easy, 50% medium, 30% hard; mark about half as high_yield=true.',
    avoid.length ? `Do NOT reuse these recently covered angles/topics: ${avoid.join('; ')}.` : '',
    focus ? `Topic focus: ${focus}. Center the vignette on it.` : '',
    'Return JSON: {"questions":[...]}.'
  ].filter(Boolean).join(' ');
  const data = await call({ system: SYSTEM_MCQ, prompt, schema: subject ? BATCH_SCHEMA : { type: 'object', properties: { questions: { type: 'array', items: MCQ_ANY_SUBJECT_SCHEMA } }, required: ['questions'] }, temperature: 1.0, maxTokens: 4096, effort: 'low', deadline: deadline - CHECK_MS });
  const items = Array.isArray(data.questions) ? data.questions : [];
  const valid = items.map((it) => {
    const name = subject || (it && it.subject);
    return SUBJECTS.some((s) => s.name === name) ? sanitizeMcq(it, name) : null;
  }).filter(Boolean);
  return checkItems(valid, deadline);
}

async function generateOne({ subject, highYield = false, focus = '' }) {
  const deadline = Date.now() + LIMIT_MS;
  for (let tries = 0; tries < 2 && deadline - Date.now() > CHECK_MS + 8000; tries++) {
    const items = await generateBatch({ subject, count: 1, highYield, focus, deadline });
    if (items.length) return items[0];
  }
  throw new Error('No question passed the accuracy check');
}

// Same case with one clue changed, so that a different answer becomes correct.
async function twistCase({ subject, vignette, options, answer, explanation }) {
  const prompt = [
    `Here is a NEET PG case (${subject}) the student has just answered.`,
    `Vignette: ${vignette}`,
    `Options: ${options.map((o, k) => `${k}: ${o}`).join(' | ')}`,
    `Correct option: ${options[answer]}. Why: ${explanation}`,
    'Rewrite it with exactly ONE clinical clue changed or added (for example pregnancy, age, a lab value, an allergy, a drug, timing) so that the correct answer becomes a DIFFERENT option.',
    'Keep every other word of the vignette the same. Keep the same four options, replacing one or two only if no other option could become correct.',
    'twist: the changed clue only, under 15 words, starting with "Now", and never hinting at the answer. explanation: why this one clue changes the answer.',
    'Return JSON for the one new question.'
  ].join('\n');
  const deadline = Date.now() + LIMIT_MS;
  for (let tries = 0; tries < 2 && deadline - Date.now() > CHECK_MS + 8000; tries++) {
    const raw = await call({ system: SYSTEM_MCQ, prompt, schema: TWIST_SCHEMA, temperature: 0.8, maxTokens: 4096, retries: 1, thinking: 'low', effort: 'low', deadline: deadline - CHECK_MS });
    const it = sanitizeMcq(raw, subject);
    const twist = String((raw && raw.twist) || '').trim();
    if (!it || !twist || normVignetteFull(it.vignette) === normVignetteFull(vignette)) continue;
    if (it.options[it.answer].toLowerCase() === String(options[answer]).trim().toLowerCase()) continue;
    if ((await checkItems([it], deadline)).length) return { ...it, twist };
  }
  throw new Error('No twist passed the accuracy check');
}

// Second opinion on a question a student has reported.
async function reviewReport({ question: q, reason }) {
  const prompt = [
    `The student says: ${reason}.`,
    `Question (${q.subject}): ${q.vignette}`,
    `Options: ${q.options.map((o, k) => `${k}: ${o}`).join(' | ')}`,
    `Keyed answer: ${q.answer}: ${q.options[q.answer]}`,
    `Explanation shown: ${q.explanation}`
  ].join('\n');
  const d = await call({ system: SYSTEM_REVIEW, prompt, schema: REVIEW_SCHEMA, temperature: 0, maxTokens: 8192, retries: 1, thinking: 'medium', effort: 'medium' });
  if (typeof d.valid !== 'boolean') throw new Error('Review gave no verdict');
  return { valid: d.valid, note: String(d.note || '').trim().slice(0, 400) };
}

async function solveDoubt({ question, subject }) {
  const prompt = `Subject context: ${subject || 'General NEET PG'}. Doubt: ${question}\nReturn JSON with directAnswer, keyTakeaway, commonTrap, pearl.`;
  const d = await call({ system: SYSTEM_DOUBT, prompt, schema: DOUBT_SCHEMA, temperature: 0.4, maxTokens: 1400, effort: 'low' });
  const out = {
    directAnswer: String(d.directAnswer || '').trim(),
    keyTakeaway: String(d.keyTakeaway || '').trim(),
    commonTrap: String(d.commonTrap || '').trim(),
    pearl: String(d.pearl || '').trim()
  };
  if (!out.directAnswer) throw new Error('Empty doubt answer');
  return out;
}

module.exports = { SUBJECTS, generateBatch, generateOne, twistCase, reviewReport, solveDoubt, sanitizeMcq, normVignette, claudeOn, aiUsed };

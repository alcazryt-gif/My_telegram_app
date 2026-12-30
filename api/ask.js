export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY is not configured" });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    const {
      mode = "mcq",
      subject = "Medicine",
      revisionMode = false,
      prompt = "",
    } = req.body || {};

    const paceNote = revisionMode
      ? "2-day revision mode: crisp buzzwords, minimal prose, high exam-trap density."
      : "Concise NEET PG tutor: clear clinical vignette and sharp reasoning.";

    const systemInstruction = [
      "You are a NEET PG exam-prep tutor.",
      paceNote,
      "Educational exam prep only; never give real-world patient treatment advice.",
      "Do not label items as official recalled questions unless explicitly pasted by the user.",
    ].join(" ");

    const userPrompt =
      mode === "doubt"
        ? `Subject: ${subject}. Student doubt or MCQ: ${prompt || "Give a concise concept check."}`
        : `Subject: ${subject}. Create one original NEET PG clinical MCQ with 4 options (A, B, C, D). ${
            prompt ? `Topic focus: ${prompt}` : ""
          }`;

    const responseSchema =
      mode === "doubt"
        ? {
            type: "OBJECT",
            properties: {
              directAnswer: { type: "STRING" },
              keyTakeaway: { type: "STRING" },
              commonTrap: { type: "STRING" },
              pearl: { type: "STRING" },
            },
            required: ["directAnswer", "keyTakeaway", "commonTrap", "pearl"],
          }
        : {
            type: "OBJECT",
            properties: {
              vignette: { type: "STRING" },
              options: { type: "ARRAY", items: { type: "STRING" } },
              answer: { type: "STRING" },
              explanation: { type: "STRING" },
              distractors: { type: "STRING" },
              pearl: { type: "STRING" },
            },
            required: [
              "vignette",
              "options",
              "answer",
              "explanation",
              "distractors",
              "pearl",
            ],
          };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(
      apiKey
    )}`;

    let geminiRes;
    let data;

    for (let attempt = 0; attempt < 2; attempt++) {
      geminiRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema,
            temperature: mode === "mcq" ? 0.55 : 0.25,
          },
        }),
      });
      data = await geminiRes.json();
      if (geminiRes.ok || geminiRes.status !== 503 || attempt === 1) break;
      await sleep(900);
    }

    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: data?.error?.message || "Gemini API error",
      });
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const parsed = JSON.parse(rawText);

    return res.status(200).json({ mode, data: parsed });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error" });
  }
}
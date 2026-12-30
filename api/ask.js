export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY is not configured" });
  }

  try {
    const {
      mode = "mcq", // "mcq" | "doubt"
      subject = "Medicine",
      revisionMode = false, // 2-day revision toggle
      prompt = "",
    } = req.body || {};

    const paceNote = revisionMode
      ? "Ultra-concise 2-day pre-NEET PG revision mode: tightest buzzwords, zero fluff."
      : "Clear NEET PG tutor mode with concise exam reasoning.";

    const systemInstruction = [
      "You are a NEET PG medical study assistant.",
      paceNote,
      "Never give real-world patient treatment advice; this is strictly exam prep.",
      "Do not claim an item is an official recalled question unless the user explicitly pasted it.",
    ].join(" ");

    const userPrompt =
      mode === "doubt"
        ? `Subject: ${subject}. Student doubt or pasted MCQ: ${prompt || "Give a high-yield concept check."}`
        : `Subject: ${subject}. Generate one original clinical-vignette NEET PG MCQ with 4 options (A, B, C, D). ${
            prompt ? `Focus topic: ${prompt}` : ""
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
              options: {
                type: "ARRAY",
                items: { type: "STRING" },
              },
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

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(
        apiKey
      )}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema,
            temperature: mode === "mcq" ? 0.6 : 0.3,
          },
        }),
      }
    );

    const data = await geminiRes.json();
    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: data?.error?.message || "Gemini API error",
      });
    }

    const rawText =
      data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const parsed = JSON.parse(rawText);

    return res.status(200).json({ mode, data: parsed });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error" });
  }
}
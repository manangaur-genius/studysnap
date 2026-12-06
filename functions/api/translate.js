const API_BASE = ["https:", "", "generativelanguage.googleapis.com", "v1beta", "models"].join("/");

const FAST_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-hydrogen"
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json"
    }
  });
}

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function parseJsonSafe(rawText) {
  const text = String(rawText || "").trim();
  const stripped = text.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();
  try {
    return JSON.parse(stripped);
  } catch {}
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return JSON.parse(stripped.slice(start, end + 1).replace(/[\u0000-\u0019]+/g, " "));
  }
  throw new Error("Invalid JSON from model");
}

async function sendToModel(apiKey, model, sysText, userText, useLowThinking = true) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);
  const generationConfig = { responseMimeType: "application/json" };
  if (useLowThinking) {
    generationConfig.thinkingConfig = { thinkingLevel: "low" };
  }
  try {
    const res = await fetch(`${API_BASE}/${model}:generateContent?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sysText }] },
        contents: [{ parts: [{ text: userText }] }],
        generationConfig
      })
    });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function callGemini(apiKey, sysText, userText) {
  let lastErr = "Translation failed";
  for (const model of FAST_MODELS) {
    try {
      let res = await sendToModel(apiKey, model, sysText, userText, true);
      if (res.status === 400) {
        let msg = "";
        try { msg = (await res.clone().json())?.error?.message || ""; } catch {}
        if (/thinking/i.test(msg)) {
          res = await sendToModel(apiKey, model, sysText, userText, false);
        }
      }
      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (raw) return { ok: true, parsed: parseJsonSafe(raw), model };
      } else {
        lastErr = `${model}: HTTP ${res.status}`;
        if (res.status === 401 || res.status === 403) break;
      }
    } catch (e) {
      lastErr = `${model}: ${e.message}`;
    }
  }
  return { ok: false, error: lastErr };
}

export async function onRequestOptions() {
  return jsonResponse({ ok: true }, 200);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const kv = env.STUDYSNAP_KV || null;
  const apiKey = env.GEMINI_API_KEY || "";

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const { type, sourceLang, targetLang, payload } = body || {};
  if (!["notes", "quiz"].includes(type) || !["hindi", "sanskrit"].includes(sourceLang) || !["hindi", "english", "sanskrit"].includes(targetLang) || !payload) {
    return jsonResponse({ ok: false, error: "Invalid translation parameters" }, 400);
  }
  if (sourceLang === targetLang) {
    return jsonResponse({ ok: true, cached: true, data: payload });
  }

  // Deterministic KV cache key: translated once, reused forever with 0 API calls
  const cacheKey = `tr_v1_${type}_${sourceLang}_${targetLang}_${hashStr(JSON.stringify(payload))}`;
  if (kv) {
    try {
      const cached = await kv.get(cacheKey, "json");
      if (cached) return jsonResponse({ ok: true, cached: true, data: cached });
    } catch {}
  }

  if (!apiKey) {
    return jsonResponse({ ok: false, error: "GEMINI_API_KEY missing" }, 503);
  }

  const targetName = targetLang === "hindi" ? "Hindi (Devanagari script)" : "English";

  const sanskritPreservationRules = sourceLang === "sanskrit"
    ? `CRITICAL SANSKRIT WORD-PRESERVATION RULES:
1. Keep EVERY native Sanskrit word, quoted term, root verb (धातु), shabda-roop, sandhi, samasa, avyaya, or shloka line that a question or note is based on STRICTLY IN SANSKRIT (Devanagari script) inside single quotes. NEVER translate the tested Sanskrit word itself.
2. Translate ONLY the surrounding question wording, instructions, explanations, and meaning descriptions into ${targetName}.
3. If a quiz question's options ARE Sanskrit words/forms being tested (e.g., sandhi-vicched, vibhakti, lakara, synonyms, fill-in-the-blank Sanskrit words), KEEP THOSE OPTIONS IN SANSKRIT (Devanagari). Only translate options when they represent meanings or concepts in ${targetName}.
4. Examples:
   - Q: "'पठति' इत्यस्मिन् पदे कः लकारः अस्ति?" -> English: "Which lakara (tense) is used in the Sanskrit word 'पठति'?" | Hindi: "'पठति' शब्द में कौन-सा लकार है?" (Keep Sanskrit options like ['लट् लकारः','लृट् लकारः','लङ् लकारः','लोट् लकारः'] in Sanskrit!)
   - Q: "'विद्या' पदस्य कोऽर्थः?" -> English: "What is the meaning of the Sanskrit word 'विद्या'?" (Translate options into English meanings.)
   - Notes: Keep Sanskrit shlokas, sutras, and key vocabulary words in Sanskrit Devanagari, followed by their ${targetName} explanation.`
    : `HINDI TRANSLATION RULES:
1. Translate notes, exam cram points, questions, options, and explanations clearly into natural school-level English.
2. Keep exact Hindi poem lines, idioms (मुहावरे), or specific Hindi vocabulary words being tested in Hindi Devanagari inside single quotes so the question makes sense (e.g., "What is the meaning of the Hindi idiom 'अंगूठा दिखाना'?").`;

  const schemaRule = type === "quiz"
    ? `Return ONLY valid JSON with exact English keys, exact same number of questions (${payload.questions?.length || 0}), and exact same option order:
{
  "title": "Translated title",
  "questions": [
    {
      "q": "Translated question",
      "options": ["Option 0", "Option 1", "Option 2", "Option 3"],
      "explanation": "Translated explanation"
    }
  ]
}`
    : `Return ONLY valid JSON with exact English keys:
{
  "title": "Translated title",
  "overview": "Translated overview",
  "keyPoints": ["Translated point 1", "..."],
  "formulas": ["Translated grammar rule / key term 1", "..."],
  "examCram": ["Translated Q -> Translated 1-line answer", "..."]
}`;

  const sysText = `You are an expert CBSE/NCERT ${sourceLang.toUpperCase()} teacher translating study material into ${targetName}.
${sanskritPreservationRules}
${schemaRule}
Plain readable text only (no markdown ** or #).`;

  // Strip answerIndex & videoQuery so the model can never corrupt them
  const cleanInput = type === "quiz"
    ? {
        title: payload.title || "",
        questions: (payload.questions || []).map((q) => ({
          q: q.q,
          options: q.options,
          explanation: q.explanation || ""
        }))
      }
    : {
        title: payload.title || "",
        overview: payload.overview || "",
        keyPoints: payload.keyPoints || [],
        formulas: payload.formulas || [],
        examCram: payload.examCram || []
      };

  const result = await callGemini(apiKey, sysText, JSON.stringify(cleanInput));
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error }, 502);
  }

  let finalData;
  if (type === "quiz") {
    const tQs = result.parsed?.questions;
    if (!Array.isArray(tQs) || tQs.length !== (payload.questions || []).length) {
      return jsonResponse({ ok: false, error: "Translated quiz length mismatch" }, 502);
    }
    finalData = {
      ...payload,
      title: result.parsed.title || payload.title,
      questions: payload.questions.map((orig, i) => ({
        ...orig,
        q: tQs[i]?.q || orig.q,
        options: Array.isArray(tQs[i]?.options) && tQs[i].options.length === orig.options.length ? tQs[i].options : orig.options,
        explanation: tQs[i]?.explanation || orig.explanation,
        answerIndex: orig.answerIndex,
        videoQuery: orig.videoQuery
      }))
    };
  } else {
    if (!result.parsed?.overview) {
      return jsonResponse({ ok: false, error: "Translated notes incomplete" }, 502);
    }
    finalData = {
      ...payload,
      title: result.parsed.title || payload.title,
      overview: result.parsed.overview || payload.overview,
      keyPoints: Array.isArray(result.parsed.keyPoints) ? result.parsed.keyPoints : payload.keyPoints,
      formulas: Array.isArray(result.parsed.formulas) ? result.parsed.formulas : payload.formulas,
      examCram: Array.isArray(result.parsed.examCram) ? result.parsed.examCram : payload.examCram,
      videoQuery: payload.videoQuery
    };
  }

  if (kv) {
    try { await kv.put(cacheKey, JSON.stringify(finalData)); } catch {}
  }

  return jsonResponse({ ok: true, cached: false, model: result.model, data: finalData });
}

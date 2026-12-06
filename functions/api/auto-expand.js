import catalogModule from "../../catalog.js";

const API_BASE = ["https:", "", "generativelanguage.googleapis.com", "v1beta", "models"].join("/");

const FAST_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-hydrogen"
];

// 1. TOP PRIORITY: Pin your school's exact upcoming exam chapters here (cached first!)
const PRIORITY_SCHOOL_CHAPTERS = [
  // Example: { cls: "Class 8", book: "Science — Curiosity / Jigyasa (New NCERT)", ch: "Light: Mirrors and Lenses" }
];

// 2. CLASS PRIORITY ORDER: Your class & New NCERT books build first, then all other classes
const PRIORITY_CLASSES = [
  "Class 8",
  "Class 9",
  "Class 10",
  "Class 7",
  "Class 6",
  "Class 11",
  "Class 12",
  "Class 5",
  "Class 4",
  "Class 3",
  "Class 2",
  "Class 1",
  "Class XI & XII Combined",
  "College / Competitive"
];

// Budget guards (override DAILY_API_BUDGET anytime in Cloudflare Pages Environment Variables)
const DEFAULT_DAILY_API_BUDGET = 160;
const RESERVE_FOR_LIVE_STUDENTS = 10;
const MAX_CHAPTERS_PER_DAY_KV_SAFE = 150; // ~750 KV writes/day, safely under Cloudflare's 1,000/day free cap

function makeLibKey(type, cls, content) {
  return `${type}_${cls || "any"}_${content || ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 110);
}

function detectSubjectLanguage(book = "", ch = "") {
  const txt = `${book} ${ch}`.toLowerCase();
  if (/(sanskrit|संस्कृत|deepakam|दीपकम्|ruchira|रुचिरा|shemushi|शेमुषी|bhaswati|भास्वती|shashwati|शाश्वती|abhyaswaan|अभ्यासवान्|vyakaranvithi|व्याकरणवीथि|manika|मणिका)/.test(txt)) {
    return "sanskrit";
  }
  if (/(hindi|हिंदी|हिन्दी|malhar|मल्हार|vasant|वसंत|kshitij|क्षितिज|kritika|कृतिका|sparsh|स्पर्श|sanchayan|संचयन|rimjhim|रिमझिम|sarangi|सारंगी|veena|वीणा|durva|दूर्वा|antral|अंतराल|antara|अंतरा|aroh|आरोह|vitan|वितान|bal ram|bal mahabharat|bharat ki khoj|vyakaran|व्याकरण)/.test(txt)) {
    return "hindi";
  }
  return "english";
}

function getUtcDateStr() {
  return new Date().toISOString().slice(0, 10);
}

function getPacificDateStr() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "application/json"
    }
  });
}

async function kvGetJson(kv, key, fallback) {
  if (!kv) return fallback;
  try {
    const val = await kv.get(key, "json");
    return val !== null ? val : fallback;
  } catch {
    return fallback;
  }
}

async function kvPutJson(kv, key, value) {
  if (!kv) return;
  try {
    await kv.put(key, JSON.stringify(value));
  } catch {}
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
    const slice = stripped.slice(start, end + 1);
    try {
      return JSON.parse(slice);
    } catch {
      return JSON.parse(slice.replace(/[\u0000-\u0019]+/g, " "));
    }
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

async function generateChapterBundle(apiKey, cls, book, ch) {
  const subjectLang = detectSubjectLanguage(book, ch);

  const langRule = subjectLang === "sanskrit"
    ? "LANGUAGE RULE: Keep all JSON keys in exact English, but write EVERY string value (notes title, overview, keyPoints, formulas, examCram, quiz title, questions, options, explanations) strictly in clear NCERT school-level SANSKRIT using Devanagari script. Keep only videoQuery in English/Hinglish for YouTube search."
    : subjectLang === "hindi"
      ? "LANGUAGE RULE: Keep all JSON keys in exact English, but write EVERY string value (notes title, overview, keyPoints, formulas, examCram, quiz title, questions, options, explanations) strictly in clear NCERT HINDI using Devanagari script. Keep only videoQuery in English/Hinglish for YouTube search."
      : "LANGUAGE RULE: Write all text in clear, student-friendly English.";

  const sys = `Return ONLY valid JSON with BOTH "notes" and "quiz" for this single chapter:
{
  "notes": {
    "title": "Short chapter title (max 45 chars)",
    "overview": "Clear 2-3 sentence introduction to the chapter.",
    "keyPoints": ["Key concept 1", "Key concept 2", "Key concept 3", "Key concept 4", "Key concept 5"],
    "formulas": ["Important formula, grammar rule, law, date, or shloka 1", "Rule 2", "Rule 3"],
    "examCram": ["Likely Exam Q1 -> Crisp 1-line answer", "Likely Exam Q2 -> Crisp 1-line answer", "Likely Exam Q3 -> Crisp 1-line answer", "Likely Exam Q4 -> Crisp 1-line answer", "Likely Exam Q5 -> Crisp 1-line answer"],
    "videoQuery": "Short YouTube search query for an animated concept video"
  },
  "quiz": {
    "title": "Short catchy quiz title (max 42 chars)",
    "questions": [
      {
        "q": "Punchy question (max 140 chars)",
        "options": ["Option A", "Option B", "Option C", "Option D"],
        "answerIndex": 0,
        "explanation": "Crisp 1-2 sentence explanation.",
        "videoQuery": "Short YouTube search query for a 3-min concept video"
      }
    ]
  }
}
Rules: Keep JSON keys strictly in English. Exactly 5 quiz questions, 4 options each, answerIndex 0-3, plain readable text only (no markdown ** or #). ${langRule}`;

  const userText = `You are an expert NCERT/CBSE teacher for ${cls}.
Textbook: "${book}"
Chapter: "${ch}"
${langRule}
Generate complete exam-ready revision notes (with 2-minute exam cram Q&As) AND a 5-question Medium-difficulty quiz aligned tightly to this exact textbook chapter.`;

  let lastErr = "No model succeeded";
  let hitRateLimitCount = 0;

  for (const model of FAST_MODELS) {
    try {
      let res = await sendToModel(apiKey, model, sys, userText, true);
      if (res.status === 400) {
        let msg = "";
        try { msg = (await res.clone().json())?.error?.message || ""; } catch {}
        if (/thinking/i.test(msg)) {
          res = await sendToModel(apiKey, model, sys, userText, false);
        }
      }
      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!raw) continue;
        const parsed = parseJsonSafe(raw);
        if (parsed?.notes?.overview && Array.isArray(parsed?.quiz?.questions) && parsed.quiz.questions.length >= 4) {
          parsed.notes.subjectLang = subjectLang;
          parsed.quiz.subjectLang = subjectLang;
          return { ok: true, bundle: parsed, model, subjectLang };
        }
      } else {
        lastErr = `${model}: HTTP ${res.status}`;
        if (res.status === 429) hitRateLimitCount++;
        if (res.status === 401 || res.status === 403) break;
      }
    } catch (e) {
      lastErr = `${model}: ${e.message}`;
    }
  }

  return {
    ok: false,
    error: lastErr,
    quotaExhausted: hitRateLimitCount >= FAST_MODELS.length
  };
}

function buildPriorityQueue(staticCatalog, customBooks) {
  const queue = [];
  const seen = new Set();

  const pushItem = (cls, book, ch, tier) => {
    const riverContent = `${ch} (${book})`;
    const id = makeLibKey("bundle", cls, riverContent);
    if (seen.has(id)) return;
    seen.add(id);
    queue.push({ id, cls, book, ch, riverContent, tier });
  };

  for (const item of PRIORITY_SCHOOL_CHAPTERS) {
    if (item?.cls && item?.book && item?.ch) pushItem(item.cls, item.book, item.ch, "pinned_school");
  }

  for (const b of customBooks || []) {
    if (!b?.cls || !b?.book || !Array.isArray(b.chapters)) continue;
    for (const ch of b.chapters) pushItem(b.cls, b.book, ch, "custom_school_book");
  }

  const allClasses = [
    ...PRIORITY_CLASSES,
    ...Object.keys(staticCatalog).filter((c) => !PRIORITY_CLASSES.includes(c))
  ];

  for (const cls of allClasses) {
    const booksObj = staticCatalog[cls];
    if (!booksObj) continue;
    const bookNames = Object.keys(booksObj).sort((a, b) => {
      const aNew = /new ncert/i.test(a) ? 0 : 1;
      const bNew = /new ncert/i.test(b) ? 0 : 1;
      return aNew - bNew;
    });
    for (const book of bookNames) {
      const chapters = booksObj[book] || [];
      for (const ch of chapters) pushItem(cls, book, ch, cls);
    }
  }

  return queue;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const kv = env.STUDYSNAP_KV || null;
  const apiKey = env.GEMINI_API_KEY || "";

  if (!kv) {
    return jsonResponse({ ok: false, error: "STUDYSNAP_KV binding is missing." }, 500);
  }

  const todayUtc = getUtcDateStr();
  const todayPt = getPacificDateStr();
  const dailyBudget = Math.max(20, Number(env.DAILY_API_BUDGET) || DEFAULT_DAILY_API_BUDGET);

  const staticCatalog = catalogModule?.STUDYSNAP_CATALOG || {};
  const customBooks = await kvGetJson(kv, "custom_books_catalog", []);
  const queue = buildPriorityQueue(staticCatalog, customBooks);
  const doneMap = await kvGetJson(kv, "auto_expand_done_map_v1", {});
  const usageRec = await kvGetJson(kv, "daily_usage", { date: todayUtc, count: 0 });
  const sweepState = await kvGetJson(kv, "auto_expand_daily_v1", {
    ptDate: todayPt,
    utcDate: todayUtc,
    chaptersExpandedToday: 0,
    quotaExhaustedPtDate: ""
  });

  const liveAndExpandCallsToday = usageRec.date === todayUtc ? Number(usageRec.count) || 0 : 0;
  const chaptersExpandedToday = sweepState.utcDate === todayUtc ? Number(sweepState.chaptersExpandedToday) || 0 : 0;
  const quotaExhaustedToday = sweepState.quotaExhaustedPtDate === todayPt;

  const remainingApiBudget = Math.max(0, dailyBudget - RESERVE_FOR_LIVE_STUDENTS - liveAndExpandCallsToday);
  const remainingKvChapters = Math.max(0, MAX_CHAPTERS_PER_DAY_KV_SAFE - chaptersExpandedToday);
  const allowedChaptersNow = quotaExhaustedToday ? 0 : Math.min(remainingApiBudget, remainingKvChapters);

  // Read-only status dashboard: /api/auto-expand?status=1
  if (url.searchParams.get("status") === "1") {
    const doneCount = queue.filter((q) => doneMap[q.id]).length;
    const nextPending = queue.filter((q) => !doneMap[q.id]).slice(0, 5).map((q) => `${q.cls} | ${q.book} | ${q.ch}`);
    const lastMeta = await kvGetJson(kv, "auto_expand_status_v1", null);
    return jsonResponse({
      ok: true,
      cachedChapters: doneCount,
      totalCatalogChapters: queue.length,
      percentComplete: queue.length ? `${Math.round((doneCount / queue.length) * 100)}%` : "0%",
      todayApiCallsUsed: liveAndExpandCallsToday,
      dailyApiBudget: dailyBudget,
      remainingSweepBudgetToday: allowedChaptersNow,
      chaptersExpandedToday,
      quotaExhaustedUntilPacificMidnight: quotaExhaustedToday,
      nextUp: nextPending,
      lastRun: lastMeta
    });
  }

  const expectedKey = env.CRON_SECRET || "studysnap-expand";
  const providedKey = url.searchParams.get("key") || request.headers.get("x-cron-key") || "";
  if (providedKey !== expectedKey) {
    return jsonResponse({ ok: false, error: "Unauthorized. Pass ?key=... (or ?status=1 to view progress)." }, 401);
  }

  if (!apiKey) {
    return jsonResponse({ ok: false, error: "GEMINI_API_KEY is missing in Cloudflare Settings." }, 503);
  }

  if (quotaExhaustedToday) {
    return jsonResponse({
      ok: true,
      skipped: true,
      reason: "Gemini daily quota already reached for today (Pacific Time). Waiting for midnight PT reset."
    });
  }

  if (allowedChaptersNow <= 0) {
    return jsonResponse({
      ok: true,
      skipped: true,
      reason: "Daily pre-reset expansion budget already used safely (live-student buffer + KV limit preserved).",
      todayApiCallsUsed: liveAndExpandCallsToday,
      chaptersExpandedToday
    });
  }

  const requestedBatch = Math.min(3, Math.max(1, Number(url.searchParams.get("batch")) || 3));
  const batchSize = Math.min(requestedBatch, allowedChaptersNow);
  const pending = queue.filter((item) => !doneMap[item.id]).slice(0, batchSize);

  if (pending.length === 0) {
    return jsonResponse({
      ok: true,
      message: "All chapters in catalog + custom school books are already cached in STUDYSNAP_KV!",
      totalCached: queue.length
    });
  }

  const processed = [];
  const errors = [];
  let hitQuotaWall = false;

  for (const item of pending) {
    const result = await generateChapterBundle(apiKey, item.cls, item.book, item.ch);
    if (!result.ok) {
      errors.push({ chapter: item.ch, error: result.error });
      if (result.quotaExhausted) {
        hitQuotaWall = true;
        break;
      }
      continue;
    }

    const { notes, quiz } = result.bundle;

    await kvPutJson(kv, makeLibKey("notes", item.cls, item.riverContent), notes);
    await kvPutJson(kv, makeLibKey("notes", item.cls, item.ch), notes);
    await kvPutJson(kv, makeLibKey("quiz", item.cls, item.riverContent), quiz);
    await kvPutJson(kv, makeLibKey("quiz", item.cls, item.ch), quiz);

    doneMap[item.id] = Date.now();
    processed.push({
      cls: item.cls,
      book: item.book,
      chapter: item.ch,
      lang: result.subjectLang,
      model: result.model
    });
  }

  const newUsageCount = liveAndExpandCallsToday + processed.length;
  const newChaptersToday = chaptersExpandedToday + processed.length;

  await kvPutJson(kv, "daily_usage", { date: todayUtc, count: newUsageCount });
  await kvPutJson(kv, "auto_expand_daily_v1", {
    ptDate: todayPt,
    utcDate: todayUtc,
    chaptersExpandedToday: newChaptersToday,
    quotaExhaustedPtDate: hitQuotaWall ? todayPt : ""
  });

  const totalDone = queue.filter((q) => doneMap[q.id]).length;
  const statusSummary = {
    lastRunAt: new Date().toISOString(),
    processedNow: processed.length,
    cachedChapters: totalDone,
    totalCatalogChapters: queue.length,
    remainingSweepBudgetToday: hitQuotaWall ? 0 : Math.max(0, allowedChaptersNow - processed.length),
    lastProcessed: processed
  };

  if (processed.length > 0) {
    await kvPutJson(kv, "auto_expand_done_map_v1", doneMap);
    await kvPutJson(kv, "auto_expand_status_v1", statusSummary);
  }

  return jsonResponse({
    ok: processed.length > 0 || hitQuotaWall,
    hitQuotaWall,
    ...statusSummary,
    errors
  });
}

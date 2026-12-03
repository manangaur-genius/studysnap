const { getStore, connectLambda } = require("@netlify/blobs");
const { STUDYSNAP_CATALOG } = require("../../catalog.js");

function flattenCatalog(extraBooks = []) {
  const list = [];
  for (const [cls, booksObj] of Object.entries(STUDYSNAP_CATALOG || {})) {
    for (const [book, chapters] of Object.entries(booksObj || {})) {
      for (const ch of chapters || []) {
        list.push({ cls, book, ch });
      }
    }
  }
  for (const entry of extraBooks) {
    if (entry && entry.cls && entry.book && Array.isArray(entry.chapters)) {
      for (const ch of entry.chapters) {
        list.push({ cls: entry.cls, book: entry.book, ch });
      }
    }
  }
  return list;
}

function makeKey(type, cls, content) {
  return `${type}_${cls || "any"}_${content || ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 110);
}

async function generateChapterBundle(apiKey, item) {
  const prompt = `Create BOTH a 5-question multiple-choice quiz AND concise revision notes for ${item.cls}, subject/book "${item.book}", chapter "${item.ch}".`;
  const sys = `Return ONLY valid JSON:
{
  "quiz": {
    "title": "${item.cls}: ${item.ch}".slice(0, 42),
    "questions": [
      { "q": "Punchy question (max 140 chars)", "options": ["Option A", "Option B", "Option C", "Option D"], "answerIndex": 0, "explanation": "Crisp 1-2 sentence explanation.", "videoQuery": "Short YouTube search query" }
    ]
  },
  "notes": {
    "title": "${item.ch}",
    "overview": "2-3 sentence summary of the chapter.",
    "keyPoints": ["Key concept 1", "Key concept 2", "Key concept 3", "Key concept 4", "Key concept 5"],
    "formulas": ["Key formula, law, date, or rule 1", "Key formula or rule 2", "Key formula or rule 3"],
    "examCram": ["Likely Exam Q1 -> Short answer", "Likely Exam Q2 -> Short answer", "Likely Exam Q3 -> Short answer"],
    "videoQuery": "Short YouTube search query"
  }
}
Plain readable text only (no markdown asterisks). Exactly 5 questions, 4 options each.`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" }
      })
    }
  );

  if (!res.ok) return null;
  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return raw ? JSON.parse(raw) : null;
}

exports.handler = async (event) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { statusCode: 200, body: "Skipped: no API key configured" };

  try {
    connectLambda(event);
    const libStore = getStore("studysnap-library-v1");
    const usageStore = getStore("studysnap-global-v1");

    const today = new Date().toISOString().slice(0, 10);
    const usage = (await usageStore.get("daily-usage", { type: "json" })) || { date: today, count: 0 };
    let currentCount = usage.date === today ? usage.count : 0;

    // Reserve daily safety headroom for live students
    const DAILY_CEILING = 1350;
    if (currentCount >= DAILY_CEILING) {
      return { statusCode: 200, body: "Daily quota already utilized; waiting for reset." };
    }

    const customBooks = (await libStore.get("custom_books_catalog", { type: "json" })) || [];
    const discoveredBooks = (await libStore.get("discovered_catalog", { type: "json" })) || [];
    const allChapters = flattenCatalog([...customBooks, ...discoveredBooks]);
    const state = (await libStore.get("expand_cursor_state", { type: "json" })) || { cursor: 0 };

    const startTime = Date.now();
    let idx = state.cursor % Math.max(1, allChapters.length);
    let totalExpanded = 0;

    // Sweep uncached chapters in parallel waves of 8 until time budget (~22s) or daily ceiling is reached
    while (Date.now() - startTime < 22000 && currentCount < DAILY_CEILING) {
      const wave = [];
      let scanned = 0;

      while (wave.length < 8 && scanned < allChapters.length) {
        const item = allChapters[idx];
        const riverKey = makeKey("quiz", item.cls, `${item.ch} (${item.book})`);
        const exists = await libStore.get(riverKey);
        if (!exists) {
          wave.push(item);
        }
        idx = (idx + 1) % allChapters.length;
        scanned++;
      }

      // If every chapter in the catalog is built, discover a new missing book & its chapters
      if (wave.length === 0) {
        const discoverRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: `Return ONLY valid JSON: { "cls": "Class 1 to Class 12 or College / Competitive", "book": "Missing NCERT, Reference, or College Textbook Name", "chapters": ["Chapter 1", "Chapter 2", "Chapter 3", "Chapter 4", "Chapter 5", "Chapter 6"] }` }]
              },
              contents: [{
                parts: [{ text: "Suggest 1 important school reference book or NCERT/College textbook (such as RD Sharma Maths, Lakhmir Singh Science, Urdu, Knowledge Traditions, Engineering, or Medical) and 6 key chapters." }]
              }],
              generationConfig: { responseMimeType: "application/json" }
            })
          }
        );

        if (discoverRes.ok) {
          currentCount++;
          const dData = await discoverRes.json();
          const newBook = JSON.parse(dData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
          if (newBook.cls && newBook.book && Array.isArray(newBook.chapters)) {
            for (const ch of newBook.chapters.slice(0, 6)) {
              wave.push({ cls: newBook.cls, book: newBook.book, ch });
            }
            discoveredBooks.push(newBook);
            await libStore.setJSON("discovered_catalog", discoveredBooks.slice(-80));
          }
        }
        if (wave.length === 0) break;
      }

      await Promise.allSettled(
        wave.map(async (item) => {
          const parsed = await generateChapterBundle(apiKey, item);
          if (!parsed) return;

          if (parsed.quiz && Array.isArray(parsed.quiz.questions) && parsed.quiz.questions.length > 0) {
            await libStore.setJSON(makeKey("quiz", item.cls, `${item.ch} (${item.book})`), parsed.quiz);
            await libStore.setJSON(makeKey("quiz", item.cls, item.ch), parsed.quiz);
          }
          if (parsed.notes && parsed.notes.overview) {
            await libStore.setJSON(makeKey("notes", item.cls, `${item.ch} (${item.book})`), parsed.notes);
            await libStore.setJSON(makeKey("notes", item.cls, item.ch), parsed.notes);
          }
          totalExpanded++;
          currentCount++;
        })
      );
    }

    await libStore.setJSON("expand_cursor_state", { cursor: idx });
    await usageStore.setJSON("daily-usage", { date: today, count: currentCount });

    return {
      statusCode: 200,
      body: `Auto-expanded ${totalExpanded} chapters (${idx}/${allChapters.length} catalog position).`
    };
  } catch (err) {
    console.error("Auto-expand error:", err);
    return { statusCode: 200, body: "Auto-expand run completed." };
  }
};

exports.config = {
  schedule: "15 7 * * *"
};

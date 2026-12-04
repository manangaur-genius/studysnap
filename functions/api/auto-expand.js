const CORE_CHAPTERS = [
  { cls: "Class 1", book: "Maths — Joyful Mathematics (New NCERT)", ch: "Finding the Furry Cat!" },
  { cls: "Class 2", book: "Maths — Joyful Mathematics (New NCERT)", ch: "A Day at the Beach" },
  { cls: "Class 3", book: "EVS — The World Around Us (New NCERT)", ch: "Family and Friends" },
  { cls: "Class 4", book: "EVS — Looking Around (NCERT)", ch: "Going to School" },
  { cls: "Class 5", book: "EVS — Looking Around (NCERT)", ch: "Super Senses" },
  { cls: "Class 6", book: "Science — Curiosity (New NCERT)", ch: "The Wonderful World of Science" },
  { cls: "Class 6", book: "Science (NCERT)", ch: "Components of Food" },
  { cls: "Class 7", book: "Science (NCERT)", ch: "Nutrition in Plants" },
  { cls: "Class 7", book: "Science (NCERT)", ch: "Acids, Bases and Salts" },
  { cls: "Class 8", book: "Science (NCERT)", ch: "Force and Pressure" },
  { cls: "Class 8", book: "Science (NCERT)", ch: "Microorganisms: Friend and Foe" },
  { cls: "Class 9", book: "Science (NCERT)", ch: "Matter in Our Surroundings" },
  { cls: "Class 9", book: "Science (NCERT)", ch: "Atoms and Molecules" },
  { cls: "Class 9", book: "Science (NCERT)", ch: "Motion" },
  { cls: "Class 10", book: "Science (NCERT)", ch: "Chemical Reactions and Equations" },
  { cls: "Class 10", book: "Science (NCERT)", ch: "Life Processes" },
  { cls: "Class 10", book: "Science (NCERT)", ch: "Electricity" },
  { cls: "Class 10", book: "Science (NCERT)", ch: "Light - Reflection and Refraction" },
  { cls: "Class 10", book: "History — India & Contemporary World II (NCERT)", ch: "Nationalism in India" },
  { cls: "Class 11", book: "Physics — Part 1 (NCERT)", ch: "Laws of Motion" },
  { cls: "Class 11", book: "Biology (NCERT)", ch: "Cell: The Unit of Life" },
  { cls: "Class 11", book: "Chemistry — Part 1 & 2 (NCERT)", ch: "Structure of Atom" },
  { cls: "Class 12", book: "Physics — Part 1 (NCERT)", ch: "Electric Charges and Fields" },
  { cls: "Class 12", book: "Chemistry — Part 1 & 2 (NCERT)", ch: "Electrochemistry" },
  { cls: "Class 12", book: "Biology (NCERT)", ch: "Molecular Basis of Inheritance" },
  { cls: "College / Competitive", book: "Computer Science & Engineering", ch: "Data Structures: Arrays & Linked Lists" },
  { cls: "College / Competitive", book: "Medical / MBBS & NEET", ch: "General Histology: Epithelial & Connective Tissues" }
];

function makeKey(type, cls, content) {
  return `${type}_${cls || "any"}_${content || ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 110);
}

export async function onRequest(context) {
  const { env } = context;
  const apiKey = env.GEMINI_API_KEY;
  const kv = env.STUDYSNAP_KV;
  if (!apiKey || !kv) return new Response("Skipped: missing key or KV", { status: 200 });

  const today = new Date().toISOString().slice(0, 10);
  const usage = (await kv.get("daily_usage", "json")) || { date: today, count: 0 };
  let currentCount = usage.date === today ? usage.count : 0;
  if (currentCount > 900) return new Response("Quota reserved for live users.", { status: 200 });

  const customBooks = (await kv.get("custom_books_catalog", "json")) || [];
  const discoveredBooks = (await kv.get("discovered_catalog", "json")) || [];
  const fullQueue = [...CORE_CHAPTERS];

  for (const entry of [...customBooks, ...discoveredBooks]) {
    if (entry?.cls && entry?.book && Array.isArray(entry.chapters)) {
      for (const ch of entry.chapters) fullQueue.push({ cls: entry.cls, book: entry.book, ch });
    }
  }

  const state = (await kv.get("expand_cursor_state", "json")) || { cursor: 0 };
  let idx = state.cursor % Math.max(1, fullQueue.length);
  const batch = [];
  let scanned = 0;

  while (batch.length < 4 && scanned < fullQueue.length) {
    const item = fullQueue[idx];
    const exists = await kv.get(makeKey("quiz", item.cls, `${item.ch} (${item.book})`));
    if (!exists) batch.push(item);
    idx = (idx + 1) % fullQueue.length;
    scanned++;
  }

  if (batch.length === 0) {
    const dRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: `Return ONLY valid JSON: { "cls": "Class 1 to Class 12 or College / Competitive", "book": "Missing NCERT or College Book Name", "chapters": ["Chapter 1", "Chapter 2", "Chapter 3", "Chapter 4"] }` }] },
          contents: [{ parts: [{ text: "Suggest 1 important NCERT or College textbook and 4 core chapters." }] }],
          generationConfig: { responseMimeType: "application/json" }
        })
      }
    );
    if (dRes.ok) {
      currentCount++;
      const dData = await dRes.json();
      const nb = JSON.parse(dData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
      if (nb.cls && nb.book && Array.isArray(nb.chapters)) {
        for (const ch of nb.chapters.slice(0, 4)) batch.push({ cls: nb.cls, book: nb.book, ch });
        discoveredBooks.push(nb);
        await kv.put("discovered_catalog", JSON.stringify(discoveredBooks.slice(-60)));
      }
    }
  }

  let expanded = 0;
  await Promise.allSettled(
    batch.map(async (item) => {
      const prompt = `Create BOTH a 5-question multiple-choice quiz AND concise revision notes for ${item.cls}, book "${item.book}", chapter "${item.ch}".`;
      const sys = `Return ONLY valid JSON:
{
  "quiz": {
    "title": "${item.cls}: ${item.ch}".slice(0, 42),
    "questions": [{ "q": "Question", "options": ["A","B","C","D"], "answerIndex": 0, "explanation": "Short explanation", "videoQuery": "YouTube query" }]
  },
  "notes": {
    "title": "${item.ch}",
    "overview": "2-3 sentence summary.",
    "keyPoints": ["Point 1", "Point 2", "Point 3", "Point 4"],
    "formulas": ["Rule/Formula 1", "Rule/Formula 2"],
    "examCram": ["Likely Exam Q1 -> Answer", "Likely Exam Q2 -> Answer"],
    "videoQuery": "YouTube query"
  }
}
Plain text only. Exactly 5 questions, 4 options each.`;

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
      if (!res.ok) return;
      const data = await res.json();
      const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
      if (parsed.quiz?.questions?.length) {
        await kv.put(makeKey("quiz", item.cls, `${item.ch} (${item.book})`), JSON.stringify(parsed.quiz));
        await kv.put(makeKey("quiz", item.cls, item.ch), JSON.stringify(parsed.quiz));
      }
      if (parsed.notes?.overview) {
        await kv.put(makeKey("notes", item.cls, `${item.ch} (${item.book})`), JSON.stringify(parsed.notes));
        await kv.put(makeKey("notes", item.cls, item.ch), JSON.stringify(parsed.notes));
      }
      expanded++;
      currentCount++;
    })
  );

  await kv.put("expand_cursor_state", JSON.stringify({ cursor: idx }));
  await kv.put("daily_usage", JSON.stringify({ date: today, count: currentCount }));

  return new Response(`Auto-expanded ${expanded} chapters.`, { status: 200 });
}

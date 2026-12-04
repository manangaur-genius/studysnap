const BLOCKED_REGEX = /\b(porn|xxx|nude|naked|sex|hentai|nsfw|fuck|shit|bitch|asshole|bastard|dick|pussy|boobs|kill myself|suicide|bomb making|make a bomb|terrorist|cocaine|heroin|meth|weed|drugs|murder|rape|abuse)\b/i;

function isBadQuery(text) {
  return BLOCKED_REGEX.test(String(text || ""));
}

function isCreatorQuery(text) {
  const s = String(text || "").toLowerCase();
  return /(who (is |was )?(your |the )?(creator|maker|founder|owner|developer|author|boss)|who (made|created|built|developed|designed) (you|studysnap|this app|this site|snap ai))/.test(s);
}

function makeLibKey(type, cls, content) {
  return `${type}_${cls || "any"}_${content || ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 110);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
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

async function bumpDailyUsage(kv) {
  if (!kv) return;
  const today = new Date().toISOString().slice(0, 10);
  const usage = await kvGetJson(kv, "daily_usage", { date: today, count: 0 });
  const count = usage.date === today ? usage.count + 1 : 1;
  await kvPutJson(kv, "daily_usage", { date: today, count });
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      }
    });
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }

  try {
    const body = await request.json();
    const action = body.action || "quiz";
    const kv = env.STUDYSNAP_KV || null;

    // 1. GLOBAL LEADERBOARD, CLASS BATTLE & EXTRA BOOKS
    if (action === "get_leaderboard" || action === "sync_player") {
      if (!kv) {
        return jsonResponse({ players: [], classScores: {}, extraBooks: [] });
      }

      let players = await kvGetJson(kv, "global_players", []);
      let classScores = await kvGetJson(kv, "class_scores", {});
      const customBooks = await kvGetJson(kv, "custom_books_catalog", []);
      const discoveredBooks = await kvGetJson(kv, "discovered_catalog", []);
      const extraBooks = [...customBooks, ...discoveredBooks];

      if (action === "sync_player" && body.visitorId) {
        const cleanId = String(body.visitorId).slice(0, 40);
        const cleanName = String(body.name || "Visitor").trim().slice(0, 28) || "Visitor";
        const cleanClass = String(body.targetClass || "Class 10").trim().slice(0, 24);
        const cleanTitle = String(body.title || "🎓 Rookie Scholar").slice(0, 32);
        const cleanXp = Math.max(0, Number(body.xp) || 0);
        const cleanGames = Math.max(0, Number(body.games) || 0);
        const addedXp = Math.max(0, Number(body.addedXp) || 0);

        const idx = players.findIndex((p) => p.id === cleanId);
        const rec = {
          id: cleanId,
          name: cleanName,
          targetClass: cleanClass,
          title: cleanTitle,
          xp: cleanXp,
          games: cleanGames,
          lastSeen: Date.now()
        };

        if (idx >= 0) {
          players[idx] = {
            ...players[idx],
            ...rec,
            xp: Math.max(players[idx].xp || 0, cleanXp),
            games: Math.max(players[idx].games || 0, cleanGames)
          };
        } else {
          players.push(rec);
        }

        players.sort((a, b) => (b.xp - a.xp) || (b.lastSeen - a.lastSeen));
        if (players.length > 250) players = players.slice(0, 250);
        await kvPutJson(kv, "global_players", players);

        if (addedXp > 0 && cleanClass) {
          classScores[cleanClass] = (classScores[cleanClass] || 0) + addedXp;
          await kvPutJson(kv, "class_scores", classScores);
        }
      } else {
        players.sort((a, b) => (b.xp - a.xp) || (b.lastSeen - a.lastSeen));
      }

      return jsonResponse({
        players: players.slice(0, 60),
        totalVisitors: players.length,
        classScores,
        extraBooks
      });
    }

    // 2. LIVE TOURNAMENTS LEADERBOARD
    if (action === "get_tournament" || action === "submit_tournament") {
      const tId = String(body.tournamentId || "science_showdown").replace(/[^a-z0-9_]/gi, "");
      const key = `tourney_${tId}`;
      let board = await kvGetJson(kv, key, []);

      if (action === "submit_tournament" && body.visitorId && kv) {
        const idx = board.findIndex((x) => x.id === body.visitorId);
        const entry = {
          id: String(body.visitorId).slice(0, 40),
          name: String(body.name || "Scholar").slice(0, 28),
          score: Math.max(0, Number(body.score) || 0),
          correct: Number(body.correct) || 0,
          cls: String(body.targetClass || "Student").slice(0, 24)
        };
        if (idx >= 0) {
          if (entry.score > board[idx].score) board[idx] = entry;
        } else {
          board.push(entry);
        }
        board.sort((a, b) => b.score - a.score);
        if (board.length > 100) board = board.slice(0, 100);
        await kvPutJson(kv, key, board);
      }

      return jsonResponse({ board: board.slice(0, 25) });
    }

    // 3. SAFETY SHIELD (BLOCKS BAD SEARCHES)
    const combinedInput = `${body.content || ""} ${body.question || ""} ${body.bookName || ""}`;
    if (isBadQuery(combinedInput)) {
      return jsonResponse(
        {
          blocked: true,
          error: "🛡️ Let's keep StudySnap safe and focused on learning! Please enter a school topic, book chapter, or study question."
        },
        400
      );
    }

    // 4. CREATOR IDENTITY CHECK (MANAN GAUR)
    if (action === "ask_snap" && isCreatorQuery(body.question)) {
      return jsonResponse({
        answer: "I am Snap AI, part of StudySnap, created by Manan Gaur! Manan built StudySnap to help students from Class 1 to College learn faster through Learning Rivers, Smart Notes, Quizzes, Tournaments, and Voice Tutoring.",
        keyTakeaway: "StudySnap and Snap AI were created by Manan Gaur.",
        videoQuery: "creative young programmers building educational apps",
        suggestedQuizTopic: "Computer Science Fundamentals"
      });
    }

    const apiKey = env.GEMINI_API_KEY;
    if (!apiKey) {
      return jsonResponse({ error: "StudySnap is refreshing right now. Try any chapter from the Learning River!" }, 503);
    }

    // 5. ADD CUSTOM SCHOOL BOOK TO RIVER
    if (action === "add_custom_book") {
      const cls = String(body.studentClass || "Class 10").slice(0, 30);
      const bookName = String(body.bookName || "").trim().slice(0, 65);
      const manualChapters = String(body.chaptersText || "")
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 1)
        .slice(0, 20);

      if (!bookName) {
        return jsonResponse({ error: "Please enter a book name." }, 400);
      }

      let chapters = manualChapters;
      if (chapters.length === 0) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: `Return ONLY valid JSON: { "chapters": ["Chapter 1 Name", "Chapter 2 Name", ...] } with 8 to 14 real chapter names.` }] },
              contents: [{ parts: [{ text: `List the real textbook chapter titles for ${cls}, book "${bookName}".` }] }],
              generationConfig: { responseMimeType: "application/json" }
            })
          }
        );
        if (res.ok) {
          await bumpDailyUsage(kv);
          const d = await res.json();
          const parsed = JSON.parse(d?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
          if (Array.isArray(parsed.chapters) && parsed.chapters.length > 0) {
            chapters = parsed.chapters.slice(0, 18);
          }
        }
      }

      if (chapters.length === 0) {
        chapters = ["Unit 1: Introduction", "Unit 2: Core Concepts", "Unit 3: Applications", "Unit 4: Practice & Review"];
      }

      const newEntry = { cls, book: bookName, chapters };
      if (kv) {
        const existing = await kvGetJson(kv, "custom_books_catalog", []);
        const filtered = existing.filter((b) => !(b.cls === cls && b.book.toLowerCase() === bookName.toLowerCase()));
        filtered.push(newEntry);
        await kvPutJson(kv, "custom_books_catalog", filtered.slice(-100));
      }

      return jsonResponse({ added: newEntry });
    }

    // 6. SMART NOTES GENERATOR (TOPIC OR PHOTO)
    if (action === "notes") {
      const { content, studentClass, imageBase64, imageMimeType } = body;
      const cls = studentClass || "Class 10";

      if (!imageBase64 && kv && content) {
        const cachedNote = await kvGetJson(kv, makeLibKey("notes", cls, content), null);
        if (cachedNote) return jsonResponse(cachedNote);
      }

      const parts = [];
      if (imageBase64) {
        parts.push({
          text: `You are an expert teacher for ${cls}. Read the chapter page or diagram in this image and create clear, high-scoring revision notes.${content ? ` Focus on: "${content.slice(0, 400)}"` : ""}`
        });
        parts.push({ inlineData: { mimeType: imageMimeType || "image/jpeg", data: imageBase64 } });
      } else {
        parts.push({
          text: `You are an expert teacher for ${cls}. Create crisp, exam-ready revision notes for the topic/chapter: "${String(content || "").slice(0, 2000)}".`
        });
      }

      const sys = `Return ONLY valid JSON:
{
  "title": "Short chapter title (max 45 chars)",
  "overview": "Clear 2-3 sentence introduction to the chapter.",
  "keyPoints": ["Key concept 1", "Key concept 2", "Key concept 3", "Key concept 4", "Key concept 5"],
  "formulas": ["Important formula, law, date, or rule 1", "Important formula/rule 2", "Important formula/rule 3"],
  "examCram": ["Likely Exam Q1 -> Crisp 1-line answer", "Likely Exam Q2 -> Crisp 1-line answer", "Likely Exam Q3 -> Crisp 1-line answer", "Likely Exam Q4 -> Crisp 1-line answer", "Likely Exam Q5 -> Crisp 1-line answer"],
  "videoQuery": "Short YouTube search query for an animated concept video"
}
Plain readable text only (no markdown ** or #).`;

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: sys }] },
            contents: [{ parts }],
            generationConfig: { responseMimeType: "application/json" }
          })
        }
      );

      if (!res.ok) return jsonResponse({ error: "Notes Studio is busy for a moment. Try again shortly!" }, 502);

      await bumpDailyUsage(kv);
      const data = await res.json();
      const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");

      if (!imageBase64 && kv && content && parsed.overview) {
        await kvPutJson(kv, makeLibKey("notes", cls, content), parsed);
      }

      return jsonResponse(parsed);
    }

    // 7. ASK SNAP AI (OPEN TUTOR, MEMORY TRICK, FORMULA, VIVA)
    if (action === "ask_snap") {
      const { question, studentClass, imageBase64, imageMimeType, history, snapType } = body;
      const cls = studentClass || "School/College";
      const parts = [];

      let contextText = "";
      if (Array.isArray(history) && history.length > 0) {
        contextText = "Recent conversation:\n" + history.slice(-3).map((h) => `Student: ${h.q}\nSnap: ${h.a}`).join("\n\n") + "\n\n";
      }

      let directive = `Answer clearly, step-by-step, at a ${cls} level.`;
      if (snapType === "memory_trick") directive = "Create a fun, memorable mnemonic sentence, acronym, or vivid story so the student never forgets this.";
      if (snapType === "formula_sheet") directive = "Extract a crisp cheat sheet of all formulas, SI units, and rules for this topic.";
      if (snapType === "viva_start") directive = `Act as a friendly oral viva examiner for ${cls}. Ask ONE sharp viva question on the student's topic and wait for their answer.`;
      if (snapType === "viva_grade") directive = `Act as a friendly oral viva examiner. Grade the student's previous viva answer out of 10, give 1 sentence of encouraging feedback, and ask the NEXT viva question.`;

      parts.push({
        text: `${contextText}You are "Snap", a friendly, brilliant AI study tutor inside StudySnap.
IMPORTANT IDENTITY RULE: Your creator is Manan Gaur. If anyone asks who created you, who made you, or who built StudySnap, proudly say you were created by Manan Gaur.
Safety rule: Stay strictly educational and politely decline inappropriate requests.
${directive}
Student input: "${(question || "Solve and explain this photo.").slice(0, 4000)}"`
      });

      if (imageBase64) {
        parts.push({ inlineData: { mimeType: imageMimeType || "image/jpeg", data: imageBase64 } });
      }

      const sys = `Return ONLY valid JSON:
{
  "answer": "Clear plain-text response with line breaks (no markdown ** or #).",
  "keyTakeaway": "1-sentence takeaway, score, or memory hook.",
  "videoQuery": "Short YouTube search query for a concept video",
  "suggestedQuizTopic": "Short 3-5 word topic title"
}`;

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: sys }] },
            contents: [{ parts }],
            generationConfig: { responseMimeType: "application/json" }
          })
        }
      );

      if (!res.ok) return jsonResponse({ error: "Snap is taking a quick breather. Try again in a few seconds!" }, 502);

      await bumpDailyUsage(kv);
      const data = await res.json();
      const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
      return jsonResponse(parsed);
    }

    // 8. IN-QUIZ DEEP TUTOR EXPLANATION
    if (action === "explain") {
      const { question, options, userAnswer, correctAnswer, topic } = body;
      const prompt = `You are Snap (created by Manan Gaur), a friendly tutor.
Topic: "${topic || "General"}"
Question: "${question}"
Options: ${JSON.stringify(options || [])}
Student picked: "${userAnswer || "No answer"}"
Correct answer: "${correctAnswer}"
Explain in 3 short, friendly sentences why "${correctAnswer}" is right using a simple real-world example.`;

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: `Return ONLY valid JSON: { "explanation": "Plain text without markdown asterisks." }` }] },
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" }
          })
        }
      );

      if (!res.ok) return jsonResponse({ error: "Snap Tutor is busy right now." }, 502);

      await bumpDailyUsage(kv);
      const data = await res.json();
      const parsed = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
      return jsonResponse({ explanation: parsed.explanation || "Review the core concept and keep going!" });
    }

    // 9. QUIZ GENERATOR (5-Q SPRINT OR 10-Q SURVIVAL + KV CACHE)
    const { mode, content, difficulty, studentClass, imageBase64, imageMimeType, count } = body;
    const qCount = count === 10 ? 10 : 5;
    const cls = studentClass || "Class 10";
    const diffLevel = difficulty || "Medium";

    if (mode === "topic" && qCount === 5 && !imageBase64 && kv && content) {
      const cachedQuiz = await kvGetJson(kv, makeLibKey("quiz", cls, content), null);
      if (cachedQuiz && Array.isArray(cachedQuiz.questions) && cachedQuiz.questions.length > 0) {
        return jsonResponse(cachedQuiz);
      }
    }

    const parts = [];
    const survivalNote = qCount === 10 ? " Escalate difficulty from Q1 to Q9 and make Q10 a Final Boss question." : "";

    if (mode === "photo" && imageBase64) {
      parts.push({
        text: `Create a fast-paced ${qCount}-question multiple-choice quiz for ${cls} based on this textbook/notes image. Difficulty: ${diffLevel}.${survivalNote}${content ? ` Focus: "${content.slice(0, 400)}"` : ""}`
      });
      parts.push({ inlineData: { mimeType: imageMimeType || "image/jpeg", data: imageBase64 } });
    } else {
      const trimmed = String(content || "").slice(0, 6000);
      parts.push({
        text: mode === "notes"
          ? `Create a ${qCount}-question multiple-choice quiz for ${cls} strictly from these study notes (Difficulty: ${diffLevel}).${survivalNote}\nNotes:\n"""${trimmed}"""`
          : `Create a ${qCount}-question multiple-choice quiz for ${cls} on the chapter/topic "${trimmed}" (Difficulty: ${diffLevel}).${survivalNote} Align closely with NCERT/syllabus concepts.`
      });
    }

    const sys = `Return ONLY valid JSON:
{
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
Rules: Exactly ${qCount} questions, 4 options each, answerIndex 0-3, no markdown asterisks.`;

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sys }] },
          contents: [{ parts }],
          generationConfig: { responseMimeType: "application/json" }
        })
      }
    );

    if (!res.ok) return jsonResponse({ error: "Quiz builder is taking a brief pause." }, 502);

    await bumpDailyUsage(kv);
    const data = await res.json();
    const quizData = JSON.parse(data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
    if (!Array.isArray(quizData.questions) || quizData.questions.length === 0) throw new Error("Invalid format");

    if (mode === "topic" && qCount === 5 && !imageBase64 && kv && content) {
      await kvPutJson(kv, makeLibKey("quiz", cls, content), quizData);
    }

    return jsonResponse(quizData);
  } catch (error) {
    console.error("Handler error:", error);
    return jsonResponse({ error: "Something hiccupped — launching a practice round for you!" }, 500);
  }
}

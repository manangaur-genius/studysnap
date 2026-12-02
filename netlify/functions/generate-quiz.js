const { getStore, connectLambda } = require("@netlify/blobs");

function getGlobalStore(event) {
  try {
    connectLambda(event);
    return getStore("studysnap-global-v1");
  } catch (err) {
    console.warn("Blobs store init warning:", err.message);
    return null;
  }
}

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Method Not Allowed" }) };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const action = body.action || "quiz";

    // ====================================================
    // ACTION 1: LIVE GLOBAL LEADERBOARD (ALL REAL VISITORS)
    // ====================================================
    if (action === "get_leaderboard" || action === "sync_player") {
      const store = getGlobalStore(event);
      if (!store) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ players: [], storageReady: false }),
        };
      }

      let players = [];
      try {
        const existing = await store.get("players", { type: "json" });
        if (Array.isArray(existing)) players = existing;
      } catch {
        players = [];
      }

      if (action === "sync_player" && body.visitorId) {
        const cleanId = String(body.visitorId).slice(0, 40);
        const cleanName = String(body.name || "Visitor").trim().slice(0, 28) || "Visitor";
        const cleanClass = String(body.targetClass || "Student").trim().slice(0, 24);
        const cleanTitle = String(body.title || "🎓 Rookie Scholar").slice(0, 30);
        const cleanXp = Math.max(0, Number(body.xp) || 0);
        const cleanGames = Math.max(0, Number(body.games) || 0);

        const idx = players.findIndex((p) => p.id === cleanId);
        const record = {
          id: cleanId,
          name: cleanName,
          targetClass: cleanClass,
          title: cleanTitle,
          xp: cleanXp,
          games: cleanGames,
          lastSeen: Date.now(),
        };

        if (idx >= 0) {
          players[idx] = {
            ...players[idx],
            ...record,
            xp: Math.max(players[idx].xp || 0, cleanXp),
            games: Math.max(players[idx].games || 0, cleanGames),
          };
        } else {
          players.push(record);
        }

        // Sort by highest XP first, then most recently active, and keep top 250 visitors
        players.sort((a, b) => (b.xp - a.xp) || (b.lastSeen - a.lastSeen));
        if (players.length > 250) players = players.slice(0, 250);

        await store.setJSON("players", players);
      } else {
        players.sort((a, b) => (b.xp - a.xp) || (b.lastSeen - a.lastSeen));
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          players: players.slice(0, 50),
          totalVisitors: players.length,
          storageReady: true,
        }),
      };
    }

    // ====================================================
    // CHECK GEMINI API KEY FOR AI ACTIONS
    // ====================================================
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return {
        statusCode: 503,
        headers,
        body: JSON.stringify({ error: "API_KEY_MISSING", message: "Server API key not configured." }),
      };
    }

    // ====================================================
    // ACTION 2: "ASK SNAP AI" (TUTOR, MEMORY TRICK, FORMULAS)
    // ====================================================
    if (action === "ask_snap") {
      const { question, imageBase64, imageMimeType, history, snapType } = body;

      if (!question && !imageBase64) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Please ask a question or upload a photo for Snap AI." }),
        };
      }

      const parts = [];
      let contextText = "";
      if (Array.isArray(history) && history.length > 0) {
        const recent = history.slice(-2).map(h => `Student: ${h.q}\nSnap AI: ${h.a}`).join("\n\n");
        contextText = `Previous conversation context:\n${recent}\n\n`;
      }

      let specializedDirective = "Answer the student's question clearly, accurately, and step-by-step.";
      if (snapType === "memory_trick") {
        specializedDirective = "Create a funny, super-memorable mnemonic sentence, acronym, or vivid story so the student never forgets this concept or list.";
      } else if (snapType === "formula_sheet") {
        specializedDirective = "Extract a crisp, well-organized cheat sheet of all key formulas, equations, SI units, and rules for this topic.";
      }

      const promptText = `${contextText}You are "Snap", a friendly, brilliant AI study assistant for school and competitive exam students (CBSE/NCERT, Science, Maths, Humanities, Coding).
${specializedDirective}
Student's request: "${(question || "Solve and explain the problem shown in this image.").slice(0, 4000)}"`;

      parts.push({ text: promptText });

      if (imageBase64) {
        parts.push({
          inlineData: {
            mimeType: imageMimeType || "image/jpeg",
            data: imageBase64,
          },
        });
      }

      const systemInstruction = `Return ONLY valid JSON matching this exact structure:
{
  "answer": "Clear, structured response in plain text with line breaks (do NOT use markdown asterisks ** or # so voice reader sounds natural).",
  "keyTakeaway": "1-sentence core formula, memory trick, or golden rule.",
  "videoQuery": "Short YouTube search query for a 3-minute animated explainer video on this exact concept",
  "suggestedQuizTopic": "Short 3-5 word topic title so the student can immediately launch a quiz on this concept"
}`;

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ parts }],
            generationConfig: { responseMimeType: "application/json" },
          }),
        }
      );

      if (!response.ok) {
        return {
          statusCode: response.status === 429 ? 429 : 502,
          headers,
          body: JSON.stringify({
            error: response.status === 429 ? "Snap AI is cooling down (rate limit). Try again in a few seconds!" : "Snap AI is busy right now.",
          }),
        };
      }

      const data = await response.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      const parsed = JSON.parse(rawText || "{}");

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          answer: parsed.answer || "Here is the explanation for your question.",
          keyTakeaway: parsed.keyTakeaway || "",
          videoQuery: parsed.videoQuery || question || "NCERT concept explanation",
          suggestedQuizTopic: parsed.suggestedQuizTopic || (question || "General Science").slice(0, 40),
        }),
      };
    }

    // ====================================================
    // ACTION 3: AI DEEP TUTOR EXPLANATION (IN-QUIZ)
    // ====================================================
    if (action === "explain") {
      const { question, options, userAnswer, correctAnswer, topic } = body;

      if (!question || !correctAnswer) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Missing question details for explanation." }),
        };
      }

      const tutorPrompt = `You are a friendly, brilliant school tutor. A student just answered a quiz question on "${topic || "General"}".
Question: "${question}"
Options: ${JSON.stringify(options || [])}
Student selected: "${userAnswer || "Timed out / No answer"}"
Correct answer: "${correctAnswer}"

Explain clearly in 3 to 4 short sentences:
1. Why "${correctAnswer}" is the right answer using a simple, memorable real-world example or memory trick.
2. If the student picked a wrong option, briefly clarify why that option is a common trap.
Keep it conversational, encouraging, and easy to listen to when read aloud.`;

      const systemInstruction = `Return ONLY valid JSON matching this exact structure:
{
  "explanation": "Your clear 3-4 sentence tutor explanation here without markdown asterisks."
}`;

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ parts: [{ text: tutorPrompt }] }],
            generationConfig: { responseMimeType: "application/json" },
          }),
        }
      );

      if (!response.ok) {
        return {
          statusCode: response.status === 429 ? 429 : 502,
          headers,
          body: JSON.stringify({ error: "AI Tutor is busy right now. Try again shortly." }),
        };
      }

      const data = await response.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      const parsed = JSON.parse(rawText || "{}");

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          explanation: parsed.explanation || "Review the core concept behind this question and try another round!",
        }),
      };
    }

    // ====================================================
    // ACTION 4: QUIZ GENERATOR (5-Q SPRINT OR 10-Q SURVIVAL)
    // ====================================================
    const { mode, content, difficulty, imageBase64, imageMimeType, count } = body;
    const qCount = count === 10 ? 10 : 5;
    const diffLevel = difficulty || "Medium";
    const parts = [];

    const survivalNote = qCount === 10
      ? " Escalate difficulty gradually from Q1 to Q9, and make Q10 a clever, high-yield Final Boss question."
      : "";

    if (mode === "photo" && imageBase64) {
      const promptText = `You are an expert CBSE/NCERT and competitive exam quiz designer. Carefully read the textbook page, diagram, or handwritten notes in this image. Create a fast-paced ${qCount}-question multiple-choice arcade quiz based on the concepts shown. Difficulty level: ${diffLevel}.${survivalNote}${content ? ` Additional focus: "${content.slice(0, 500)}"` : ""}`;
      parts.push({ text: promptText });
      parts.push({
        inlineData: {
          mimeType: imageMimeType || "image/jpeg",
          data: imageBase64,
        },
      });
    } else {
      if (!content || content.trim().length < 2) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Please provide a topic, study notes, or a photo." }),
        };
      }

      const trimmedContent = content.slice(0, 6000);
      const promptText =
        mode === "notes"
          ? `You are an expert CBSE/NCERT quiz designer. Create a fast-paced ${qCount}-question multiple-choice arcade quiz strictly based on the following study notes. Difficulty level: ${diffLevel}.${survivalNote}
Study Notes:
"""${trimmedContent}"""`
          : `You are an expert CBSE/NCERT quiz designer. Create a fast-paced ${qCount}-question multiple-choice arcade quiz on the topic/chapter: "${trimmedContent}". Difficulty level: ${diffLevel}.${survivalNote} Include high-yield conceptual and board-exam style questions.`;
      parts.push({ text: promptText });
    }

    const systemInstruction = `Return ONLY valid JSON matching this exact structure:
{
  "title": "Short catchy title for the quiz (max 40 chars)",
  "questions": [
    {
      "q": "Concise, punchy question text (max 140 chars)",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "answerIndex": 0,
      "explanation": "Crisp 1-2 sentence explanation of why the correct option is right.",
      "videoQuery": "Short YouTube search query for a 3-minute animated/NCERT concept video on this exact question"
    }
  ]
}
Rules:
- Exactly ${qCount} questions.
- Exactly 4 options per question.
- answerIndex must be an integer 0, 1, 2, or 3.
- Keep questions crisp and readable for a 15-second timer.`;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ parts }],
          generationConfig: { responseMimeType: "application/json" },
        }),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      console.error("Gemini API Error:", errText);
      return {
        statusCode: response.status === 429 ? 429 : 502,
        headers,
        body: JSON.stringify({
          error: response.status === 429 ? "Rate limit reached. Try again in a moment." : "AI service busy.",
        }),
      };
    }

    const data = await response.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;

    if (!rawText) {
      throw new Error("Empty response from Gemini");
    }

    const quizData = JSON.parse(rawText);

    if (!Array.isArray(quizData.questions) || quizData.questions.length === 0) {
      throw new Error("Invalid quiz format returned");
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(quizData),
    };
  } catch (error) {
    console.error("Function Error:", error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: "Failed to generate response. Try again shortly." }),
    };
  }
};

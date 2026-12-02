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

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return {
      statusCode: 503,
      headers,
      body: JSON.stringify({ error: "API_KEY_MISSING", message: "Server API key not configured." }),
    };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const action = body.action || "quiz";

    // ====================================================
    // MODE A: "ASK SNAP AI" OPEN HOMEWORK & CONCEPT TUTOR
    // ====================================================
    if (action === "ask_snap") {
      const { question, imageBase64, imageMimeType, history } = body;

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

      const promptText = `${contextText}You are "Snap", a friendly, brilliant AI study assistant for school and competitive exam students (CBSE/NCERT, Science, Maths, Humanities, Coding).
Answer the student's question clearly, accurately, and step-by-step.
Student's question: "${(question || "Solve and explain the problem shown in this image.").slice(0, 4000)}"`;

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
  "answer": "Clear, structured step-by-step explanation in plain text with line breaks (do NOT use markdown asterisks ** or # so voice reader sounds natural).",
  "keyTakeaway": "1-sentence core formula, rule, or memory trick.",
  "videoQuery": "Short YouTube search query for a 3-minute animated explainer video on this exact concept",
  "suggestedQuizTopic": "Short 3-5 word topic title so the student can immediately launch a 5-question quiz on this concept"
}`;

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ parts }],
            generationConfig: {
              responseMimeType: "application/json",
            },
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
    // MODE B: AI DEEP TUTOR EXPLANATION (IN-QUIZ)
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
            generationConfig: {
              responseMimeType: "application/json",
            },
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
    // MODE C: 5-QUESTION ARCADE QUIZ GENERATOR
    // ====================================================
    const { mode, content, difficulty, imageBase64, imageMimeType } = body;
    const diffLevel = difficulty || "Medium";
    const parts = [];

    if (mode === "photo" && imageBase64) {
      const promptText = `You are an expert CBSE/NCERT and competitive exam quiz designer. Carefully read the textbook page, diagram, or handwritten notes in this image. Create a fast-paced 5-question multiple-choice arcade quiz based on the concepts shown. Difficulty level: ${diffLevel}.${content ? ` Additional focus: "${content.slice(0, 500)}"` : ""}`;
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
          ? `You are an expert CBSE/NCERT quiz designer. Create a fast-paced 5-question multiple-choice arcade quiz strictly based on the following study notes. Difficulty level: ${diffLevel}.
Study Notes:
"""${trimmedContent}"""`
          : `You are an expert CBSE/NCERT quiz designer. Create a fast-paced 5-question multiple-choice arcade quiz on the topic/chapter: "${trimmedContent}". Difficulty level: ${diffLevel}. Include high-yield conceptual and board-exam style questions.`;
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
- Exactly 5 questions.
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
          generationConfig: {
            responseMimeType: "application/json",
          },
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

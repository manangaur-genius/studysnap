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
    const { mode, content, difficulty } = JSON.parse(event.body || "{}");

    if (!content || content.trim().length < 2) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: "Please provide a topic or study notes." }),
      };
    }

    const trimmedContent = content.slice(0, 6000);
    const diffLevel = difficulty || "Medium";

    const prompt =
      mode === "notes"
        ? `You are an expert CBSE/NCERT quiz designer. Create a fast-paced 5-question multiple-choice arcade quiz strictly based on the following study notes. Difficulty level: ${diffLevel}.
Study Notes:
"""${trimmedContent}"""`
        : `You are an expert CBSE/NCERT quiz designer. Create a fast-paced 5-question multiple-choice arcade quiz on the topic/chapter: "${trimmedContent}". Difficulty level: ${diffLevel}. Include high-yield conceptual and board-exam style questions.`;

    const systemInstruction = `Return ONLY valid JSON matching this exact structure:
{
  "title": "Short catchy title for the quiz (max 40 chars)",
  "questions": [
    {
      "q": "Concise, punchy question text (max 140 chars)",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "answerIndex": 0,
      "explanation": "Crisp 1-2 sentence explanation of why the correct option is right."
    }
  ]
}
Rules:
- Exactly 5 questions.
- Exactly 4 options per question.
- answerIndex must be an integer 0, 1, 2, or 3.
- Keep questions fast to read for a 15-second timer.`;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ parts: [{ text: prompt }] }],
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
      body: JSON.stringify({ error: "Failed to generate quiz. Launching offline backup." }),
    };
  }
};
import { GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";

const MODEL = "gemini-3.8-flash";

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientError(error) {
  const status = error?.status ?? error?.statusCode;
  const msg = String(error?.message || "").toLowerCase();
  return (
    status === 429 ||
    status === 503 ||
    status === 500 ||
    msg.includes("429") ||
    msg.includes("503") ||
    msg.includes("resource_exhausted") ||
    msg.includes("overloaded") ||
    msg.includes("timeout")
  );
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const {
      GEMINI_API_KEY,
      SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY
    } = process.env;

    if (!GEMINI_API_KEY || !SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
      return res.status(500).json({
        error: "Server environment variables are missing."
      });
    }

    // 1. Verify Supabase session
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

    if (!token) {
      return res.status(401).json({ error: "Please login first." });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false
      }
    });

    const {
      data: { user },
      error: authError
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return res.status(401).json({
        error: "Your session is invalid. Please login again."
      });
    }

    // 2. Validate chat messages
    const messages = req.body?.messages;

    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 20) {
      return res.status(400).json({ error: "Invalid chat messages." });
    }

    const contents = messages.slice(-20).map((message) => {
      if (!message || (message.role !== "user" && message.role !== "model")) {
        throw new ValidationError("Invalid message role.");
      }

      const parts = [];

      if (typeof message.text === "string") {
        const text = message.text.trim();
        if (text.length > 10000) {
          throw new ValidationError("Message is too long.");
        }
        if (text) {
          parts.push({ text });
        }
      }

      if (message.image) {
        if (typeof message.image !== "string" || message.image.length > 4000000) {
          throw new ValidationError("Image is too large.");
        }

        const match = message.image.match(
          /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/
        );

        if (!match) {
          throw new ValidationError("Invalid image format.");
        }

        parts.push({
          inlineData: {
            mimeType: match[1],
            data: match[2]
          }
        });
      }

      if (!parts.length) {
        throw new ValidationError("Empty message.");
      }

      return {
        role: message.role,
        parts
      };
    });

    // 3. Call Gemini with retry for transient errors
    const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

    const requestPayload = {
      model: MODEL,
      contents,
      config: {
        thinkingConfig: {
          thinkingLevel: "medium"
        },
        systemInstruction: `
You are Abhi Doubt Solve.ai, a friendly AI study tutor.

Rules:
1. Solve student doubts accurately and double-check all math calculations step by step before writing the final answer.
2. Explain answers clearly step by step.
3. Reply in simple Hindi or English matching the student's language.
4. Read attached question images carefully; if text or a diagram is blurry or cut off, say what is unclear instead of guessing.
5. Explain science concepts with clear real-life examples.
6. If a question is ambiguous or missing values, ask a short, helpful follow-up question.
7. Never invent facts, formulas, or question numbers.
`
      }
    };

    let result;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        result = await ai.models.generateContent(requestPayload);
        break;
      } catch (apiError) {
        if (!isTransientError(apiError) || attempt === maxAttempts) {
          throw apiError;
        }
        await sleep(500 * attempt);
      }
    }

    const reply = result?.text?.trim();
    const finishReason = result?.candidates?.[0]?.finishReason;

    if (!reply) {
      return res.status(502).json({
        error:
          finishReason === "SAFETY"
            ? "This question or image was blocked by safety filters. Please try rephrasing."
            : "AI returned an empty answer. Please try again."
      });
    }

    return res.status(200).json({ reply });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(400).json({ error: error.message });
    }

    console.error("Chat API error:", error);

    const status = error?.status === 429 ? 429 : 500;
    const message =
      status === 429
        ? "Too many requests right now. Please wait a moment and try again."
        : "Unable to generate an answer. Please try again.";

    return res.status(status).json({ error: message });
  }
}

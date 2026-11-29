import { GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";

const MODEL = "gemini-3.8-flash";
const AUTH_TIMEOUT_MS = 12000;
const GEMINI_TIMEOUT_MS = 50000;

// Supabase request timeout
function fetchWithTimeout(timeoutMs) {
  return async (url, options = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      timeoutMs
    );

    try {
      return await fetch(url, {
        ...options,
        signal: controller.signal
      });
    } catch (error) {
      if (error.name === "AbortError") {
        const timeoutError = new Error("Request timed out.");
        timeoutError.code = "ETIMEDOUT";
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

export default async function handler(req, res) {
  const startedAt = Date.now();

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed."
    });
  }

  try {
    const {
      GEMINI_API_KEY,
      SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY
    } = process.env;

    if (
      !GEMINI_API_KEY ||
      !SUPABASE_URL ||
      !SUPABASE_PUBLISHABLE_KEY
    ) {
      return res.status(500).json({
        error: "Server environment variables are missing."
      });
    }

    // Verify Supabase login
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7)
      : "";

    if (!token) {
      return res.status(401).json({
        error: "Please login first."
      });
    }

    const supabase = createClient(
      SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false
        },
        global: {
          fetch: fetchWithTimeout(AUTH_TIMEOUT_MS)
        }
      }
    );

    const authStartedAt = Date.now();
    let authResult;

    try {
      authResult = await supabase.auth.getUser(token);
    } catch (error) {
      console.error("Supabase auth error:", error.message);

      return res.status(
        error.code === "ETIMEDOUT" ? 504 : 502
      ).json({
        error: error.code === "ETIMEDOUT"
          ? "Login verification timed out. Please try again."
          : "Could not verify your login. Please try again."
      });
    }

    console.info("Supabase auth completed:", {
      durationMs: Date.now() - authStartedAt
    });

    if (authResult.error || !authResult.data?.user) {
      return res.status(401).json({
        error: "Your session is invalid. Please login again."
      });
    }

    // Validate messages
    const messages = req.body?.messages;

    if (
      !Array.isArray(messages) ||
      messages.length === 0 ||
      messages.length > 20
    ) {
      return res.status(400).json({
        error: "Invalid chat messages."
      });
    }

    // Convert messages into Gemini format
    const contents = messages.slice(-20).map(message => {
      if (
        message.role !== "user" &&
        message.role !== "model"
      ) {
        throw new Error("Invalid message role.");
      }

      const parts = [];

      if (typeof message.text === "string") {
        const text = message.text.trim();

        if (text.length > 10000) {
          throw new Error("Message is too long.");
        }

        if (text) {
          parts.push({ text });
        }
      }

      // Image support
      if (message.image) {
        if (
          typeof message.image !== "string" ||
          message.image.length > 4000000
        ) {
          throw new Error("Image is too large.");
        }

        const match = message.image.match(
          /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/
        );

        if (!match) {
          throw new Error("Invalid image format.");
        }

        parts.push({
          inlineData: {
            mimeType: match[1],
            data: match[2]
          }
        });
      }

      if (!parts.length) {
        throw new Error("Empty message.");
      }

      return {
        role: message.role,
        parts
      };
    });

    // Gemini connection with timeout and retries disabled
    const ai = new GoogleGenAI({
      apiKey: GEMINI_API_KEY,
      httpOptions: {
        timeout: GEMINI_TIMEOUT_MS,
        retryOptions: {
          attempts: 1
        }
      }
    });

    const geminiStartedAt = Date.now();

    let result;

    try {
      result = await ai.models.generateContent({
        model: MODEL,
        contents,
        config: {
          temperature: 0.3,
          maxOutputTokens: 2048,
          systemInstruction: `
You are Abhi Doubt Solve.ai, a friendly AI study tutor.

Your job:
1. Solve student doubts accurately.
2. Explain answers step by step.
3. Use simple Hindi or English based on the student's language.
4. Understand attached question images.
5. Explain mathematics with clear calculations.
6. Explain science concepts with examples.
7. If a question is unclear, ask a helpful follow-up.
8. Never invent facts or pretend to read an unclear image.

Be friendly, educational and easy to understand.
`
        }
      });
    } catch (error) {
      console.error("Gemini request failed:", {
        message: error.message,
        durationMs: Date.now() - geminiStartedAt
      });

      if (
        error.name === "AbortError" ||
        error.name === "TimeoutError" ||
        error.message?.toLowerCase().includes("timeout")
      ) {
        return res.status(504).json({
          error: "AI is taking too long to respond. Please try again."
        });
      }

      return res.status(502).json({
        error: "Could not connect to the AI service. Please try again."
      });
    }

    console.info("Gemini completed:", {
      durationMs: Date.now() - geminiStartedAt
    });

    const reply = result.text;

    if (!reply || !reply.trim()) {
      return res.status(502).json({
        error: "The AI returned an empty answer. Please try again."
      });
    }

    console.info("Chat completed:", {
      totalDurationMs: Date.now() - startedAt
    });

    return res.status(200).json({
      reply: reply.trim()
    });

  } catch (error) {
    console.error("Chat API error:", error);

    const validationErrors = [
      "Invalid message role.",
      "Message is too long.",
      "Image is too large.",
      "Invalid image format.",
      "Empty message."
    ];

    if (validationErrors.includes(error.message)) {
      return res.status(400).json({
        error: error.message
      });
    }

    return res.status(500).json({
      error: "Something went wrong while generating the answer. Please try again."
    });
  }
    }


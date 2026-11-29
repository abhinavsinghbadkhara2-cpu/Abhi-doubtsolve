import { createClient } from "@supabase/supabase-js";

const MODEL = "gemini-3.8-flash";
const AUTH_TIMEOUT = 12000;
const AI_TIMEOUT = 50000;

function fetchTimeout(ms) {
  return async (url, options = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);

    try {
      return await fetch(url, {
        ...options,
        signal: controller.signal
      });
    } catch (error) {
      if (error.name === "AbortError") {
        const e = new Error("Request timed out");
        e.code = "ETIMEDOUT";
        throw e;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

export default async function handler(req, res) {
  const started = Date.now();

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

    if (!GEMINI_API_KEY || !SUPABASE_URL ||
        !SUPABASE_PUBLISHABLE_KEY) {
      return res.status(500).json({
        error: "Server environment variables are missing."
      });
    }

    // Supabase authentication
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
          fetch: fetchTimeout(AUTH_TIMEOUT)
        }
      }
    );

    const authStart = Date.now();
    const { data, error } =
      await supabase.auth.getUser(token);

    console.info("AUTH TIME:", Date.now() - authStart);

    if (error || !data?.user) {
      return res.status(401).json({
        error: "Your session is invalid. Please login again."
      });
    }

    // Validate messages
    const messages = req.body?.messages;

    if (!Array.isArray(messages) ||
        messages.length === 0 ||
        messages.length > 20) {
      return res.status(400).json({
        error: "Invalid chat messages."
      });
    }

    const contents = messages.slice(-20).map(message => {
      if (message.role !== "user" &&
          message.role !== "model") {
        throw new Error("Invalid message role.");
      }

      const parts = [];

      if (typeof message.text === "string") {
        const text = message.text.trim();

        if (text.length > 10000) {
          throw new Error("Message is too long.");
        }

        if (text) parts.push({ text });
      }

      if (message.image) {
        if (typeof message.image !== "string" ||
            message.image.length > 4000000) {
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

    // Direct Gemini API request
    const aiStart = Date.now();

    const response = await fetchTimeout(AI_TIMEOUT)(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY
        },
        body: JSON.stringify({
          contents,
          systemInstruction: {
            parts: [{
              text: `
You are Abhi Doubt Solve.ai, a friendly AI study tutor.

1. Solve student doubts accurately.
2. Explain answers step by step.
3. Use simple Hindi or English based on the student's language.
4. Understand attached question images.
5. Explain mathematics with clear calculations.
6. Explain science with examples.
7. Ask follow-up questions if something is unclear.
8. Never invent facts.

Be friendly, educational and easy to understand.
`
            }]
          },
          generationConfig: {
            maxOutputTokens: 2048
          }
        })
      }
    );

    const raw = await response.text();
    let result;

    try {
      result = JSON.parse(raw);
    } catch {
      console.error("Gemini invalid JSON:", response.status, raw.slice(0, 500));

      return res.status(502).json({
        error: "AI service returned an invalid response."
      });
    }

    console.info("GEMINI STATUS:", response.status);
    console.info("GEMINI TIME:", Date.now() - aiStart);

    if (!response.ok) {
      console.error("GEMINI ERROR:", {
        status: response.status,
        message: result.error?.message,
        providerStatus: result.error?.status
      });

      if (response.status === 429) {
        return res.status(429).json({
          error: "AI usage limit reached. Please try again later."
        });
      }

      if (response.status === 401 ||
          response.status === 403) {
        return res.status(502).json({
          error: "Gemini API key is invalid or access is denied."
        });
      }

      return res.status(502).json({
        error: "Gemini could not complete your request."
      });
    }

    const reply = result.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!reply) {
      console.error("Empty Gemini response:", result.candidates?.[0]?.finishReason);

      return res.status(502).json({
        error: "AI returned an empty answer."
      });
    }

    console.info("TOTAL REQUEST TIME:", Date.now() - started);

    return res.status(200).json({ reply });

  } catch (error) {
    console.error("CHAT API ERROR:", {
      name: error.name,
      message: error.message,
      code: error.code
    });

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

    if (error.code === "ETIMEDOUT") {
      return res.status(504).json({
        error: "Request timed out. Please try again."
      });
    }

    return res.status(500).json({
      error: "Something went wrong. Please try again."
    });
  }
}
  

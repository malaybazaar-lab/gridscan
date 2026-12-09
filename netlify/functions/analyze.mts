import type { Config } from "@netlify/functions";

// Port of the Express POST /analyze route in server.js, as a Netlify Function.

// Primary and fallback models (free tier).
const MODELS = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const IMAGE_TYPE_RE = /^image\/(png|jpe?g|webp|gif)$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function buildPrompt(): string {
  return [
    "You are a crypto technical-analysis assistant. Look at this screenshot of a crypto price chart.",
    "Based on the visible trend, support and resistance levels, and recent price action, decide:",
    '1. direction: "long" if the setup favours upward/accumulation, "short" if it favours downward.',
    "2. lower_bound and upper_bound: a sensible price range to run a grid trading bot across. The range",
    "   must enclose the current price and reflect realistic nearby support (lower) and resistance (upper).",
    "3. current_price: the last / most recent price visible on the chart (a number).",
    "4. confidence: a number from 0 to 1 on how readable the chart is.",
    "5. notes: one short sentence explaining the read (max ~140 chars).",
    "6. timeframe: the candle timeframe of the chart (for example from a title like \"BTC/USDT 1H\" or the",
    "   time axis). Use a short string such as \"1m\", \"5m\", \"15m\", \"1h\", \"4h\", \"1d\", or \"unknown\" if you cannot tell.",
    "",
    "Reply with STRICT JSON only, no markdown, no backticks, exactly this shape:",
    '{"direction":"long","lower_bound":0,"upper_bound":0,"current_price":0,"confidence":0,"notes":"","timeframe":""}',
    "All price fields must be plain numbers (no currency symbols, no commas).",
    'If you cannot read a price chart from the image, reply exactly: {"error":"unreadable"}',
  ].join("\n");
}

async function callGemini(apiKey: string, model: string, base64: string, mimeType: string) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    contents: [
      {
        parts: [
          { text: buildPrompt() },
          { inline_data: { mime_type: mimeType, data: base64 } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
    },
  };
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  return { ok: resp.ok, status: resp.status, text };
}

// Map the detected chart timeframe to a canonical label and a validity-window guide.
// Done in code, not by the model.
const VALIDITY: Record<string, string> = {
  "1m": "re-check in ~15 to 30 minutes",
  "5m": "re-check in ~15 to 30 minutes",
  "15m": "treat this as a guide for the next 1 to 2 hours",
  "30m": "treat this as a guide for the next 1 to 2 hours",
  "1h": "treat this as a guide for the next 4 to 8 hours",
  "4h": "treat this as a guide for the next 1 to 2 days",
  "1d": "treat this as a guide for the next 1 to 3 days",
};
const UNKNOWN_VALIDITY = "treat this as a short-term guide and re-scan if price moves out of the range";

function normalizeTimeframe(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  let s = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!s) return "unknown";
  // Word variants.
  s = s
    .replace(/(minutes?|mins?)$/, "m")
    .replace(/(hours?|hrs?)$/, "h")
    .replace(/(days?)$/, "d");
  if (s === "d" || s === "daily") return "1d";
  if (s === "h" || s === "hourly") return "1h";
  // Minute counts that equal whole hours.
  if (s === "60m") return "1h";
  if (s === "240m") return "4h";
  if (s === "1440m" || s === "24h") return "1d";
  if (/^\d+[mhd]$/.test(s) && VALIDITY[s]) return s;
  return "unknown";
}

function extractJson(raw: string | null | undefined): any {
  if (!raw) return null;
  let s = raw.trim();
  // Strip code fences if present.
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  // Grab first {...} block.
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return null;
  const slice = s.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (e) {
    return null;
  }
}

export default async (req: Request): Promise<Response> => {
  const apiKey = Netlify.env.get("GEMINI_API_KEY");

  // Parse multipart/form-data (fields: chart = image file, capital = number).
  let form: FormData;
  try {
    form = await req.formData();
  } catch (e) {
    return json({ error: "Upload failed. Please send the chart as a form upload." }, 400);
  }

  try {
    const chartEntry = form.get("chart");
    const chart = chartEntry instanceof File ? chartEntry : null;

    // Same checks multer did: mimetype filter and 10MB size limit.
    if (chart) {
      if (!IMAGE_TYPE_RE.test(chart.type || "")) {
        return json({ error: "Please upload an image file (PNG, JPG, WEBP or GIF)." }, 400);
      }
      if (chart.size > MAX_IMAGE_BYTES) {
        return json({ error: "Image is too large. Max 10MB." }, 400);
      }
    }

    if (!apiKey) {
      return json({ error: "Server is not configured (missing API key)." }, 500);
    }
    if (!chart || chart.size === 0) {
      return json({ error: "Please choose a chart image to upload." }, 400);
    }

    const capitalEntry = form.get("capital");
    const capital = parseFloat(typeof capitalEntry === "string" ? capitalEntry : "");
    if (!isFinite(capital) || capital <= 0) {
      return json({ error: "Please enter your total capital as a positive number." }, 400);
    }

    const base64 = Buffer.from(await chart.arrayBuffer()).toString("base64");
    const mimeType = chart.type;

    // Try models in order.
    let parsed: any = null;
    let lastStatus = 0;
    for (const model of MODELS) {
      const r = await callGemini(apiKey, model, base64, mimeType);
      lastStatus = r.status;
      if (!r.ok) {
        // 404 => model not available, try next. 429 => rate limited, try next.
        if (r.status === 404 || r.status === 429) continue;
        break;
      }
      let payload: any;
      try { payload = JSON.parse(r.text); } catch (e) { payload = null; }
      const candidateText =
        payload?.candidates?.[0]?.content?.parts?.map((p: any) => p.text).join("") || "";
      parsed = extractJson(candidateText);
      if (parsed) break;
    }

    if (!parsed) {
      if (lastStatus === 429) {
        return json({ error: "Gemini free-tier rate limit hit. Wait a minute and try again." }, 429);
      }
      return json({ error: "Could not get a reading from the vision model. Try another screenshot." }, 502);
    }

    if (parsed.error) {
      return json(
        { error: "Could not read a price chart in that image. Upload a clearer candlestick/line chart screenshot." },
        422,
      );
    }

    const timeframe = normalizeTimeframe(parsed.timeframe);

    let direction = String(parsed.direction || "").toLowerCase();
    if (direction !== "long" && direction !== "short") direction = "long";

    let lower = Number(parsed.lower_bound);
    let upper = Number(parsed.upper_bound);
    const current = Number(parsed.current_price);

    if (!isFinite(lower) || !isFinite(upper) || lower <= 0 || upper <= 0) {
      return json(
        { error: "The model could not determine a valid price range from that chart. Try a clearer screenshot." },
        422,
      );
    }
    if (lower > upper) { const t = lower; lower = upper; upper = t; }

    // Grid math in code.
    const SPACING = 10;
    const span = upper - lower;
    const numGrids = Math.floor(span / SPACING);
    if (numGrids < 1) {
      return json(
        {
          error: `The detected price range (${lower} to ${upper}) is narrower than $10, so a $10 grid spacing does not fit. This tool is intended for higher-priced assets like BTC/ETH.`,
        },
        422,
      );
    }
    const midPrice = (lower + upper) / 2;
    const capitalPerGrid = capital / numGrids;
    const qtyPerGrid = capitalPerGrid / midPrice;

    const round = (n: number, d: number) => {
      const f = Math.pow(10, d);
      return Math.round(n * f) / f;
    };

    return json({
      direction,
      lower_bound: round(lower, 2),
      upper_bound: round(upper, 2),
      current_price: isFinite(current) && current > 0 ? round(current, 2) : null,
      mid_price: round(midPrice, 2),
      spacing: SPACING,
      num_grids: numGrids,
      capital: round(capital, 2),
      capital_per_grid: round(capitalPerGrid, 2),
      qty_per_grid: round(qtyPerGrid, 6),
      confidence: isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : null,
      notes: typeof parsed.notes === "string" ? parsed.notes.slice(0, 200) : "",
      timeframe,
      validity: VALIDITY[timeframe] || UNKNOWN_VALIDITY,
    });
  } catch (e) {
    return json({ error: "Something went wrong analysing the chart. Please try again." }, 500);
  }
};

export const config: Config = {
  path: "/analyze",
  method: ["POST"],
};

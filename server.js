'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
// Primary and fallback models (free tier).
const MODELS = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.5-flash'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Please upload an image file (PNG, JPG, WEBP or GIF).'));
    }
  },
});

app.use(express.static(path.join(__dirname, 'public')));

function buildPrompt() {
  return [
    'You are a crypto technical-analysis assistant. Look at this screenshot of a crypto price chart.',
    'Based on the visible trend, support and resistance levels, and recent price action, decide:',
    '1. direction: "long" if the setup favours upward/accumulation, "short" if it favours downward.',
    '2. lower_bound and upper_bound: a sensible price range to run a grid trading bot across. The range',
    '   must enclose the current price and reflect realistic nearby support (lower) and resistance (upper).',
    '3. current_price: the last / most recent price visible on the chart (a number).',
    '4. confidence: a number from 0 to 1 on how readable the chart is.',
    '5. notes: one short sentence explaining the read (max ~140 chars).',
    '',
    'Reply with STRICT JSON only, no markdown, no backticks, exactly this shape:',
    '{"direction":"long","lower_bound":0,"upper_bound":0,"current_price":0,"confidence":0,"notes":""}',
    'All price fields must be plain numbers (no currency symbols, no commas).',
    'If you cannot read a price chart from the image, reply exactly: {"error":"unreadable"}',
  ].join('\n');
}

async function callGemini(model, base64, mimeType) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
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
      responseMimeType: 'application/json',
    },
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  return { ok: resp.ok, status: resp.status, text };
}

function extractJson(raw) {
  if (!raw) return null;
  let s = raw.trim();
  // Strip code fences if present.
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/,'').trim();
  // Grab first {...} block.
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  const slice = s.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch (e) {
    return null;
  }
}

app.post('/analyze', (req, res) => {
  upload.single('chart')(req, res, async (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Image is too large. Max 10MB.'
        : (err.message || 'Upload failed.');
      return res.status(400).json({ error: msg });
    }
    try {
      if (!GEMINI_API_KEY) {
        return res.status(500).json({ error: 'Server is not configured (missing API key).' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Please choose a chart image to upload.' });
      }
      const capital = parseFloat(req.body.capital);
      if (!isFinite(capital) || capital <= 0) {
        return res.status(400).json({ error: 'Please enter your total capital as a positive number.' });
      }

      const base64 = req.file.buffer.toString('base64');
      const mimeType = req.file.mimetype;

      // Try models in order.
      let parsed = null;
      let lastStatus = 0;
      let lastText = '';
      for (const model of MODELS) {
        const r = await callGemini(model, base64, mimeType);
        lastStatus = r.status;
        lastText = r.text;
        if (!r.ok) {
          // 404 => model not available, try next. 429 => rate limited, try next.
          if (r.status === 404 || r.status === 429) continue;
          break;
        }
        let payload;
        try { payload = JSON.parse(r.text); } catch (e) { payload = null; }
        const candidateText = payload?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
        parsed = extractJson(candidateText);
        if (parsed) break;
      }

      if (!parsed) {
        if (lastStatus === 429) {
          return res.status(429).json({ error: 'Gemini free-tier rate limit hit. Wait a minute and try again.' });
        }
        return res.status(502).json({ error: 'Could not get a reading from the vision model. Try another screenshot.' });
      }

      if (parsed.error) {
        return res.status(422).json({ error: 'Could not read a price chart in that image. Upload a clearer candlestick/line chart screenshot.' });
      }

      let direction = String(parsed.direction || '').toLowerCase();
      if (direction !== 'long' && direction !== 'short') direction = 'long';

      let lower = Number(parsed.lower_bound);
      let upper = Number(parsed.upper_bound);
      const current = Number(parsed.current_price);

      if (!isFinite(lower) || !isFinite(upper) || lower <= 0 || upper <= 0) {
        return res.status(422).json({ error: 'The model could not determine a valid price range from that chart. Try a clearer screenshot.' });
      }
      if (lower > upper) { const t = lower; lower = upper; upper = t; }

      // Grid math in code.
      const SPACING = 10;
      const span = upper - lower;
      const numGrids = Math.floor(span / SPACING);
      if (numGrids < 1) {
        return res.status(422).json({
          error: `The detected price range (${lower} to ${upper}) is narrower than $10, so a $10 grid spacing does not fit. This tool is intended for higher-priced assets like BTC/ETH.`,
        });
      }
      const midPrice = (lower + upper) / 2;
      const capitalPerGrid = capital / numGrids;
      const qtyPerGrid = capitalPerGrid / midPrice;

      const round = (n, d) => {
        const f = Math.pow(10, d);
        return Math.round(n * f) / f;
      };

      return res.json({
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
        notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, 200) : '',
      });
    } catch (e) {
      return res.status(500).json({ error: 'Something went wrong analysing the chart. Please try again.' });
    }
  });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`GridScan listening on port ${PORT}`);
});

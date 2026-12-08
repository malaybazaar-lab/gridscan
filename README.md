# GridScan

Personal crypto grid-trading helper. Upload a screenshot of a crypto price chart;
Gemini vision reads the trend/support/resistance and returns a LONG/SHORT call plus
a price range. The server computes a grid plan at $10 spacing from your capital.

## Run locally
```
npm install
GEMINI_API_KEY=xxx npm start
```
Open http://localhost:3000

## Env
- `GEMINI_API_KEY` (required) - Google Gemini API key, server-side only.
- `PORT` - provided by host (Render sets this).

For your own analysis only. Not financial advice.

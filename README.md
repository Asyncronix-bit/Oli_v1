# Oli — Document → TL;DR + Visuals

Turns a PDF/DOCX/TXT upload into a TL;DR summary plus auto-generated charts,
diagrams (Mermaid flowcharts), and timelines — powered by **Groq's free tier**
(Llama models, no credit card required).

## What's in here

- `server.js` — Express backend: file upload → text extraction → Groq call → JSON
- `public/app.html` — the actual working tool (upload, options, results)
- `public/index.html`, `how.html`, `memory.html`, `about.html` — your original landing pages (unchanged design, now linking to the real app)

## Setup

1. Install dependencies:
   ```
   npm install
   ```

2. Get a **free** Groq API key (no credit card needed):
   https://console.groq.com/keys
   Sign in, click "Create API Key".

3. Copy the env template and add your key:
   - Mac/Linux: `cp .env.example .env`
   - Windows CMD: `copy .env.example .env`

   Then edit `.env` and paste your key after `GROQ_API_KEY=`

4. Run the server:
   ```
   npm start
   ```

5. Open http://localhost:3000/app.html

## How it works

1. User uploads a PDF/DOCX/TXT/MD file via `app.html`.
2. `server.js` extracts plain text (`pdf-parse` for PDFs, `mammoth` for DOCX).
3. The text gets sent to Groq with `response_format: { type: "json_object" }`,
   which forces a strict JSON response: TL;DR, key points, an optional Mermaid
   diagram (if there's a process/hierarchy in the doc), optional chart data
   (if there's numeric/comparative data), and an optional timeline (if there
   are dated/sequential events). If the model's first reply isn't valid JSON,
   the server automatically retries once, asking it to fix the JSON.
4. The frontend renders whichever of those fields came back non-null:
   - Chart.js for `chart`
   - Mermaid.js for `diagram_mermaid`
   - a simple timeline list for `timeline`
5. Chart.js and Mermaid are **self-hosted** (served from `/vendor/...` via
   Express, straight out of `node_modules`) instead of pulled from a CDN —
   this was the main fix for visuals silently failing to appear: if a
   browser/network blocks `cdnjs.cloudflare.com` or `cdn.jsdelivr.net`
   (common with ad-blockers or restrictive networks), the library never
   loads and the chart/diagram area just stays blank, with no error shown.
   Self-hosting removes that failure mode entirely.

If a chart or diagram still fails (e.g. the model produced malformed
Mermaid syntax), you'll now see an inline error message — plus the raw
Mermaid definition for diagrams — instead of silent blank space. Check the
browser console for more detail (`Chart render failed:` / `Diagram render
failed:`).

## Models (both free-tier eligible on Groq)

Wired up in `server.js` under `MODELS`:
- `fast` → `llama-3.1-8b-instant` — highest free daily request quota, fastest
- `quality` → `llama-3.3-70b-versatile` — better reasoning, lower daily quota

## Groq free tier — what to know

- No credit card required to get a key or to use the free tier.
- Free tier has per-minute and per-day request/token caps that vary by model
  (see https://console.groq.com/docs/rate-limits for current numbers). If you
  hit a 429, you've hit a rate limit — it resets on a rolling basis.
- Groq only serves open-weight models (Llama, etc.) — there's no GPT/Gemini/
  Claude option on this provider.
- If you outgrow the free tier, Groq has a paid Developer tier with higher
  limits — no surprise loss of free quota the way some providers work.

## About the previous API key

The Gemini key that was in this project's `.env` file got bundled into the
uploaded zip in plaintext. Treat it as compromised — revoke/delete it at
https://aistudio.google.com/apikey if you haven't already. A `.gitignore` has
been added so `.env` won't get committed/zipped by accident going forward.

## Where to deploy

This is a plain Node/Express app, so it runs as-is on:
- Render, Railway, Fly.io (just set `GROQ_API_KEY` as an env var)
- Vercel (would need the upload route converted to a serverless function — ask if you want this)

## Known limits of this prototype

- 25MB upload cap (`multer` limit in `server.js`) — raise if needed.
- Very long documents are truncated to ~100k characters before being sent to
  the model (see `buildPrompt` in `server.js`) — fine for most reports, not for
  huge multi-hundred-page PDFs without chunking.
- No auth, no persistence (nothing is saved to a database) — each analysis is
  one-shot. The original landing pages talk about "memory" (saving/searching
  past threads) — that would need a database (Postgres/SQLite) layered on top.
- No streaming yet — for snappier perceived speed, the next step would be
  to stream the response token-by-token to the frontend.

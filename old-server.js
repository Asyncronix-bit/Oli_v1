require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

const app = express();
const PORT = process.env.PORT || 3000;

// ---- AI providers ----
// Each provider needs its API key as an env var (see .env.example). Every
// model is "free-tier eligible" at the provider that hosts it, but the
// definition of "free" varies (request-per-day caps, request-per-minute
// caps, rotating availability) — see the comments by each entry.
//
//   GROQ_API_KEY       — https://console.groq.com/keys
//   GEMINI_API_KEY     — https://aistudio.google.com/apikey
//   OPENROUTER_API_KEY — https://openrouter.ai/keys
//
// "kind" controls which wire format is used to talk to the provider:
//   'openai' — OpenAI-compatible /chat/completions (Groq, OpenRouter, and
//              most other inference providers use this shape)
//   'gemini' — Google's own generateContent REST shape
// `tpm` = the provider's documented Tokens-Per-Minute cap for that model
// (combined input+output). Where present, callModel() uses it to size
// max_tokens dynamically per-request instead of always asking for a fixed
// amount — see resolveMaxTokens(). This is what was missing before: a
// flat max_tokens of 8192 was being requested on every single call, which
// alone exceeded llama-3.1-8b-instant's 6K TPM cap (8192 > 6000) before a
// single byte of the document was even counted — that model was failing
// on every request, including empty ones.
const DEFAULT_MAX_TOKENS = 4096; // plenty for this JSON schema; was 8192
const PROVIDERS = {
  groq: {
    label: 'Groq',
    kind: 'openai',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    apiKeyEnv: 'GROQ_API_KEY',
    keyHelpUrl: 'https://console.groq.com/keys',
    // TPM figures below are Groq's published free-tier numbers
    // (console.groq.com/docs/rate-limits). llama-3.1-8b-instant's 6K TPM
    // is genuinely that tight on the free tier — llama-4-scout gets 5x the
    // headroom for a similar speed, so it's now the default "fast" pick.
    models: [
      { id: 'meta-llama/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout — fastest, high headroom', tier: 'fast', tpm: 30000 },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B — fastest, low TPM cap (6K)', tier: 'fast', tpm: 6000 },
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B — smarter', tier: 'quality', tpm: 12000 }
    ]
  },
  gemini: {
    label: 'Gemini',
    kind: 'gemini',
    apiKeyEnv: 'GEMINI_API_KEY',
    keyHelpUrl: 'https://aistudio.google.com/apikey',
    // Free tier (Google AI Studio key, no billing attached): Flash-Lite has
    // by far the highest daily request cap, Flash is the balanced default,
    // Pro is the smartest but has the tightest free quota. No documented
    // hard TPM cap like Groq's, so these don't need a `tpm` budget — their
    // occasional 503s are transient overload, handled by retry instead.
    models: [
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite — highest free quota', tier: 'fast' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash — balanced', tier: 'quality' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro — smartest, low quota', tier: 'quality' }
    ]
  },
  openrouter: {
    label: 'OpenRouter (free models)',
    kind: 'openai',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    keyHelpUrl: 'https://openrouter.ai/keys',
    // OpenRouter proxies many providers' models through one key. Models
    // ending in ":free" cost nothing but the exact roster rotates as
    // providers add/remove free access, so this is a curated starting
    // list, not exhaustive — allowCustomModel lets a person paste any
    // model ID straight from https://openrouter.ai/models. No per-model
    // TPM cap on OpenRouter's free tier — the limit there is request
    // frequency (RPM/RPD), not tokens, so no `tpm` budget needed.
    extraHeaders: { 'HTTP-Referer': 'https://oli.app', 'X-Title': 'Oli' },
    models: [
      { id: 'meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (free)', tier: 'quality' },
      { id: 'deepseek/deepseek-r1:free', label: 'DeepSeek R1 (free) — strong reasoning', tier: 'quality' },
      { id: 'qwen/qwen3-coder:free', label: 'Qwen3 Coder (free)', tier: 'quality' },
      { id: 'openai/gpt-oss-20b:free', label: 'GPT-OSS 20B (free) — fast', tier: 'fast' }
    ],
    allowCustomModel: true
  }
};

function findModelDef(provider, modelId) {
  return (provider.models || []).find(m => m.id === modelId);
}

// Rough chars-per-token estimate (~4 for English). Doesn't need to be
// exact — it only needs to keep us safely under a model's TPM cap with
// margin, not match the provider's real tokenizer token-for-token.
function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

const TPM_SAFETY_MARGIN = 300; // headroom for estimation error
const MIN_USEFUL_OUTPUT_TOKENS = 700; // below this, JSON responses tend to get cut off mid-structure

// Sizes max_tokens for this specific request. If the model has a known
// TPM cap (Groq's free tier does), this checks the estimated input size
// against it and shrinks (or rejects) the requested output budget so the
// combined input+output total actually fits — instead of always asking
// for a flat 8192 and letting the provider 413 the request.
function resolveMaxTokens(modelDef, systemText, userText) {
  const wanted = modelDef?.maxTokens || DEFAULT_MAX_TOKENS;
  if (!modelDef?.tpm) return wanted;

  const inputEstimate = estimateTokens(systemText) + estimateTokens(userText);
  const available = modelDef.tpm - inputEstimate - TPM_SAFETY_MARGIN;

  if (available < MIN_USEFUL_OUTPUT_TOKENS) {
    throw new Error(
      `This document needs roughly ${inputEstimate} input tokens, which doesn't leave enough of ` +
      `${modelDef.id}'s ${modelDef.tpm} TPM (tokens-per-minute) budget for a useful response. ` +
      `Try a smaller document, or pick a model with a higher TPM cap.`
    );
  }
  return Math.min(wanted, available);
}

// ---- Fallback chain ----
// Order other providers are tried in once the user's pick fails or is
// unconfigured. Groq first (fastest), then Gemini, then OpenRouter.
const PROVIDER_ORDER = ['groq', 'gemini', 'openrouter'];

function hasKey(providerId) {
  const p = PROVIDERS[providerId];
  return !!(p && process.env[p.apiKeyEnv]);
}

// Builds an ordered list of {providerId, modelId} candidates to try.
// The user's own pick goes first (if it's actually usable), then one
// model from every *other* configured provider, so the request only
// fails if every single configured provider fails too.
function buildFallbackChain(selectedProviderId, selectedModelId) {
  const chain = [];
  const seen = new Set();

  if (hasKey(selectedProviderId)) {
    chain.push({ providerId: selectedProviderId, modelId: selectedModelId });
    seen.add(selectedProviderId);
  }

  for (const providerId of PROVIDER_ORDER) {
    if (seen.has(providerId) || !hasKey(providerId)) continue;
    const provider = PROVIDERS[providerId];
    // Prefer the "fast" tier for fallback hops — we're already in a
    // recovery path, speed matters more than the extra reasoning quality.
    const fallbackModel = provider.models.find(m => m.tier === 'fast') || provider.models[0];
    chain.push({ providerId, modelId: fallbackModel.id });
    seen.add(providerId);
  }

  return chain;
}

// Races a promise against a timeout so one slow/hung provider can never
// block the whole request — this is the "server gets busy" fix. The
// underlying fetch keeps running in the background, but we stop waiting
// on it and move to the next candidate in the chain.
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} took too long (>${Math.round(ms / 1000)}s)`)), ms);
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); }
    );
  });
}

// ---- Uploads ----
const upload = multer({
  dest: path.join(__dirname, 'uploads'),
  limits: { fileSize: 25 * 1024 * 1024 } // 25MB cap
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Self-host the visualization libraries instead of pulling them from a CDN.
// This is the single biggest fix for "the charts/diagrams never show up" —
// if a browser/network blocks cdnjs.cloudflare.com or jsdelivr.net (common
// with ad-blockers, school/office networks, some regions), Chart.js or
// Mermaid silently never loads and the canvas/diagram area just stays blank
// with no error at all. Serving them from our own server removes that
// failure mode completely.
app.use('/vendor/chart.js', express.static(path.join(__dirname, 'node_modules/chart.js/dist')));
app.use('/vendor/mermaid', express.static(path.join(__dirname, 'node_modules/mermaid/dist')));

// ---- Text extraction ----
async function extractText(filePath, originalName) {
  const ext = path.extname(originalName).toLowerCase();

  if (ext === '.pdf') {
    const buffer = fs.readFileSync(filePath);
    const data = await pdfParse(buffer);
    return data.text;
  }

  if (ext === '.docx') {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value;
  }

  if (ext === '.txt' || ext === '.md') {
    return fs.readFileSync(filePath, 'utf-8');
  }

  throw new Error(`Unsupported file type: ${ext}. Supported: .pdf, .docx, .txt, .md`);
}

// ---- The system prompt ----
const SYSTEM_PROMPT = `
You are Oli, an expert document intelligence engine.

Rules:
- Return valid JSON only.
- No markdown.
- No explanations outside JSON.
- Prefer deep analysis over short summaries.
- Extract maximum useful information.
- Generate diagrams whenever possible.
- Generate charts whenever useful.
- Explain technical concepts clearly.
`;

// ---- The core prompt ----
// We ask the model to return ONLY JSON so the frontend can render
// charts/diagrams programmatically instead of having to parse free text.
function buildPrompt(documentText, options) {
  const { tldrLength = 'medium', focus = 'general' } = options;

  return `
You are Oli, an advanced document intelligence engine.

Analyze the document like:
- A senior consultant
- A researcher
- A professor
- A domain expert

Extract information that a normal reader would miss.

DOCUMENT TEXT:
"""
${documentText.slice(0, 60000)}
"""

FIRST:
Determine document type:
- Research Paper
- Business Plan
- Proposal
- Technical Report
- Academic Notes
- Legal Document
- Financial Report
- Resume
- Meeting Notes
- Other

TASK:

1. Generate an executive summary.
2. Extract 10-20 key insights ranked by importance.
3. Identify technical concepts and explain them simply.
4. Extract important statistics, percentages, dates, costs, measurements and explain why they matter.
5. Create Mermaid diagrams whenever a process, workflow, hierarchy, architecture, dependency, or relationship exists.
   - Put each statement on its own line, separated by newlines — NEVER chain statements with semicolons on a single line.
   - Use simple alphanumeric node IDs (A, B, C, Step1...) and short plain-word labels with no colons, semicolons, or quotes inside them.
   - diagram_type must be exactly one of: flowchart, sequence, class, state, gantt, pie, mindmap.
6. Create chart-ready data whenever trends, comparisons, rankings, distributions, or numeric patterns exist.
   - chart.type must be exactly one of: bar, line, pie, doughnut, radar, scatter (lowercase, no other words like "Bar Chart").
7. Extract timelines when chronological events exist.
8. Identify risks, assumptions, bottlenecks, and limitations.
9. Identify opportunities, improvements, innovations, and business potential.
10. Generate actionable recommendations.
11. Create study notes for quick revision.
12. Identify missing or incomplete information.
13. Extract important entities.

Give additional weight to:
"${focus}"

Return ONLY valid JSON.

{
  "document_type": "",
  "confidence": 0,
  "title": "",
  "tldr": "",
  "executive_summary": "",

  "key_points": [],

  "technical_terms": [
    {
      "term": "",
      "explanation": ""
    }
  ],

  "important_numbers": [
    {
      "value": "",
      "meaning": ""
    }
  ],

  "entities": {
    "people": [],
    "organizations": [],
    "technologies": [],
    "locations": []
  },

  "risks": [],
  "opportunities": [],
  "action_items": [],
  "study_notes": [],
  "missing_information": [],

  "quiz": [
    {
      "question": "",
      "answer": ""
    }
  ],

  "diagram_mermaid": null,
  "diagram_type": null,

  "chart": {
    "type": "",
    "title": "",
    "labels": [],
    "datasets": []
  },

  "timeline": []
}
`;
}

// ---- Wire-format adapters ----
// Both take the same generic `messages` array (role: system/user/assistant)
// and return the raw text the model produced, so the retry loop in
// callModel() can stay provider-agnostic.

// Transient HTTP statuses worth one quick retry before giving up on this
// provider attempt — covers brief "high demand"/overload blips (e.g. the
// 503 UNAVAILABLE Gemini returns under load) and short-lived rate limits.
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function callOpenAICompatible(provider, apiKey, model, messages, temperature, maxTokens) {
  const body = {
    model,
    messages,
    response_format: { type: 'json_object' },
    temperature,
    max_tokens: maxTokens || DEFAULT_MAX_TOKENS
  };

  let res, errText;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(provider.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(provider.extraHeaders || {})
      },
      body: JSON.stringify(body)
    });
    if (res.ok) break;
    errText = await res.text();
    if (attempt === 0 && RETRYABLE_STATUSES.has(res.status)) {
      await sleep(700);
      continue;
    }
    throw new Error(`${provider.label} API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

async function callGemini(provider, apiKey, model, messages, temperature, maxTokens) {
  // Gemini wants a separate system_instruction plus a contents[] array of
  // {role: 'user'|'model', parts: [{text}]} — map our generic chat
  // messages (system/user/assistant) into that shape.
  const systemText = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const contents = messages
    .filter(m => m.role !== 'system')
    .map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

  const body = {
    contents,
    generationConfig: {
      temperature,
      responseMimeType: 'application/json',
      maxOutputTokens: maxTokens || DEFAULT_MAX_TOKENS
    }
  };
  if (systemText) body.system_instruction = { parts: [{ text: systemText }] };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  let res, errText;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body)
    });
    if (res.ok) break;
    errText = await res.text();
    if (attempt === 0 && RETRYABLE_STATUSES.has(res.status)) {
      await sleep(700);
      continue;
    }
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const candidate = data.candidates?.[0];
  if (!candidate) {
    const reason = data.promptFeedback?.blockReason || 'no candidates returned';
    throw new Error(`Gemini returned nothing (${reason}).`);
  }
  return (candidate.content?.parts || []).map(p => p.text || '').join('');
}

// ---- Provider-agnostic call with one automatic retry on bad JSON ----
async function callModel(providerId, modelId, prompt) {
  const provider = PROVIDERS[providerId];
  if (!provider) {
    throw new Error(`Unknown provider: ${providerId}`);
  }

  const apiKey = process.env[provider.apiKeyEnv];
  if (!apiKey) {
    throw new Error(`${provider.apiKeyEnv} is not set on the server. Add it to your .env file and restart (npm start).${provider.keyHelpUrl ? ' Get a free key at ' + provider.keyHelpUrl : ''}`);
  }

  const modelDef = findModelDef(provider, modelId);
  if (!modelDef && !provider.allowCustomModel) {
    throw new Error(`"${modelId}" is not a known model for ${provider.label}.`);
  }
  const temperature = (modelDef?.tier || 'quality') === 'fast' ? 0.3 : 0.6;
  const sendFn = provider.kind === 'gemini' ? callGemini : callOpenAICompatible;
  const maxTokens = resolveMaxTokens(modelDef, SYSTEM_PROMPT, prompt);

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: prompt }
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    const rawText = await sendFn(provider, apiKey, modelId, messages, temperature, maxTokens);
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();

    try {
      return { parsed: JSON.parse(cleaned), rawText };
    } catch (e) {
      if (attempt === 0) {
        // One retry: ask it to fix the JSON instead of failing outright.
        messages.push({ role: 'assistant', content: rawText });
        messages.push({ role: 'user', content: 'That was not valid JSON. Return ONLY the corrected, valid JSON object — no commentary, no markdown fences.' });
        continue;
      }
      return { parsed: null, rawText };
    }
  }
}

// ---- Provider/model registry for the frontend dropdowns ----
app.get('/api/providers', (req, res) => {
  const out = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    out[id] = {
      label: p.label,
      models: p.models,
      allowCustomModel: !!p.allowCustomModel,
      hasApiKey: !!process.env[p.apiKeyEnv],
      apiKeyEnv: p.apiKeyEnv,
      keyHelpUrl: p.keyHelpUrl
    };
  }
  res.json(out);
});

// Per-attempt timeout. Generous enough for a slow free-tier model on a
// long document, short enough that a hung/overloaded provider doesn't
// stall the whole chain for minutes.
const ATTEMPT_TIMEOUT_MS = 30000;

app.post('/api/analyze', upload.single('document'), async (req, res) => {
  let tempPath = null;
  try {
    const providerId = PROVIDERS[req.body.provider] ? req.body.provider : 'groq';
    const provider = PROVIDERS[providerId];

    // Back-compat: the old UI sent speed=fast/quality instead of an
    // explicit model. If no model is given, fall back to that behavior.
    let modelId = req.body.model;
    if (!modelId) {
      const wantFast = req.body.speed === 'fast';
      const byTier = provider.models.find(m => m.tier === (wantFast ? 'fast' : 'quality'));
      modelId = (byTier || provider.models[0]).id;
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded.' });
    }
    tempPath = req.file.path;

    const chain = buildFallbackChain(providerId, modelId);
    if (chain.length === 0) {
      return res.status(500).json({
        error: 'No AI provider has an API key configured on the server. Add at least one of GROQ_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY to .env and restart (npm start).'
      });
    }

    const tldrLength = req.body.tldrLength || 'medium';
    const focus = req.body.focus || 'general';

    const text = await extractText(tempPath, req.file.originalname);

    if (!text || text.trim().length < 20) {
      return res.status(400).json({ error: 'Could not extract readable text from this file.' });
    }

    const prompt = buildPrompt(text, { tldrLength, focus });

    // ---- Try every candidate in the chain until one actually works ----
    // This is the "always give an output" guarantee: a busy/rate-limited/
    // down provider just gets skipped, not surfaced as a failure, as long
    // as at least one other configured provider can answer.
    let parsed = null, rawText = '', used = null;
    const attempts = [];

    for (const candidate of chain) {
      const label = `${candidate.providerId}/${candidate.modelId}`;
      try {
        const result = await withTimeout(
          callModel(candidate.providerId, candidate.modelId, prompt),
          ATTEMPT_TIMEOUT_MS,
          label
        );
        if (result && result.parsed) {
          parsed = result.parsed;
          rawText = result.rawText;
          used = candidate;
          attempts.push({ ...candidate, ok: true });
          break;
        }
        attempts.push({ ...candidate, ok: false, error: 'invalid JSON returned' });
      } catch (e) {
        console.warn(`Provider attempt failed (${label}): ${e.message}`);
        attempts.push({ ...candidate, ok: false, error: e.message });
      }
    }

    if (!parsed) {
      const lastError = attempts.length ? attempts[attempts.length - 1].error : 'unknown error';
      return res.status(502).json({
        error: `Every configured provider failed to produce a usable result. Last error (${attempts.length} tried): ${lastError}`,
        attempts,
        raw: rawText
      });
    }

    res.json({
      success: true,
      result: parsed,
      meta: {
        provider: used.providerId,
        model: used.modelId,
        requestedProvider: providerId,
        requestedModel: modelId,
        fallbackUsed: used.providerId !== providerId || used.modelId !== modelId,
        attempts: attempts.length,
        charCount: text.length
      }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Something went wrong.' });
  } finally {
    if (tempPath && fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
});

app.get('/api/health', (req, res) => {
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = !!process.env[p.apiKeyEnv];
  }
  res.json({ ok: true, providers });
});

app.listen(PORT, () => {
  console.log(`Oli server running at http://localhost:${PORT}`);
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (!process.env[p.apiKeyEnv]) {
      console.warn(`⚠️  ${p.apiKeyEnv} is not set — the "${p.label}" provider will be unavailable.`);
      if (p.keyHelpUrl) console.warn(`    Get a free key at ${p.keyHelpUrl}`);
    }
  }
});
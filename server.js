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
const DEFAULT_MAX_TOKENS = 4096;
const PROVIDERS = {
  groq: {
    label: 'Groq',
    kind: 'openai',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    apiKeyEnv: 'GROQ_API_KEY',
    keyHelpUrl: 'https://console.groq.com/keys',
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

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

const TPM_SAFETY_MARGIN = 300;
const MIN_USEFUL_OUTPUT_TOKENS = 700;

function resolveMaxTokens(modelDef, systemText, userText) {
  const wanted = modelDef?.maxTokens || DEFAULT_MAX_TOKENS;
  if (!modelDef?.tpm) return wanted;
  const inputEstimate = estimateTokens(systemText) + estimateTokens(userText);
  const available = modelDef.tpm - inputEstimate - TPM_SAFETY_MARGIN;
  if (available < MIN_USEFUL_OUTPUT_TOKENS) {
    throw new Error(
      `This document needs roughly ${inputEstimate} input tokens, which doesn't leave enough of ` +
      `${modelDef.id}'s ${modelDef.tpm} TPM budget for a useful response. ` +
      `Try a smaller document, or pick a model with a higher TPM cap.`
    );
  }
  return Math.min(wanted, available);
}

// ---- Fallback chain ----
const PROVIDER_ORDER = ['groq', 'gemini', 'openrouter'];

function hasKey(providerId) {
  const p = PROVIDERS[providerId];
  return !!(p && process.env[p.apiKeyEnv]);
}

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
    const fallbackModel = provider.models.find(m => m.tier === 'fast') || provider.models[0];
    chain.push({ providerId, modelId: fallbackModel.id });
    seen.add(providerId);
  }

  return chain;
}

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
  limits: { fileSize: 25 * 1024 * 1024 }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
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

// ---- System prompt ----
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

// ---- Core prompt builder ----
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
- Research Paper / Business Plan / Proposal / Technical Report / Academic Notes / Legal Document / Financial Report / Resume / Meeting Notes / Other

TASK:
1. Generate an executive summary.
2. Extract 10-20 key insights ranked by importance.
3. Identify technical concepts and explain them simply.
4. Extract important statistics, percentages, dates, costs, measurements and explain why they matter.
5. Create Mermaid diagrams whenever a process, workflow, hierarchy, architecture, dependency, or relationship exists.
   - Put each statement on its own line, separated by newlines — NEVER chain statements with semicolons on a single line.
   - Use simple alphanumeric node IDs (A, B, C, Step1...) and short plain-word labels.
   - diagram_type must be exactly one of: flowchart, sequence, class, state, gantt, pie, mindmap.
6. Create chart-ready data whenever trends, comparisons, rankings, distributions, or numeric patterns exist.
   - chart.type must be exactly one of: bar, line, pie, doughnut, radar, scatter.
7. Extract timelines when chronological events exist.
8. Identify risks, assumptions, bottlenecks, and limitations.
9. Identify opportunities, improvements, innovations, and business potential.
10. Generate actionable recommendations.
11. Create study notes for quick revision.
12. Identify missing or incomplete information.
13. Extract important entities.

Give additional weight to: "${focus}"

Return ONLY valid JSON:

{
  "document_type": "",
  "confidence": 0,
  "title": "",
  "tldr": "",
  "executive_summary": "",
  "key_points": [],
  "technical_terms": [{ "term": "", "explanation": "" }],
  "important_numbers": [{ "value": "", "meaning": "" }],
  "entities": { "people": [], "organizations": [], "technologies": [], "locations": [] },
  "risks": [],
  "opportunities": [],
  "action_items": [],
  "study_notes": [],
  "missing_information": [],
  "quiz": [{ "question": "", "answer": "" }],
  "diagram_mermaid": null,
  "diagram_type": null,
  "chart": { "type": "", "title": "", "labels": [], "datasets": [] },
  "timeline": []
}
`;
}

// ---- Wire-format adapters ----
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
    if (attempt === 0 && RETRYABLE_STATUSES.has(res.status)) { await sleep(700); continue; }
    throw new Error(`${provider.label} API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

async function callGemini(provider, apiKey, model, messages, temperature, maxTokens) {
  const systemText = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const contents = messages
    .filter(m => m.role !== 'system')
    .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const body = {
    contents,
    generationConfig: { temperature, responseMimeType: 'application/json', maxOutputTokens: maxTokens || DEFAULT_MAX_TOKENS }
  };
  if (systemText) body.system_instruction = { parts: [{ text: systemText }] };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  let res, errText;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body)
    });
    if (res.ok) break;
    errText = await res.text();
    if (attempt === 0 && RETRYABLE_STATUSES.has(res.status)) { await sleep(700); continue; }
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
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  const apiKey = process.env[provider.apiKeyEnv];
  if (!apiKey) throw new Error(`${provider.apiKeyEnv} is not set.${provider.keyHelpUrl ? ' Get a free key at ' + provider.keyHelpUrl : ''}`);
  const modelDef = findModelDef(provider, modelId);
  if (!modelDef && !provider.allowCustomModel) throw new Error(`"${modelId}" is not a known model for ${provider.label}.`);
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
        messages.push({ role: 'assistant', content: rawText });
        messages.push({ role: 'user', content: 'That was not valid JSON. Return ONLY the corrected, valid JSON object — no commentary, no markdown fences.' });
        continue;
      }
      return { parsed: null, rawText };
    }
  }
}

// ---- Provider/model registry for frontend dropdowns ----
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

const ATTEMPT_TIMEOUT_MS = 30000;

// ---- Analyze endpoint ----
app.post('/api/analyze', upload.single('document'), async (req, res) => {
  let tempPath = null;
  try {
    const providerId = PROVIDERS[req.body.provider] ? req.body.provider : 'groq';
    const provider = PROVIDERS[providerId];
    let modelId = req.body.model;
    if (!modelId) {
      const wantFast = req.body.speed === 'fast';
      const byTier = provider.models.find(m => m.tier === (wantFast ? 'fast' : 'quality'));
      modelId = (byTier || provider.models[0]).id;
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
    tempPath = req.file.path;

    const chain = buildFallbackChain(providerId, modelId);
    if (chain.length === 0) {
      return res.status(500).json({ error: 'No AI provider has an API key configured. Add GROQ_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY to .env and restart.' });
    }

    const tldrLength = req.body.tldrLength || 'medium';
    const focus = req.body.focus || 'general';
    const text = await extractText(tempPath, req.file.originalname);
    if (!text || text.trim().length < 20) return res.status(400).json({ error: 'Could not extract readable text from this file.' });

    const prompt = buildPrompt(text, { tldrLength, focus });
    let parsed = null, rawText = '', used = null;
    const attempts = [];

    for (const candidate of chain) {
      const label = `${candidate.providerId}/${candidate.modelId}`;
      try {
        const result = await withTimeout(callModel(candidate.providerId, candidate.modelId, prompt), ATTEMPT_TIMEOUT_MS, label);
        if (result && result.parsed) {
          parsed = result.parsed; rawText = result.rawText; used = candidate;
          attempts.push({ ...candidate, ok: true }); break;
        }
        attempts.push({ ...candidate, ok: false, error: 'invalid JSON returned' });
      } catch (e) {
        console.warn(`Provider attempt failed (${label}): ${e.message}`);
        attempts.push({ ...candidate, ok: false, error: e.message });
      }
    }

    if (!parsed) {
      const lastError = attempts.length ? attempts[attempts.length - 1].error : 'unknown error';
      return res.status(502).json({ error: `Every configured provider failed. Last error: ${lastError}`, attempts, raw: rawText });
    }

    res.json({
      success: true,
      result: parsed,
      meta: {
        provider: used.providerId, model: used.modelId,
        requestedProvider: providerId, requestedModel: modelId,
        fallbackUsed: used.providerId !== providerId || used.modelId !== modelId,
        attempts: attempts.length, charCount: text.length
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Something went wrong.' });
  } finally {
    if (tempPath && fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
});

// ---- Chat endpoint ----
// Accepts: { messages, documentText, analysisJson, provider, model }
app.post('/api/chat', async (req, res) => {
  try {
    const { messages = [], documentText = '', analysisJson = {}, provider: reqProvider, model: reqModel } = req.body;
    if (!messages.length) return res.status(400).json({ error: 'No messages provided.' });

    const providerId = PROVIDERS[reqProvider] ? reqProvider : 'groq';
    const provider = PROVIDERS[providerId];
    let modelId = reqModel;
    if (!modelId) {
      const byTier = provider.models.find(m => m.tier === 'fast') || provider.models[0];
      modelId = byTier.id;
    }

    const chain = buildFallbackChain(providerId, modelId);
    if (!chain.length) return res.status(500).json({ error: 'No AI provider configured.' });

    const docSnippet = String(documentText || '').slice(0, 55000);
    const analysisStr = JSON.stringify(analysisJson || {}).slice(0, 8000);

    const CHAT_SYSTEM = `You are Oli, an expert document intelligence assistant.

The user has uploaded a document. You have full context:

=== DOCUMENT TEXT ===
${docSnippet}

=== PRIOR ANALYSIS ===
${analysisStr}

Your job:
- Answer any question about the document deeply and accurately.
- When the user asks to create a diagram, chart, or re-analysis, return a JSON action block.
- For normal Q&A, return plain readable text (markdown ok, use **bold** and bullet points).

ACTION BLOCKS — return ONLY this JSON (no other text) when an action is needed:
{
  "action": "diagram" | "chart" | "reanalyze" | "export",
  "diagram_mermaid": "...",
  "diagram_type": "flowchart",
  "chart": { "type":"bar","title":"","labels":[],"datasets":[] },
  "result": { ...full reanalysis JSON... },
  "export": { "format":"markdown", "content":"..." }
}

Slash commands:
  /diagram [what]   -> action=diagram
  /chart [what]     -> action=chart
  /refocus [focus]  -> action=reanalyze
  /export [format]  -> action=export

Mermaid rules: one statement per line, no semicolons, simple node IDs.
chart.type must be: bar, line, pie, doughnut, radar, scatter
diagram_type must be: flowchart, sequence, class, state, gantt, pie, mindmap

If no action needed, reply in plain text/markdown only.`;

    const apiMessages = [{ role: 'system', content: CHAT_SYSTEM }, ...messages];

    let reply = null, usedProvider = null;
    for (const candidate of chain) {
      const p = PROVIDERS[candidate.providerId];
      const apiKey = process.env[p.apiKeyEnv];
      if (!apiKey) continue;
      const sendFn = p.kind === 'gemini' ? callGemini : callOpenAICompatible;
      try {
        const raw = await withTimeout(
          sendFn(p, apiKey, candidate.modelId, apiMessages, 0.5, 3000),
          30000,
          `${candidate.providerId}/${candidate.modelId}`
        );
        reply = raw;
        usedProvider = candidate;
        break;
      } catch (e) {
        console.warn(`Chat provider failed (${candidate.providerId}/${candidate.modelId}): ${e.message}`);
      }
    }

    if (!reply) return res.status(502).json({ error: 'All providers failed for chat.' });

    const cleaned = reply.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    let action = null;
    if (cleaned.startsWith('{')) {
      try { const p = JSON.parse(cleaned); if (p.action) action = p; } catch (_) {}
    }

    res.json({ ok: true, reply: action ? null : reply, action, provider: usedProvider });
  } catch (err) {
    console.error('Chat error:', err);
    res.status(500).json({ error: err.message || 'Chat failed.' });
  }
});

// ---- Health check ----
app.get('/api/health', (req, res) => {
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = !!process.env[p.apiKeyEnv];
  }
  res.json({ ok: true, providers });
});

// ---- Start ----
app.listen(PORT, () => {
  console.log(`Oli server running at http://localhost:${PORT}`);
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (!process.env[p.apiKeyEnv]) {
      console.warn(`⚠️  ${p.apiKeyEnv} is not set — the "${p.label}" provider will be unavailable.`);
      if (p.keyHelpUrl) console.warn(`    Get a free key at ${p.keyHelpUrl}`);
    }
  }
});
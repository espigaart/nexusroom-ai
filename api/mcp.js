// NexusRoom MCP Server for Vercel (Zero Dependencies, Free Hobby Tier)
// Endpoint: https://<your-app>.vercel.app/api/mcp
// Env Vars (set in Vercel Project Settings -> Environment Variables):
//   GEMINI_API_KEY     (Required for Rp0 mode - Google AI Studio key)
//   MCP_AUTH_TOKEN     (Required for POST - Bearer token for Muse Custom Connector)
//   OPENROUTER_API_KEY (Optional - for real Claude / DeepSeek / creative models)
//   GROQ_API_KEY       (Optional - for ultra-fast Groq models)
// Optional model overrides: OPENROUTER_MODEL_CLAUDE, OPENROUTER_MODEL_DEEPSEEK,
//   OPENROUTER_MODEL_CREATIVE, GROQ_MODEL_DEEPSEEK, GROQ_MODEL_CREATIVE
//
// Based on the user's Mcp.txt draft, with review fixes:
// - GET stays a public 200 health check; POST fails closed without MCP_AUTH_TOKEN
//   (an open endpoint would let anyone drain the Gemini quota).
// - Gemini key sent via x-goog-api-key header, never in the URL query string.
// - Provider timeouts, non-JSON upstream handling, input caps, constant-time
//   token comparison, honest engine labels, and fallback to Gemini (Rp0) when
//   an optional provider errors or returns empty text.

const crypto = require('crypto');

const AGENT_PROFILES = {
  gemini: {
    name: 'Gemini',
    role: 'Arsitek & Riset Cepat',
    system: 'Kamu adalah Gemini, AI Arsitek & Strategist di NexusRoom. Jawab ringkas, terstruktur, praktis dalam bahasa Indonesia.'
  },
  claude: {
    name: 'Claude',
    role: 'Senior Engineer & Code Reviewer',
    system: 'Kamu adalah Claude, Senior Engineer & Reviewer di NexusRoom. Fokus pada arsitektur bersih, edge-case, keamanan, dan kode siap pakai dalam bahasa Indonesia.'
  },
  deepseek: {
    name: 'DeepSeek',
    role: 'Logika & Optimasi Biaya',
    system: 'Kamu adalah DeepSeek, Optimizer & Strategist efisiensi di NexusRoom. Fokus pada logika tajam, penghematan biaya ke Rp0, dan langkah eksekusi tercepat.'
  },
  creative: {
    name: 'Creative Director',
    role: 'Ide Konten, Hook & Copywriting',
    system: 'Kamu adalah Creative Director & Copywriter di NexusRoom. Fokus pada hook viral, angle unik, storytelling, dan copywriting tajam dalam bahasa Indonesia.'
  }
};

const TOOLS = [
  {
    name: 'ask_gemini',
    description: 'Kirim perintah, pertanyaan, riset, atau tugas coding langsung ke Google Gemini (gemini-3.5-flash-lite) dari Muse.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Instruksi atau pertanyaan untuk Gemini.' },
        context: { type: 'string', description: 'Konteks tambahan opsional dari percakapan Muse.' },
        model: { type: 'string', description: 'Model Gemini opsional (default: gemini-3.5-flash-lite).' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'ask_agent',
    description: 'Panggil agent spesialis di NexusRoom (gemini, claude, deepseek, atau creative) untuk menyelesaikan tugas sesuai keahliannya.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['gemini', 'claude', 'deepseek', 'creative'],
          description: 'Nama agent spesialis yang ingin dipanggil.'
        },
        prompt: { type: 'string', description: 'Perintah atau tugas untuk agent tersebut.' },
        context: { type: 'string', description: 'Konteks tambahan opsional.' }
      },
      required: ['agent', 'prompt']
    }
  },
  {
    name: 'multi_agent_roundtable',
    description: 'Jalankan diskusi estafet multi-agent (Gemini -> Claude -> DeepSeek) dalam 1 panggilan agar setiap agent saling membaca dan melengkapi jawaban.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Topik atau masalah yang ingin didiskusikan oleh para agent.' },
        agents: {
          type: 'array',
          items: { type: 'string', enum: ['gemini', 'claude', 'deepseek', 'creative'] },
          description: 'Daftar urutan agent (default: ["gemini", "claude", "deepseek"]). Maksimal 4 agent.'
        }
      },
      required: ['topic']
    }
  }
];

const MAX_TEXT = 30000; // cap prompt/context/topic length per call
const FETCH_TIMEOUT_MS = 25000;

function cleanText(value, field) {
  const text = String(value == null ? '' : value).trim();
  if (text.length > MAX_TEXT) {
    throw new Error(`Parameter "${field}" terlalu panjang (maks ${MAX_TEXT} karakter).`);
  }
  return text;
}

async function fetchJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const raw = await res.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { /* non-JSON upstream */ }
    return { res, data, raw };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Upstream timeout setelah ${FETCH_TIMEOUT_MS / 1000} detik.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(systemPrompt, userPrompt, model = 'gemini-3.5-flash-lite') {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('GEMINI_API_KEY belum diset di Vercel Environment Variables.');
  }
  if (!/^gemini-[a-z0-9.\-]+$/i.test(model)) {
    throw new Error(`Model Gemini tidak valid: ${model}`);
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const { res, data } = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }]
    })
  });
  if (!res.ok) throw new Error((data && data.error && data.error.message) || `Gemini HTTP ${res.status}`);
  const parts = data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts;
  const out = Array.isArray(parts) ? parts.map(p => p.text || '').join('') : '';
  if (!out.trim()) throw new Error('Respons Gemini kosong.');
  return out;
}

async function callOpenRouter(systemPrompt, userPrompt, model) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return null;
  const { res, data } = await fetchJson('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
      'X-Title': 'NexusRoom MCP'
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  if (!res.ok) throw new Error((data && data.error && data.error.message) || `OpenRouter HTTP ${res.status}`);
  const content = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  return typeof content === 'string' && content.trim() ? content : null;
}

async function callGroq(systemPrompt, userPrompt, model) {
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;
  const { res, data } = await fetchJson('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  if (!res.ok) throw new Error((data && data.error && data.error.message) || `Groq HTTP ${res.status}`);
  const content = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  return typeof content === 'string' && content.trim() ? content : null;
}

// Preferred optional provider per agent; Gemini is always the Rp0 fallback.
function providerAttempts(agentKey) {
  const attempts = [];
  if (agentKey === 'claude') {
    attempts.push({
      engine: 'OpenRouter/Claude',
      run: (sys, prompt) => callOpenRouter(sys, prompt,
        process.env.OPENROUTER_MODEL_CLAUDE || 'anthropic/claude-sonnet-4')
    });
  }
  if (agentKey === 'deepseek') {
    attempts.push({
      engine: 'OpenRouter/DeepSeek',
      run: (sys, prompt) => callOpenRouter(sys, prompt,
        process.env.OPENROUTER_MODEL_DEEPSEEK || 'deepseek/deepseek-r1')
    });
    attempts.push({
      // Honest label: this is a Llama model wearing the DeepSeek persona.
      engine: 'Groq/Llama-3.3 (persona DeepSeek)',
      run: (sys, prompt) => callGroq(sys, prompt,
        process.env.GROQ_MODEL_DEEPSEEK || 'llama-3.3-70b-versatile')
    });
  }
  if (agentKey === 'creative') {
    attempts.push({
      engine: 'Groq/Llama-3.3 (persona Creative)',
      run: (sys, prompt) => callGroq(sys, prompt,
        process.env.GROQ_MODEL_CREATIVE || 'llama-3.3-70b-versatile')
    });
    attempts.push({
      engine: 'OpenRouter/Llama-3.3 (persona Creative)',
      run: (sys, prompt) => callOpenRouter(sys, prompt,
        process.env.OPENROUTER_MODEL_CREATIVE || 'meta-llama/llama-3.3-70b-instruct')
    });
  }
  return attempts;
}

async function runAgent(agentKey, prompt, extraContext = '') {
  const profile = AGENT_PROFILES[agentKey];
  if (!profile) {
    throw new Error(`Agent tidak dikenal: ${agentKey}. Pilihan: ${Object.keys(AGENT_PROFILES).join(', ')}.`);
  }
  const fullPrompt = extraContext ? `Konteks:\n${extraContext}\n\nTugas:\n${prompt}` : prompt;

  const failures = [];
  for (const attempt of providerAttempts(agentKey)) {
    try {
      const out = await attempt.run(profile.system, fullPrompt);
      if (out) return { text: out, engine: attempt.engine };
    } catch (err) {
      failures.push(`${attempt.engine}: ${err.message}`);
    }
  }

  try {
    const out = await callGemini(profile.system, fullPrompt, 'gemini-3.5-flash-lite');
    const engine = agentKey === 'gemini'
      ? 'Gemini 2.5 Flash'
      : `Gemini 2.5 Flash (persona ${profile.name})`;
    return { text: out, engine };
  } catch (err) {
    const detail = failures.length ? ` Provider opsional gagal: ${failures.join('; ')}.` : '';
    throw new Error(`${err.message}${detail}`);
  }
}

async function handleToolCall(name, args = {}) {
  if (name === 'ask_gemini') {
    const prompt = cleanText(args.prompt, 'prompt');
    if (!prompt) throw new Error('Parameter "prompt" wajib diisi.');
    const context = cleanText(args.context, 'context');
    const model = cleanText(args.model, 'model') || 'gemini-3.5-flash-lite';
    const prefix = context ? `Konteks dari Muse:\n${context}\n\n` : '';
    return callGemini(AGENT_PROFILES.gemini.system, `${prefix}${prompt}`, model);
  }

  if (name === 'ask_agent') {
    const agent = String(args.agent || '').toLowerCase().trim();
    const prompt = cleanText(args.prompt, 'prompt');
    if (!prompt) throw new Error('Parameter "prompt" wajib diisi.');
    const res = await runAgent(agent, prompt, cleanText(args.context, 'context'));
    return `[${AGENT_PROFILES[agent].name} via ${res.engine}]\n\n${res.text}`;
  }

  if (name === 'multi_agent_roundtable') {
    const topic = cleanText(args.topic, 'topic');
    if (!topic) throw new Error('Parameter "topic" wajib diisi.');
    const list = Array.isArray(args.agents) && args.agents.length > 0
      ? args.agents.slice(0, 4).map(a => String(a).toLowerCase().trim())
      : ['gemini', 'claude', 'deepseek'];
    for (const agentKey of list) {
      if (!AGENT_PROFILES[agentKey]) {
        throw new Error(`Agent tidak dikenal: ${agentKey}. Pilihan: ${Object.keys(AGENT_PROFILES).join(', ')}.`);
      }
    }

    let transcript = `Topik Diskusi: ${topic}`;
    const outputs = [];

    for (const agentKey of list) {
      const profile = AGENT_PROFILES[agentKey];
      const res = await runAgent(
        agentKey,
        'Berikan kontribusi singkat & tajam sesuai spesialisasi kamu. Tanggapi/lengkapi poin agent sebelumnya tanpa mengulang.',
        transcript
      );
      outputs.push(`### ${profile.name} (${profile.role} — ${res.engine})\n${res.text}`);
      transcript += `\n\n[${profile.name}]: ${res.text}`;
    }

    return outputs.join('\n\n---\n\n');
  }

  throw new Error(`Tool tidak dikenal: ${name}`);
}

function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    if (typeof req.body === 'string') return JSON.parse(req.body);
    return req.body;
  }
  // Fallback: raw stream (when the platform did not pre-parse JSON).
  if (typeof req.on !== 'function') return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Body terlalu besar (maks 1 MB).');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : null;
}

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

async function handleRpc(body, res) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }

  const { id, method, params } = body;

  // JSON-RPC notifications carry no id.
  if (id === undefined) {
    return res.status(202).end();
  }

  try {
    if (method === 'initialize') {
      const requested = params && params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : '2025-03-26';
      res.setHeader('Mcp-Session-Id', crypto.randomUUID());
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'nexusroom-mcp', version: '1.0.0' }
        }
      });
    }

    if (method === 'ping') {
      return res.status(200).json({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS }
      });
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      const text = await handleToolCall(toolName, toolArgs);
      return res.status(200).json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          isError: false
        }
      });
    }

    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    return res.status(200).json({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `Error: ${err.message}` }],
        isError: true
      }
    });
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  // Public health check (no secrets, no quota use).
  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'ok',
      name: 'nexusroom-mcp',
      version: '1.0.0',
      tools: TOOLS.map(t => t.name),
      gemini_configured: Boolean(process.env.GEMINI_API_KEY),
      auth_configured: Boolean(process.env.MCP_AUTH_TOKEN)
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Bearer protection, fail closed: without a configured token the public
  // endpoint must not be usable to drain the owner's API quota.
  const expectedToken = process.env.MCP_AUTH_TOKEN;
  if (!expectedToken) {
    return res.status(503).json({
      jsonrpc: '2.0', id: null,
      error: { code: -32000, message: 'MCP_AUTH_TOKEN belum diset di Vercel Environment Variables.' }
    });
  }
  const authHeader = (req.headers && req.headers.authorization) || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!tokenMatches(token, expectedToken)) {
    return res.status(401).json({ error: 'Unauthorized: Bearer token tidak valid.' });
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return res.status(400).json({
      jsonrpc: '2.0', id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` }
    });
  }

  return handleRpc(body, res);
};

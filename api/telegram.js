// NexusRoom Telegram Bot webhook for Vercel (zero dependencies).
// Endpoint: https://<your-app>.vercel.app/api/telegram
//
// Required Vercel Environment Variables:
//   TELEGRAM_BOT_TOKEN      BotFather token. Never commit or send it in chat.
//   TELEGRAM_WEBHOOK_SECRET Random secret also passed to Telegram setWebhook
//                           as secret_token. Requests fail closed without it.
//   GEMINI_API_KEY          Existing NexusRoom Gemini key.
// Optional:
//   GEMINI_MODEL            Default: gemini-3.5-flash-lite
//   TELEGRAM_BOT_USERNAME   Bot username without @, for group @mentions.
//   TELEGRAM_ALLOWED_CHAT_IDS Comma-separated chat IDs allowed to use quota.
//
// Persona note: Claude, DeepSeek, and Muse replies here are Gemini personas,
// not the real Claude, DeepSeek, or Muse services. Labels say so honestly.

const crypto = require('crypto');

const AGENTS = {
  gemini: {
    label: 'Gemini',
    system: 'Kamu adalah Gemini di NexusRoom. Jawab ringkas, terstruktur, dan praktis dalam bahasa Indonesia.'
  },
  claude: {
    label: 'Claude (persona Gemini)',
    system: 'Kamu berperan sebagai Claude, senior engineer dan code reviewer di NexusRoom. Fokus arsitektur bersih, edge case, keamanan, dan kode siap pakai dalam bahasa Indonesia. Jangan mengaku sebagai Claude asli.'
  },
  deepseek: {
    label: 'DeepSeek (persona Gemini)',
    system: 'Kamu berperan sebagai DeepSeek, optimizer logika dan efisiensi biaya di NexusRoom. Fokus langkah tercepat dan hemat biaya dalam bahasa Indonesia. Jangan mengaku sebagai DeepSeek asli.'
  },
  creative: {
    label: 'Creative Director (persona Gemini)',
    system: 'Kamu adalah Creative Director NexusRoom. Fokus ide konten, hook, storytelling, dan copywriting tajam dalam bahasa Indonesia.'
  },
  muse: {
    label: 'Muse (persona Gemini)',
    system: 'Kamu berperan sebagai Muse kreatif di NexusRoom untuk ide dan copywriting dalam bahasa Indonesia. Kamu bukan Muse asli dan jangan mengaku sebagai Muse asli.'
  }
};

const MAX_PROMPT = 12000;
const FETCH_TIMEOUT_MS = 25000;
const seenUpdates = new Set();

function clean(value) {
  return String(value == null ? '' : value).trim();
}

function secretMatches(provided, expected) {
  const a = Buffer.from(clean(provided));
  const b = Buffer.from(clean(expected));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  }
  if (typeof req.on !== 'function') return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Body terlalu besar.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : null;
}

async function fetchJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const raw = await res.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { /* non-JSON */ }
    return { res, data };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Upstream timeout.');
    throw new Error('Koneksi upstream gagal.');
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(system, prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY belum diset di Vercel.');
  const model = clean(process.env.GEMINI_MODEL) || 'gemini-3.5-flash-lite';
  if (!/^gemini-[a-z0-9.\-]+$/i.test(model)) throw new Error('GEMINI_MODEL tidak valid.');
  const { res, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }]
      })
    }
  );
  if (!res.ok) throw new Error((data && data.error && data.error.message) || `Gemini HTTP ${res.status}`);
  const parts = data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts;
  const out = Array.isArray(parts) ? parts.map(p => p.text || '').join('').trim() : '';
  if (!out) throw new Error('Respons Gemini kosong.');
  return out;
}

async function telegram(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN belum diset di Vercel.');
  // Telegram requires the bot token in this API path. Never log this URL.
  const { res, data } = await fetchJson(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok || !data || data.ok !== true) {
    throw new Error((data && data.description) || `Telegram HTTP ${res.status}`);
  }
  return data.result;
}

function chunks(text, size = 3900) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out.length ? out : ['(kosong)'];
}

async function sendText(chatId, text, replyTo) {
  for (const part of chunks(text)) {
    await telegram('sendMessage', {
      chat_id: chatId,
      text: part,
      reply_to_message_id: replyTo,
      allow_sending_without_reply: true,
      disable_web_page_preview: true
    });
  }
}

function parseRequest(text, chatType) {
  const raw = clean(text);
  const botUsername = clean(process.env.TELEGRAM_BOT_USERNAME).replace(/^@/, '');
  const command = raw.match(/^\/([a-z]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i);

  if (command) {
    const [, nameRaw, addressedTo, rest = ''] = command;
    const name = nameRaw.toLowerCase();
    if (addressedTo && botUsername && addressedTo.toLowerCase() !== botUsername.toLowerCase()) {
      return null; // Command for another bot in the group.
    }
    if (name === 'start' || name === 'help') return { kind: 'help' };
    if (name === 'all') return { kind: 'all', prompt: clean(rest) };
    if (AGENTS[name]) return { kind: 'agent', agent: name, prompt: clean(rest) };
    return { kind: 'help' };
  }

  const mention = raw.match(/^@(gemini|claude|deepseek|creative|muse|all)\b\s*([\s\S]*)$/i);
  if (mention) {
    const name = mention[1].toLowerCase();
    return name === 'all'
      ? { kind: 'all', prompt: clean(mention[2]) }
      : { kind: 'agent', agent: name, prompt: clean(mention[2]) };
  }

  if (botUsername && new RegExp(`@${botUsername}\\b`, 'i').test(raw)) {
    return {
      kind: 'agent',
      agent: 'gemini',
      prompt: clean(raw.replace(new RegExp(`@${botUsername}\\b`, 'ig'), ''))
    };
  }

  // In groups, stay quiet unless explicitly called. Private chat defaults to Gemini.
  if (chatType && chatType !== 'private') return null;
  return { kind: 'agent', agent: 'gemini', prompt: raw };
}

const HELP = [
  'NexusRoom Telegram siap.',
  '',
  '/gemini <pertanyaan>',
  '/claude <pertanyaan> (persona Gemini)',
  '/deepseek <pertanyaan> (persona Gemini)',
  '/creative <pertanyaan> (persona Gemini)',
  '/muse <pertanyaan> (persona Gemini, bukan Muse asli)',
  '/all <topik> — estafet Gemini, Claude persona, DeepSeek persona',
  '',
  'Di grup, pakai command atau mention agent. Chat pribadi langsung dijawab Gemini.'
].join('\n');

async function answer(request) {
  if (request.kind === 'help') return HELP;
  if (!request.prompt) return 'Tulis pertanyaannya setelah command. Contoh: /gemini kasih ide konten hari ini';
  if (request.prompt.length > MAX_PROMPT) return `Pertanyaan terlalu panjang, maksimal ${MAX_PROMPT} karakter.`;

  if (request.kind === 'agent') {
    const agent = AGENTS[request.agent];
    const out = await callGemini(agent.system, request.prompt);
    return `${agent.label}:\n\n${out}`;
  }

  let transcript = `Topik: ${request.prompt}`;
  const outputs = [];
  for (const key of ['gemini', 'claude', 'deepseek']) {
    const agent = AGENTS[key];
    const out = await callGemini(
      agent.system,
      `${transcript}\n\nBerikan kontribusi singkat sesuai spesialisasi kamu. Tanggapi agent sebelumnya tanpa mengulang.`
    );
    outputs.push(`${agent.label}:\n${out}`);
    transcript += `\n\n[${agent.label}]: ${out}`;
  }
  return outputs.join('\n\n---\n\n');
}

function allowedChat(chatId) {
  const raw = clean(process.env.TELEGRAM_ALLOWED_CHAT_IDS);
  if (!raw) return true;
  return raw.split(',').map(v => clean(v)).includes(String(chatId));
}

async function handler(req, res) {
  if (req.method === 'GET') {
    // One-time setup relay: caller proves knowledge of the webhook secret via
    // the same header Telegram sends; the server then registers the webhook
    // using its own env token + secret, so neither value leaves the server
    // except to Telegram itself.
    let setup = false;
    try { setup = new URL(req.url, 'https://nexusroom-ai.vercel.app').searchParams.get('setup') === '1'; } catch { /* ignore */ }
    if (setup) {
      const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
      if (!expectedSecret) return res.status(503).json({ error: 'TELEGRAM_WEBHOOK_SECRET belum diset.' });
      const providedSecret = req.headers && req.headers['x-telegram-bot-api-secret-token'];
      if (!secretMatches(providedSecret, expectedSecret)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      try {
        await telegram('setWebhook', {
          url: 'https://nexusroom-ai.vercel.app/api/telegram',
          secret_token: expectedSecret,
          allowed_updates: ['message', 'edited_message']
        });
        const info = await telegram('getWebhookInfo', {});
        return res.status(200).json({
          ok: true,
          webhook_url: info && info.url,
          pending_update_count: info && info.pending_update_count,
          last_error_message: (info && info.last_error_message) || null
        });
      } catch (err) {
        return res.status(502).json({ ok: false, error: err.message });
      }
    }
    return res.status(200).json({
      status: 'ok',
      name: 'nexusroom-telegram',
      telegram_configured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      webhook_secret_configured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
      gemini_configured: Boolean(process.env.GEMINI_API_KEY),
      agents: Object.keys(AGENTS)
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expectedSecret) return res.status(503).json({ error: 'TELEGRAM_WEBHOOK_SECRET belum diset.' });
  const providedSecret = req.headers && req.headers['x-telegram-bot-api-secret-token'];
  if (!secretMatches(providedSecret, expectedSecret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let update;
  try {
    update = await readBody(req);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  const message = update && (update.message || update.edited_message);
  if (!message || !message.chat || !(message.text || message.caption)) {
    return res.status(200).json({ ok: true, ignored: true });
  }

  const updateId = update.update_id;
  if (updateId !== undefined) {
    if (seenUpdates.has(updateId)) return res.status(200).json({ ok: true, duplicate: true });
    seenUpdates.add(updateId);
    if (seenUpdates.size > 500) seenUpdates.delete(seenUpdates.values().next().value);
  }

  const chatId = message.chat.id;
  if (!allowedChat(chatId)) return res.status(200).json({ ok: true, ignored: 'chat_not_allowed' });

  const request = parseRequest(message.text || message.caption, message.chat.type);
  if (!request) return res.status(200).json({ ok: true, ignored: true });

  // Reply via the webhook response itself (Telegram executes one Bot API
  // method from the response body). This needs no bot token on the server,
  // so replies work even if TELEGRAM_BOT_TOKEN env is wrong or missing.
  function reply(text) {
    const parts = chunks(text);
    const body = parts.length > 1
      ? `${parts[0]}\n\n…(jawaban dipotong, minta ringkasan untuk lanjutannya)`
      : parts[0];
    return res.status(200).json({
      method: 'sendMessage',
      chat_id: chatId,
      text: body,
      reply_to_message_id: message.message_id,
      allow_sending_without_reply: true,
      disable_web_page_preview: true
    });
  }
  try {
    const text = await answer(request);
    return reply(text);
  } catch (err) {
    // Acknowledge Telegram to prevent retry loops and duplicate quota use.
    return reply(`NexusRoom error: ${err.message}`);
  }
}

module.exports = handler;
module.exports._test = { AGENTS, HELP, parseRequest, chunks, secretMatches };

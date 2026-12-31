/**
 * 绿能采 · 静态站点 + DeepSeek 代理服务（带限流）
 * - 静态文件：index.html / index-blue-v2.html / index-blue.html / index-orange.html ...
 * - POST /api/chat：代理转发 DeepSeek，API Key 仅存在服务端，不暴露给浏览器
 * - 限流：每 IP 每分钟 PER_MIN 次 + 每 IP 每天 PER_DAY 次 + 全站每天 GLOBAL_DAY 次
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const API_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

// ===== 限额配置（可用环境变量覆盖）=====
const PER_MIN = Number(process.env.RATE_PER_MIN || 10);        // 每个 IP 每分钟最多请求数
const PER_DAY = Number(process.env.RATE_PER_DAY || 80);        // 每个 IP 每天最多请求数
const GLOBAL_DAY = Number(process.env.GLOBAL_DAY_LIMIT || 500); // 全站每天最多请求数
const MAX_TOKENS = Number(process.env.MAX_TOKENS || 800);

// ===== API Key：优先环境变量，其次本地 .deepseek-key 文件（仅服务端读取）=====
let API_KEY = process.env.DEEPSEEK_API_KEY || '';
if (!API_KEY) {
  try { API_KEY = fs.readFileSync(path.join(ROOT, '.deepseek-key'), 'utf8').trim(); } catch (e) {}
}

// ===== 限流状态（内存）=====
const ipBuckets = new Map(); // ip -> { dayKey, dayCount, win: [ts...] }
let globalDay = { dayKey: '', count: 0 };

function todayKey() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRate(ip) {
  const now = Date.now();
  const dk = todayKey();
  if (globalDay.dayKey !== dk) globalDay = { dayKey: dk, count: 0 };

  let b = ipBuckets.get(ip);
  if (!b || b.dayKey !== dk) b = { dayKey: dk, dayCount: 0, win: [] };
  b.win = b.win.filter(t => now - t < 60 * 1000);

  if (b.win.length >= PER_MIN) {
    const retry = Math.ceil((b.win[0] + 60000 - now) / 1000);
    ipBuckets.set(ip, b);
    return { ok: false, retryAfter: Math.max(1, retry), msg: '提问太频繁了，请 ' + Math.max(1, retry) + ' 秒后再试。' };
  }
  if (b.dayCount >= PER_DAY) {
    ipBuckets.set(ip, b);
    return { ok: false, retryAfter: 3600, msg: '今天的提问次数已达上限，明天再来吧。' };
  }
  if (globalDay.count >= GLOBAL_DAY) {
    ipBuckets.set(ip, b);
    return { ok: false, retryAfter: 3600, msg: '今日全站提问额度已用完，明天再来吧。' };
  }

  b.win.push(now);
  b.dayCount += 1;
  globalDay.count += 1;
  ipBuckets.set(ip, b);
  return { ok: true, remainingDay: PER_DAY - b.dayCount };
}

// 定期清理过期桶，避免内存增长
setInterval(() => {
  const dk = todayKey();
  for (const [ip, b] of ipBuckets) if (b.dayKey !== dk) ipBuckets.delete(ip);
}, 10 * 60 * 1000).unref();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

// 只允许公开目录里的非敏感文件
const BLOCKED = new Set(['server.js', 'package.json', 'package-lock.json', '.deepseek-key', 'README.md']);
const BLOCKED_EXT = new Set(['.key', '.env', '.yml', '.yaml', '.gitignore', '.log']);

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const safe = path.normalize(rel).replace(/^(\.\.[\\/])+/, '');
  const base = path.basename(safe);
  const ext = path.extname(safe).toLowerCase();
  if (safe.includes('..') || base.startsWith('.') || BLOCKED.has(base) || BLOCKED_EXT.has(ext) || safe.includes('/.github')) {
    return notFound(res);
  }
  const file = path.join(ROOT, safe);
  if (!file.startsWith(ROOT)) return notFound(res);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=600'
    });
    fs.createReadStream(file).pipe(res);
  });
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

function sendJson(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  }, extraHeaders || {}));
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sanitizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  const out = [];
  for (const m of messages.slice(0, 12)) {
    if (!m || typeof m.content !== 'string') continue;
    const role = m.role === 'system' ? 'system' : (m.role === 'assistant' ? 'assistant' : 'user');
    let content = m.content.trim();
    if (!content) continue;
    const cap = role === 'system' ? 8000 : 1500;
    if (content.length > cap) content = content.slice(0, cap);
    out.push({ role, content });
  }
  if (!out.some(m => m.role === 'user')) return null;
  return out;
}

async function handleChat(req, res) {
  if (!API_KEY) return sendJson(res, 500, { error: 'config', message: '服务端未配置 DeepSeek Key' });
  let raw;
  try { raw = await readBody(req, 64 * 1024); } catch (e) { return sendJson(res, 413, { error: 'too_large', message: '请求内容太大' }); }
  let body;
  try { body = JSON.parse(raw || '{}'); } catch (e) { return sendJson(res, 400, { error: 'bad_json', message: '请求格式错误' }); }

  const messages = sanitizeMessages(body.messages);
  if (!messages) return sendJson(res, 400, { error: 'bad_messages', message: '消息格式不正确' });

  const rl = checkRate(clientIp(req));
  if (!rl.ok) {
    return sendJson(res, 429, { error: 'rate_limited', message: rl.msg, retryAfter: rl.retryAfter }, { 'Retry-After': String(rl.retryAfter) });
  }

  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), 45000);
  try {
    const upstream = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + API_KEY },
      body: JSON.stringify({
        model: body.model === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : MODEL,
        temperature: 0.6,
        max_tokens: MAX_TOKENS,
        stream: false,
        messages
      }),
      signal: ctl.signal
    });
    clearTimeout(tm);
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '');
      console.error('[deepseek] upstream', upstream.status, detail.slice(0, 200));
      return sendJson(res, 502, { error: 'upstream', message: 'AI 服务暂时不可用（' + upstream.status + '）' });
    }
    const data = await upstream.json();
    const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!reply) return sendJson(res, 502, { error: 'empty', message: 'AI 没有返回内容' });
    return sendJson(res, 200, { reply: String(reply).trim(), remaining: rl.remainingDay, usage: data.usage || null });
  } catch (e) {
    clearTimeout(tm);
    if (e && e.name === 'AbortError') return sendJson(res, 504, { error: 'timeout', message: 'AI 响应超时，请重试' });
    console.error('[deepseek] error', e && e.message);
    return sendJson(res, 502, { error: 'network', message: 'AI 服务暂时不可用' });
  }
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) { return notFound(res); }

  if (pathname === '/api/chat') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method', message: 'Method Not Allowed' });
    return handleChat(req, res);
  }
  if (pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, hasKey: !!API_KEY, perMin: PER_MIN, perDay: PER_DAY, globalDay: GLOBAL_DAY });
  }
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
  return notFound(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('server listening on 0.0.0.0:' + PORT + ' | key ' + (API_KEY ? 'loaded' : 'MISSING') + ' | limits: ' + PER_MIN + '/min, ' + PER_DAY + '/day per IP, ' + GLOBAL_DAY + '/day global');
});

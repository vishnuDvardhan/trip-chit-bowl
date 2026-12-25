// Trip chit bowl: a tiny server with no dependencies.
// Run: HOST_PIN=yourpin node server.js   (PORT defaults to 3000)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
let HOST_PIN = process.env.HOST_PIN || '';
if (!HOST_PIN) {
  HOST_PIN = crypto.randomInt(100000, 999999).toString();
  console.log(`No HOST_PIN set. Using a one-time PIN for this run: ${HOST_PIN}`);
}
const MAX_CHITS = 300;
const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

// ---- state ----
let state = { chits: [], draw: null };
try { state = { ...state, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state), err => {
      if (err) return console.error('save failed', err);
      fs.rename(tmp, DATA_FILE, e => e && console.error('save failed', e));
    });
  }, 200);
}

const publicState = () => ({
  // Places stay secret until drawn: viewers only learn who added a chit.
  chits: state.chits.map(({ id, name, at }) => ({ id, name, at })),
  draw: state.draw,
});

const clients = new Set();
function broadcast() {
  const msg = `data: ${JSON.stringify(publicState())}\n\n`;
  for (const res of clients) res.write(msg);
  save();
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000);

// ---- helpers ----
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const isHost = req => crypto.timingSafeEqual(sha(req.headers['x-host-pin'] || ''), sha(HOST_PIN));

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 4096) { reject(new Error('too big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// Simple per-IP limit on adding chits.
const hits = new Map();
function tooMany(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 60000);
  list.push(now); hits.set(ip, list);
  return list.length > 20;
}
setInterval(() => hits.clear(), 10 * 60000);

// ---- routes ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      return res.end(PAGE);
    }

    if (req.method === 'GET' && p === '/api/state') return send(res, 200, publicState());

    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(`retry: 3000\ndata: ${JSON.stringify(publicState())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.method === 'POST' && p === '/api/chits') {
      if (tooMany(req)) return send(res, 429, { error: 'Slow down a little and try again.' });
      const b = await readBody(req);
      const name = clean(b.name, 30), place = clean(b.place, 60);
      if (!name || !place) return send(res, 400, { error: 'Name and place are both needed.' });
      if (state.chits.length >= MAX_CHITS) return send(res, 400, { error: 'The bowl is full.' });
      const chit = { id: crypto.randomUUID(), name, place, at: Date.now(), token: crypto.randomBytes(16).toString('hex') };
      state.chits.push(chit);
      broadcast();
      return send(res, 200, { id: chit.id, token: chit.token });
    }

    const m = p.match(/^\/api\/chits\/([\w-]{1,64})$/);
    if (req.method === 'DELETE' && m) {
      const b = await readBody(req);
      const chit = state.chits.find(c => c.id === m[1]);
      if (!chit) return send(res, 404, { error: 'That chit is already gone.' });
      const ownerOk = typeof b.token === 'string' && b.token.length > 0 &&
        crypto.timingSafeEqual(sha(b.token), sha(chit.token));
      if (!ownerOk && !isHost(req)) return send(res, 403, { error: 'You can only remove your own chit.' });
      state.chits = state.chits.filter(c => c.id !== chit.id);
      broadcast();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/host') {
      return isHost(req) ? send(res, 200, { ok: true }) : send(res, 403, { error: 'Wrong PIN.' });
    }

    if (req.method === 'POST' && p === '/api/draw') {
      if (!isHost(req)) return send(res, 403, { error: 'Only the host can shake the bowl.' });
      if (!state.chits.length) return send(res, 400, { error: 'The bowl is empty.' });
      const c = state.chits[crypto.randomInt(state.chits.length)];
      state.draw = { id: crypto.randomUUID(), chit: c.id, place: c.place, name: c.name, at: Date.now() };
      broadcast();
      return send(res, 200, state.draw);
    }

    if (req.method === 'POST' && p === '/api/clear') {
      if (!isHost(req)) return send(res, 403, { error: 'Only the host can empty the bowl.' });
      state.chits = [];
      broadcast();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 400, { error: 'Bad request' });
  }
});

server.listen(PORT, () => console.log(`Chit bowl running on http://localhost:${PORT}`));

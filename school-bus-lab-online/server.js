'use strict';
/* School Bus Lab — online world server.
   Serves the game and relays each player's state to the others over WebSockets.
   Players are grouped into worlds of up to MAX_PER_WORLD; the server only sends you the players near you. */
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const MAX_PER_WORLD = +process.env.MAX_PER_WORLD || 40;   // players per world; the next arrival starts another world
const MAX_WORLDS = +process.env.MAX_WORLDS || 25;
const AOI = +process.env.AOI || 2500;                     // metres: you see buses and walkers this close
const MAX_PER_IP = +process.env.MAX_PER_IP || 6;
const TRUST_PROXY = process.env.TRUST_PROXY !== '0';      // behind Render/Fly/Railway the real IP is in x-forwarded-for
const TICK_MS = 100, STALE_MS = 8000;

/* ── the page ── */
const INDEX = path.join(__dirname, 'public', 'index.html');
let page = null;
function loadPage() {
  const raw = fs.readFileSync(INDEX);
  page = { raw, gz: zlib.gzipSync(raw, { level: 9 }), etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"' };
}
loadPage();

const worlds = new Map(); let nextWorld = 1;
const ipCount = new Map();
const status = () => ({ ok: true, players: [...worlds.values()].reduce((a, w) => a + w.peers.size, 0), worlds: [...worlds.values()].map(w => ({ world: w.id, players: w.peers.size })) });

const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/' || u === '/index.html') {
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (req.headers['if-none-match'] === page.etag) { res.writeHead(304, { ETag: page.etag }); return res.end(); }
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: page.etag, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' }, gz ? { 'Content-Encoding': 'gzip' } : {}));
    return res.end(gz ? page.gz : page.raw);
  }
  if (u === '/healthz' || u === '/status') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(status())); }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
});

/* ── worlds and players ── */
function pickWorld(want) {
  if (want && worlds.has(+want) && worlds.get(+want).peers.size < MAX_PER_WORLD) return worlds.get(+want);
  if (want && /^\d{1,3}$/.test(want) && !worlds.has(+want) && worlds.size < MAX_WORLDS) return newWorld(+want);
  for (const w of [...worlds.values()].sort((a, b) => a.id - b.id)) if (w.peers.size < MAX_PER_WORLD) return w;
  return worlds.size < MAX_WORLDS ? newWorld() : null;
}
function newWorld(id) { if (!id) { while (worlds.has(nextWorld)) nextWorld++; id = nextWorld; } const w = { id, peers: new Map(), rv: 1 }; worlds.set(id, w); return w; }

const KEYS = ['b', 'w', 'lk', 'ch', 'hm', 'ag', 'ck', 'tr'], isNum = n => typeof n === 'number' && isFinite(n);
function clean(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const o = { dr: p.dr ? 1 : 0 }; for (const k of KEYS) if (p[k] != null && p[k] !== 0) o[k] = p[k];
  if (o.ch && !(Array.isArray(o.ch) && isNum(o.ch[0]) && typeof o.ch[1] === 'string')) delete o.ch; else if (o.ch) o.ch = [o.ch[0], o.ch[1].slice(0, 140)];
  if (o.hm && !Array.isArray(o.hm)) delete o.hm; else if (o.hm) o.hm = o.hm.slice(0, 8);
  if (o.ag && !(Array.isArray(o.ag) && o.ag.length <= 40)) delete o.ag;
  if (o.b && typeof o.b !== 'object') delete o.b;
  return o;
}
const posOf = p => p && p.b && isNum(p.b.x) && isNum(p.b.y) ? [p.b.x, p.b.y] : p && Array.isArray(p.w) && isNum(p.w[0]) && isNum(p.w[1]) ? [p.w[0], p.w[1]] : null;
const cleanName = (n, id) => { n = String(n || '').replace(/[<>&"'`\\\u0000-\u001f]/g, '').trim().slice(0, 16); return n || 'Driver ' + id.slice(0, 3).toUpperCase(); };
const DEAD = { dr: 0 };

/* four ready-made JSON strings per player: near or far, host or not (the host also carries the town's agents, clock and train) */
function variant(q, near, host, live) {
  const k = (near ? 1 : 0) | (host ? 2 : 0) | (live ? 0 : 4); if (q.cache[k] !== undefined) return q.cache[k];
  const p = live ? q.pres : DEAD, o = { dr: p.dr };
  if (p.ch) o.ch = p.ch; if (p.hm) o.hm = p.hm;
  if (near) { if (p.b) o.b = p.b; if (p.w) o.w = p.w; if (p.lk) o.lk = p.lk; }
  if (host) { if (p.ag) o.ag = p.ag; if (p.ck != null) o.ck = p.ck; if (p.tr) o.tr = p.tr; }
  return (q.cache[k] = JSON.stringify(o));
}

function tick(W) {
  const list = [...W.peers.values()], now = Date.now(); if (!list.length) return;
  const live = q => !!q.pres && now - q.lastP < STALE_MS;
  const drivers = list.filter(q => live(q) && q.pres.dr).map(q => q.id).sort(), host = drivers[0] || null;
  let rosterJson = null;
  for (const c of list) {
    if (c.ws.readyState !== 1) continue;
    const parts = []; let r = '';
    if (c.rv !== W.rv) { if (!rosterJson) rosterJson = JSON.stringify(list.map(q => [q.id, q.name])); r = ',"r":' + rosterJson; c.rv = W.rv; }
    for (const q of list) {
      if (q === c) continue;
      const lv = live(q), pos = lv ? posOf(q.pres) : null, cp = c.pos;
      const near = lv && !!pos && (!cp || Math.hypot(pos[0] - cp[0], pos[1] - cp[1]) < AOI);
      const isHost = q.id === host, key = (near ? 1 : 0) | (isHost ? 2 : 0) | (lv ? 0 : 4), s = c.sent.get(q.id);
      if (s && s.ver === q.ver && s.key === key) continue;
      c.sent.set(q.id, { ver: q.ver, key }); parts.push(JSON.stringify(q.id) + ':' + variant(q, near, isHost, lv));
    }
    for (const id of c.sent.keys()) if (!W.peers.has(id)) c.sent.delete(id);
    if (!parts.length && !r) continue;
    c.ws.send('{"t":"s"' + r + (parts.length ? ',"p":{' + parts.join(',') + '}' : '') + '}');
  }
}
setInterval(() => worlds.forEach(tick), TICK_MS);

/* ── sockets ── */
const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024, perMessageDeflate: false });
server.on('upgrade', (req, sock, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') { sock.destroy(); return; }
  const ip = ((TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?');
  if ((ipCount.get(ip) || 0) >= MAX_PER_IP) { sock.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, ws => { ws.ip = ip; wss.emit('connection', ws, req, url); });
});

wss.on('connection', (ws, req, url) => {
  const ip = ws.ip; ipCount.set(ip, (ipCount.get(ip) || 0) + 1);
  const W = pickWorld(url.searchParams.get('world'));
  if (!W) { ws.send('{"t":"full"}'); ws.close(); ipCount.set(ip, ipCount.get(ip) - 1); return; }
  const id = crypto.randomBytes(4).toString('hex');
  const me = { id, ws, name: cleanName('', id), pres: null, ver: 0, lastP: 0, cache: [], pos: null, sent: new Map(), rv: 0, tokens: 40, tAt: Date.now() };
  let hello = false; ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const now = Date.now(); me.tokens = Math.min(40, me.tokens + (now - me.tAt) / 1000 * 30); me.tAt = now; if (--me.tokens < 0) return;   // 30 messages a second, in bursts of 40
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello' && !hello) { hello = true; me.name = cleanName(m.name, id); W.peers.set(id, me); W.rv++; ws.send(JSON.stringify({ t: 'hi', id, world: 'World ' + W.id })); }
    else if (m.t === 'name' && hello) { me.name = cleanName(m.name, id); W.rv++; }
    else if (m.t === 'p' && hello) { const p = clean(m.p); if (!p) return; me.pres = p; me.ver++; me.cache = []; me.lastP = now; me.pos = posOf(p); }
  });
  ws.on('close', () => { ipCount.set(ip, Math.max(0, (ipCount.get(ip) || 1) - 1)); if (!ipCount.get(ip)) ipCount.delete(ip); if (W.peers.delete(id)) W.rv++; if (!W.peers.size && W.id !== 1) worlds.delete(W.id); });
  ws.on('error', () => { try { ws.terminate(); } catch (e) { } });
  setTimeout(() => { if (!hello) ws.terminate(); }, 5000);   // say hello or go
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; try { ws.ping(); } catch (e) { } }), 20000);

server.listen(PORT, () => console.log(`School Bus Lab online — http://localhost:${PORT}  (worlds of ${MAX_PER_WORLD}, you see players within ${AOI} m)`));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { wss.clients.forEach(c => c.close(1001)); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); });

'use strict';
/* JobLifeAuto server
   - serves JobLifeAuto.html at /
   - runs the WebSocket "room" at /ws that the game's built-in client expects
   Protocol (client -> server):  hello {by,name,room} | pres {p}
   Protocol (server -> client):  welcome {id,peers} | join {peer} | left {peer} | pres {peer,p} | full
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 10000;
const MAX_PEERS = 8;

/* ── load the game page (and gzip it once; it is ~6 MB) ── */
const candidates = ['index.html', 'JobLifeAuto.html', 'JobLifeAuto_1.html'];
const htmlFile = candidates.map(f => path.join(__dirname, f)).find(f => fs.existsSync(f));
let html = null, htmlGz = null;
if (htmlFile) {
  html = fs.readFileSync(htmlFile);
  htmlGz = zlib.gzipSync(html, { level: 9 });
  console.log('Serving', path.basename(htmlFile), (html.length / 1e6).toFixed(1) + ' MB,', (htmlGz.length / 1e6).toFixed(1) + ' MB gzipped');
} else {
  console.error('WARNING: no JobLifeAuto.html found next to server.js');
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/' || url === '/index.html' || url === '/JobLifeAuto.html') {
    if (!html) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Game file missing on server.'); }
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Vary': 'Accept-Encoding' };
    if (gz) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    return res.end(gz ? htmlGz : html);
  }
  if (/^\/jl_audio_\d+\.js$/.test(url)) {
    const f = path.join(__dirname, url.slice(1));
    if (fs.existsSync(f)) {
      if (!global.__jsCache) global.__jsCache = {};
      let c = global.__jsCache[url];
      if (!c) { const raw = fs.readFileSync(f); c = global.__jsCache[url] = { raw, gz: zlib.gzipSync(raw, { level: 6 }) }; }
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      const h = { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Vary': 'Accept-Encoding' };
      if (gz) h['Content-Encoding'] = 'gzip';
      res.writeHead(200, h);
      return res.end(gz ? c.gz : c.raw);
    }
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

/* ── multiplayer rooms ── */
const rooms = new Map();            // roomName -> Map(peerId -> client)
let nextId = 1;

const clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'`]/g, '').trim().slice(0, n);
const send = (ws, obj) => { if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch (e) { } } };
const publicPeer = c => ({ peer: c.id, by: c.by, name: c.name, presence: c.presence });

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024 });

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let me = null;                    // set once the client says hello

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;

    if (m.t === 'hello' && !me) {
      const roomName = clean(m.room, 24) || 'main';
      let room = rooms.get(roomName);
      if (!room) { room = new Map(); rooms.set(roomName, room); }

      const by = clean(m.by, 40) || ('u' + nextId);
      // same player reconnecting: drop their stale connection
      for (const [pid, c] of room) {
        if (c.by === by) { room.delete(pid); try { c.ws.close(); } catch (e) { } broadcast(room, { t: 'left', peer: pid }); }
      }
      if (room.size >= MAX_PEERS) { send(ws, { t: 'full' }); return ws.close(); }

      me = { id: 'p' + (nextId++), by, name: clean(m.name, 20) || 'Driver', presence: {}, room: roomName, ws };
      const others = [...room.values()].map(publicPeer);
      room.set(me.id, me);
      send(ws, { t: 'welcome', id: me.id, peers: others });
      broadcast(room, { t: 'join', peer: publicPeer(me) }, me.id);
    }
    else if (m.t === 'pres' && me) {
      me.presence = m.p;
      const room = rooms.get(me.room);
      if (room) broadcast(room, { t: 'pres', peer: me.id, p: m.p }, me.id);
    }
  });

  ws.on('close', () => {
    if (!me) return;
    const room = rooms.get(me.room);
    if (!room) return;
    if (room.get(me.id) === me) {
      room.delete(me.id);
      broadcast(room, { t: 'left', peer: me.id });
      if (!room.size) rooms.delete(me.room);
    }
  });
  ws.on('error', () => { try { ws.terminate(); } catch (e) { } });
});

function broadcast(room, obj, exceptId) {
  const data = JSON.stringify(obj);
  for (const [pid, c] of room) {
    if (pid !== exceptId && c.ws.readyState === 1) { try { c.ws.send(data); } catch (e) { } }
  }
}

/* keep connections alive through Render's proxy and clear out dead ones */
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { }
  });
}, 25000);

server.listen(PORT, '0.0.0.0', () => console.log('JobLifeAuto listening on port ' + PORT));

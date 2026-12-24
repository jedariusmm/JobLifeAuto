// JobLifeAuto multiplayer relay on Cloudflare (one Durable Object holds every room)
// Protocol (client -> server):  hello {by,name,room} | pres {p}
// Protocol (server -> client):  welcome {id,peers} | join {peer} | left {peer} | pres {peer,p} | full
const MAX_PEERS = 8;
const clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'`]/g, '').trim().slice(0, n);
const publicPeer = c => ({ peer: c.id, by: c.by, name: c.name, presence: c.presence });

export class Rooms {
  constructor() { this.rooms = new Map(); this.nextId = 1; }
  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('ok');
    const pair = new WebSocketPair(), [client, ws] = Object.values(pair);
    ws.accept(); this.serve(ws);
    return new Response(null, { status: 101, webSocket: client });
  }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) {} }
  broadcast(room, obj, except) { const d = JSON.stringify(obj); for (const [pid, c] of room) if (pid !== except) { try { c.ws.send(d); } catch (e) {} } }
  serve(ws) {
    let me = null;
    ws.addEventListener('message', ev => {
      if (typeof ev.data !== 'string' || ev.data.length > 32768) return;
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'hello' && !me) {
        const roomName = clean(m.room, 24) || 'main';
        let room = this.rooms.get(roomName); if (!room) { room = new Map(); this.rooms.set(roomName, room); }
        const by = clean(m.by, 40) || ('u' + this.nextId);
        for (const [pid, c] of [...room]) if (c.by === by) { room.delete(pid); try { c.ws.close(); } catch (e) {} this.broadcast(room, { t: 'left', peer: pid }); }
        if (room.size >= MAX_PEERS) { this.send(ws, { t: 'full' }); try { ws.close(); } catch (e) {} return; }
        me = { id: 'p' + (this.nextId++), by, name: clean(m.name, 20) || 'Driver', presence: {}, room: roomName, ws };
        const others = [...room.values()].map(publicPeer); room.set(me.id, me);
        this.send(ws, { t: 'welcome', id: me.id, peers: others });
        this.broadcast(room, { t: 'join', peer: publicPeer(me) }, me.id);
      } else if (m.t === 'pres' && me) {
        me.presence = m.p; const room = this.rooms.get(me.room);
        if (room) this.broadcast(room, { t: 'pres', peer: me.id, p: m.p }, me.id);
      }
    });
    const gone = () => { if (!me) return; const room = this.rooms.get(me.room); if (!room) return;
      if (room.get(me.id) === me) { room.delete(me.id); this.broadcast(room, { t: 'left', peer: me.id }); if (!room.size) this.rooms.delete(me.room); } me = null; };
    ws.addEventListener('close', gone); ws.addEventListener('error', gone);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') return env.ROOMS.get(env.ROOMS.idFromName('all')).fetch(req);
    return new Response('JobLifeAuto relay ok', { headers: { 'Access-Control-Allow-Origin': '*' } });
  }
};

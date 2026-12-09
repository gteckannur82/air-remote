/* Air Remote relay on Cloudflare Workers.
 *
 * One Durable Object per room code. It pairs one host (the Chrome extension) with one remote
 * (the phone), forwards WebRTC signaling so they can open a direct peer-to-peer link, and relays
 * input as a fallback when that link can't be made. Uses the WebSocket Hibernation API, so idle
 * rooms cost nothing, and an auto-response for keepalive pings so they never wake the object.
 *
 * Wire protocol: JSON text frames, plus the literal keepalive "__ping" -> "__pong".
 *   connect:  GET /ws?room=ABC123&role=host|remote&id=<random client id>  (WebSocket upgrade)
 *   server -> client: {type:'hello', role, peer}, {type:'error', code, error},
 *                     host:   {type:'remote:connected'}, {type:'peer:left', who:'remote'}
 *                     remote: {type:'host:connected'},   {type:'peer:left', who:'host'}
 *   forwarded:        remote -> host: in, signal, ping     host -> remote: host:status, signal, pong
 */

const ROOM_RE = /^[A-Z0-9]{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const STALE_MS = 30000; // a peer that hasn't pinged for this long can be replaced
const MAX_MSG = 64 * 1024;

const FORWARD = {
  remote: new Set(['in', 'signal', 'ping']),
  host: new Set(['host:status', 'signal', 'pong']),
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true, colo: request.cf && request.cf.colo });
    if (url.pathname === '/') return new Response('Air Remote relay (Cloudflare) is running.\n', { headers: { 'content-type': 'text/plain' } });
    if (url.pathname !== '/ws') return json({ error: 'not found' }, 404);

    if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected a WebSocket upgrade' }, 426);
    const room = (url.searchParams.get('room') || '').toUpperCase();
    const role = url.searchParams.get('role');
    const id = url.searchParams.get('id') || '';
    if (!ROOM_RE.test(room) || (role !== 'host' && role !== 'remote') || !ID_RE.test(id)) {
      return json({ error: 'bad room, role or id' }, 400);
    }

    // Optional origin allow-list for phones (comma-separated). The extension is always allowed.
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const origin = request.headers.get('Origin') || '';
    if (role === 'remote' && allowed.length && !allowed.includes(origin) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return json({ error: 'origin not allowed' }, 403);
    }

    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    return stub.fetch(request);
  },
};

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Keepalive pings are answered by the runtime without waking the object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('__ping', '__pong'));
  }

  open(role, except) {
    return this.ctx.getWebSockets(role).filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  isStale(ws) {
    const a = ws.deserializeAttachment() || {};
    const last = Math.max(a.since || 0, (this.ctx.getWebSocketAutoResponseTimestamp(ws) || new Date(0)).getTime());
    return Date.now() - last > STALE_MS;
  }

  send(ws, obj) {
    try { ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (_) { /* closed */ }
  }

  reject(ws, code, error) {
    const a = ws.deserializeAttachment() || {};
    a.replaced = true; // never announce a rejected socket as a peer leaving
    ws.serializeAttachment(a);
    this.send(ws, { type: 'error', code, error });
    try { ws.close(4000, code); } catch (_) { /* ignore */ }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get('role');
    const id = url.searchParams.get('id');
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, id, since: Date.now() });

    const other = role === 'host' ? 'remote' : 'host';

    // Same client reconnecting (e.g. after a network blip) replaces its old socket.
    // A different client may take over only if the current one has gone quiet.
    for (const ws of this.open(role, server)) {
      const a = ws.deserializeAttachment() || {};
      if (a.id === id || this.isStale(ws)) {
        a.replaced = true;
        ws.serializeAttachment(a);
        try { ws.close(4001, 'replaced'); } catch (_) { /* ignore */ }
      } else {
        this.reject(server, role === 'host' ? 'room-taken' : 'room-busy',
          role === 'host' ? 'This room code is in use.' : 'Another phone is already connected to this room.');
        return new Response(null, { status: 101, webSocket: client });
      }
    }

    const peers = this.open(other);
    if (role === 'remote' && peers.length === 0) {
      this.reject(server, 'no-room', 'Room not found. Press Start remote in the extension and check the code.');
      return new Response(null, { status: 101, webSocket: client });
    }

    this.send(server, { type: 'hello', role, peer: peers.length > 0 });
    for (const p of peers) this.send(p, { type: role === 'remote' ? 'remote:connected' : 'host:connected' });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MSG) return;
    const a = ws.deserializeAttachment() || {};
    let type;
    try { type = JSON.parse(message).type; } catch (_) { return; }
    if (!FORWARD[a.role] || !FORWARD[a.role].has(type)) return;
    const other = a.role === 'host' ? 'remote' : 'host';
    for (const p of this.open(other)) this.send(p, message);
  }

  async webSocketClose(ws, code) {
    this.left(ws);
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch (_) { /* already closed */ }
  }

  async webSocketError(ws) {
    this.left(ws);
  }

  left(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.replaced || !a.role) return;
    a.replaced = true; // only announce once
    ws.serializeAttachment(a);
    if (this.open(a.role, ws).length) return; // a newer socket for this role is already here
    const other = a.role === 'host' ? 'remote' : 'host';
    for (const p of this.open(other)) this.send(p, { type: 'peer:left', who: a.role });
  }
}

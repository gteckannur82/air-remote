// Air Remote relay: pairs one phone (remote) with one Chrome extension (host) per room
// and forwards input events from the phone to the host only.
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

// Comma-separated list of extra allowed origins, e.g. "https://air-remote.vercel.app"
const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/$/, ''))
  .filter(Boolean);

function originAllowed(origin) {
  if (!origin) return true; // service workers / native clients may omit Origin
  if (origin.startsWith('chrome-extension://')) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/.test(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin) && extraOrigins.length === 0) return true;
  return extraOrigins.includes(origin);
}

const app = express();
app.get('/', (_req, res) => res.type('text').send('Air Remote relay is running.'));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: (origin, cb) => cb(null, originAllowed(origin)),
    methods: ['GET', 'POST'],
  },
  pingInterval: 10000,
  pingTimeout: 8000,
});

/** room code -> { host: socketId, remote: socketId|null, created: number } */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

function newCode() {
  for (;;) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) code += CODE_CHARS[bytes[i] % CODE_CHARS.length];
    if (!rooms.has(code)) return code;
  }
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

io.on('connection', (socket) => {
  socket.data.role = null;
  socket.data.room = null;

  // Extension asks for a room. If it reconnects with a previous code that is free, reuse it.
  socket.on('host:create', (opts, ack) => {
    if (typeof opts === 'function') { ack = opts; opts = {}; }
    if (typeof ack !== 'function') return;
    leave(socket);
    let code = opts && typeof opts.room === 'string' ? opts.room.toUpperCase() : null;
    if (!code || !/^[A-Z0-9]{6}$/.test(code) || rooms.has(code)) code = newCode();
    rooms.set(code, { host: socket.id, remote: null, created: Date.now() });
    socket.data.role = 'host';
    socket.data.room = code;
    socket.join(code);
    log('room created', code);
    ack({ ok: true, room: code });
  });

  // Phone joins a room by code.
  socket.on('remote:join', (opts, ack) => {
    if (typeof ack !== 'function') return;
    const code = String((opts && opts.room) || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return ack({ ok: false, error: 'Room not found. Check the code shown in the extension.' });
    if (room.remote && room.remote !== socket.id && io.sockets.sockets.get(room.remote)) {
      return ack({ ok: false, error: 'Another phone is already connected to this room.' });
    }
    leave(socket);
    room.remote = socket.id;
    socket.data.role = 'remote';
    socket.data.room = code;
    socket.join(code);
    io.to(room.host).emit('remote:connected', { ua: String(socket.handshake.headers['user-agent'] || '').slice(0, 160) });
    log('remote joined', code);
    ack({ ok: true, room: code });
  });

  // Input from phone -> host only. Pointer moves are volatile so a slow link never queues them up.
  socket.on('in', (msg) => {
    if (socket.data.role !== 'remote' || !msg || typeof msg !== 'object') return;
    const room = rooms.get(socket.data.room);
    if (!room || room.remote !== socket.id) return;
    const target = io.to(room.host);
    if (msg.t === 'move' || msg.t === 'scroll') target.volatile.emit('in', msg);
    else target.emit('in', msg);
  });

  // Status from host -> phone only.
  socket.on('host:status', (status) => {
    if (socket.data.role !== 'host') return;
    const room = rooms.get(socket.data.room);
    if (room && room.remote) io.to(room.remote).emit('host:status', status);
  });

  socket.on('host:close', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

function leave(socket) {
  const code = socket.data.room;
  if (!code) return;
  const room = rooms.get(code);
  socket.leave(code);
  if (room) {
    if (socket.data.role === 'host' && room.host === socket.id) {
      if (room.remote) io.to(room.remote).emit('peer:left', { who: 'host' });
      rooms.delete(code);
      log('room closed', code);
    } else if (socket.data.role === 'remote' && room.remote === socket.id) {
      room.remote = null;
      io.to(room.host).emit('peer:left', { who: 'remote' });
      log('remote left', code);
    }
  }
  socket.data.room = null;
  socket.data.role = null;
}

// Drop rooms whose host socket vanished without a clean disconnect.
setInterval(() => {
  for (const [code, room] of rooms) {
    if (!io.sockets.sockets.get(room.host)) rooms.delete(code);
  }
}, 60000).unref();

server.listen(PORT, () => log(`Air Remote relay listening on :${PORT}`));

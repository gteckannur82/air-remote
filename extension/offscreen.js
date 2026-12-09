/* Air Remote network layer (offscreen document).
 * MV3 service workers can't use WebRTC, so this page owns the relay WebSocket and the
 * peer-to-peer data channels, and hands input to the service worker over a long-lived port.
 */
const ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

let port = null;
let cfg = null;            // {relayUrl, room, hostId}
let ws = null;
let joined = false;
let phone = false;
let error = null;
let backoff = 500;
let reconnectTimer = null;
let keepaliveTimer = null;
let pc = null, dcFast = null, dcCtl = null, pendingIce = [];
let peerAttempts = 0;
let retryTimer = null;

// ------------------------------------------------------------------ port to the service worker
function connectPort() {
  port = chrome.runtime.connect({ name: 'net' });
  port.onMessage.addListener(onCommand);
  port.onDisconnect.addListener(() => { port = null; setTimeout(connectPort, 100); });
  emitState();
}
function post(msg) { if (port) try { port.postMessage(msg); } catch (_) { /* reconnecting */ } }
// Port traffic keeps the service worker alive while the remote is in use.
setInterval(() => { if (cfg) post({ ev: 'heartbeat' }); }, 20000);

const directOpen = () => !!(dcCtl && dcCtl.readyState === 'open');
function emitState() {
  post({
    ev: 'state',
    state: {
      room: cfg && cfg.room, joined, phone, error,
      link: directOpen() ? 'direct' : joined && phone ? 'relay' : 'none',
    },
  });
}

function onCommand(msg) {
  switch (msg && msg.cmd) {
    case 'start':
      if (cfg && ws && cfg.room === msg.room && cfg.relayUrl === msg.relayUrl && ws.readyState <= WebSocket.OPEN) { emitState(); return; }
      stopAll();
      cfg = { relayUrl: msg.relayUrl, room: msg.room, hostId: msg.hostId };
      error = null;
      openSocket();
      break;
    case 'stop':
      stopAll();
      cfg = null;
      emitState();
      break;
    case 'send': // e.g. host:status -> phone, over the fastest path
      sendToPhone(msg.obj);
      break;
    case 'state':
      emitState();
      break;
  }
}

function sendToPhone(obj) {
  const s = JSON.stringify(obj);
  if (directOpen()) dcCtl.send(s);
  else if (ws && ws.readyState === WebSocket.OPEN) ws.send(s);
}

// ------------------------------------------------------------------ relay WebSocket
function openSocket() {
  clearTimeout(reconnectTimer);
  if (!cfg) return;
  const base = cfg.relayUrl.replace(/\/$/, '').replace(/^http/, 'ws');
  const sock = new WebSocket(`${base}/ws?room=${cfg.room}&role=host&id=${encodeURIComponent(cfg.hostId)}`);
  ws = sock;

  sock.onopen = () => {
    backoff = 500;
    clearInterval(keepaliveTimer);
    keepaliveTimer = setInterval(() => { if (sock.readyState === WebSocket.OPEN) sock.send('__ping'); }, 10000);
  };
  sock.onmessage = (e) => {
    if (ws !== sock || e.data === '__pong') return;
    let m; try { m = JSON.parse(e.data); } catch (_) { return; }
    onRelay(m);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    joined = false;
    clearInterval(keepaliveTimer);
    if (!cfg) return;
    if (!directOpen()) phone = false;
    if (!error) error = backoff >= 4000 ? `Can't reach the relay at ${cfg.relayUrl}` : null;
    emitState();
    reconnectTimer = setTimeout(openSocket, backoff);
    backoff = Math.min(backoff * 2, 5000);
  };
}

function onRelay(m) {
  switch (m.type) {
    case 'hello':
      joined = true; error = null;
      phone = !!m.peer;
      if (phone && !peerHealthy()) startPeer();
      emitState();
      break;
    case 'error':
      if (m.code === 'room-taken') { post({ ev: 'room-taken' }); stopAll(); }
      else { error = m.error || m.code; emitState(); }
      break;
    case 'remote:connected':
      phone = true;
      peerAttempts = 0;
      if (!peerHealthy()) startPeer();
      emitState();
      break;
    case 'peer:left':
      if (m.who === 'remote') { phone = false; closePeer(); emitState(); }
      break;
    case 'in':
      if (m.m) post({ ev: 'in', m: m.m });
      break;
    case 'ping':
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong', ts: m.ts }));
      break;
    case 'signal':
      onSignal(m.data || {}).catch((e) => console.warn('signal failed', e));
      break;
  }
}

// ------------------------------------------------------------------ WebRTC (this side offers)
function peerHealthy() {
  return pc && (pc.connectionState === 'connected' || pc.connectionState === 'connecting' || pc.connectionState === 'new') && dcCtl && dcCtl.readyState !== 'closed';
}

async function startPeer() {
  closePeer();
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  peerAttempts++;
  const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  pc = peer;
  dcFast = peer.createDataChannel('fast', { ordered: false, maxRetransmits: 0 });
  dcCtl = peer.createDataChannel('ctl', { ordered: true });
  for (const ch of [dcFast, dcCtl]) {
    ch.onmessage = onPeerData;
    ch.onopen = () => { if (pc === peer) emitState(); };
    ch.onclose = () => { if (pc === peer) emitState(); };
  }
  peer.onicecandidate = (e) => {
    if (e.candidate && pc === peer && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate } }));
  };
  peer.onconnectionstatechange = () => {
    if (pc !== peer) return;
    emitState();
    if (peer.connectionState === 'failed') {
      // Keep using the relay meanwhile; try a fresh direct link a couple more times.
      clearTimeout(retryTimer);
      if (phone && peerAttempts < 3) retryTimer = setTimeout(() => { if (phone && pc === peer) startPeer(); }, 3000);
    }
  };
  await peer.setLocalDescription(await peer.createOffer());
  ws.send(JSON.stringify({ type: 'signal', data: { sdp: peer.localDescription } }));
}

async function onSignal(data) {
  if (!pc) return;
  if (data.sdp && data.sdp.type === 'answer') {
    await pc.setRemoteDescription(data.sdp);
    for (const c of pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {});
  } else if (data.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pendingIce.push(data.candidate);
  }
}

function onPeerData(e) {
  let m; try { m = JSON.parse(e.data); } catch (_) { return; }
  if (m.t === 'ping') { if (directOpen()) dcCtl.send(JSON.stringify({ type: 'pong', ts: m.ts })); return; }
  post({ ev: 'in', m });
}

function closePeer() {
  clearTimeout(retryTimer);
  const old = pc;
  pc = null; dcFast = null; dcCtl = null; pendingIce = [];
  if (old) try { old.close(); } catch (_) { /* ignore */ }
}

function stopAll() {
  clearTimeout(reconnectTimer);
  clearInterval(keepaliveTimer);
  closePeer();
  if (ws) { const s = ws; ws = null; try { s.close(1000); } catch (_) { /* ignore */ } }
  joined = false; phone = false;
}

connectPort();

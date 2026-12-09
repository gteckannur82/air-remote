/* Direct phone link for web pages (no extension needed).
 * The page itself is the "host": it opens the relay WebSocket, offers a WebRTC link to the phone,
 * and receives the phone's input messages ({t:'key'|'move'|'click'|'press'|'scroll'|...}).
 * Same protocol as extension/offscreen.js, so the normal Air Remote phone page works unchanged.
 */
const ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function randomCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
}
function randomId() {
  return 'g' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {{relayUrl:string, title?:string, onInput:(m:object)=>void, onState:(s:object)=>void}} opts
 */
export function createRemoteHost({ relayUrl, title = document.title, onInput, onState }) {
  let room = null, hostId = null;
  let ws = null, joined = false, phone = false, error = null, active = false;
  let backoff = 500, reconnectTimer = null, keepaliveTimer = null;
  let pc = null, dcFast = null, dcCtl = null, pendingIce = [], peerAttempts = 0, retryTimer = null;

  const directOpen = () => !!(dcCtl && dcCtl.readyState === 'open');
  const state = () => ({
    active, room, joined, phone, error,
    link: directOpen() ? 'direct' : joined && phone ? 'relay' : 'none',
  });
  const emit = () => onState && onState(state());

  function sendToPhone(obj) {
    const s = JSON.stringify(obj);
    if (directOpen()) dcCtl.send(s);
    else if (ws && ws.readyState === WebSocket.OPEN) ws.send(s);
  }
  const sendStatus = () => sendToPhone({ type: 'host:status', title, url: location.href });

  // ---------------------------------------------------------------- relay
  function openSocket() {
    clearTimeout(reconnectTimer);
    if (!active) return;
    const base = relayUrl.replace(/\/$/, '').replace(/^http/, 'ws');
    const sock = new WebSocket(`${base}/ws?room=${room}&role=host&id=${encodeURIComponent(hostId)}`);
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
      if (!active) return;
      if (!directOpen()) phone = false;
      if (backoff >= 4000) error = "Can't reach the Air Remote relay. Check your connection.";
      emit();
      reconnectTimer = setTimeout(openSocket, backoff);
      backoff = Math.min(backoff * 2, 5000);
    };
  }

  function onRelay(m) {
    switch (m.type) {
      case 'hello':
        joined = true; error = null;
        phone = !!m.peer;
        if (phone) { sendStatus(); if (!peerHealthy()) startPeer(); }
        emit();
        break;
      case 'error':
        if (m.code === 'room-taken') { newRoom(); }
        else { error = m.error || m.code; emit(); }
        break;
      case 'remote:connected':
        phone = true; peerAttempts = 0;
        sendStatus();
        if (!peerHealthy()) startPeer();
        emit();
        break;
      case 'peer:left':
        if (m.who === 'remote') { phone = false; closePeer(); emit(); }
        break;
      case 'in':
        if (m.m) onInput(m.m);
        break;
      case 'ping':
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong', ts: m.ts }));
        break;
      case 'signal':
        onSignal(m.data || {}).catch((e) => console.warn('signal failed', e));
        break;
    }
  }

  // ---------------------------------------------------------------- WebRTC (this side offers)
  function peerHealthy() {
    return pc && ['new', 'connecting', 'connected'].includes(pc.connectionState) && dcCtl && dcCtl.readyState !== 'closed';
  }
  async function startPeer() {
    closePeer();
    if (!ws || ws.readyState !== WebSocket.OPEN || typeof RTCPeerConnection === 'undefined') return;
    peerAttempts++;
    const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pc = peer;
    dcFast = peer.createDataChannel('fast', { ordered: false, maxRetransmits: 0 });
    dcCtl = peer.createDataChannel('ctl', { ordered: true });
    for (const ch of [dcFast, dcCtl]) {
      ch.onmessage = onPeerData;
      ch.onopen = () => { if (pc === peer) { emit(); if (ch === dcCtl) sendStatus(); } };
      ch.onclose = () => { if (pc === peer) emit(); };
    }
    peer.onicecandidate = (e) => {
      if (e.candidate && pc === peer && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate } }));
    };
    peer.onconnectionstatechange = () => {
      if (pc !== peer) return;
      emit();
      if (peer.connectionState === 'failed') {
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
    onInput(m);
  }
  function closePeer() {
    clearTimeout(retryTimer);
    const old = pc;
    pc = null; dcFast = null; dcCtl = null; pendingIce = [];
    if (old) try { old.close(); } catch (_) { /* ignore */ }
  }

  // ---------------------------------------------------------------- lifecycle
  function closeSocket() {
    clearTimeout(reconnectTimer);
    clearInterval(keepaliveTimer);
    if (ws) { const s = ws; ws = null; try { s.close(1000); } catch (_) { /* ignore */ } }
    joined = false;
  }
  function saveRoom() {
    try { sessionStorage.setItem('airRemote.gameHost', JSON.stringify({ room, hostId })); } catch (_) { /* ignore */ }
  }
  function newRoom() {
    closePeer(); closeSocket();
    room = randomCode(); hostId = randomId(); phone = false;
    saveRoom(); emit(); openSocket();
  }

  return {
    get state() { return state(); },
    /** Send a message to the phone over the fastest open path. */
    send: sendToPhone,
    /** Start hosting. Reuses this tab's room after a reload so a connected phone reconnects by itself. */
    start() {
      if (active) { emit(); return; }
      active = true; error = null; backoff = 500;
      let saved = null;
      try { saved = JSON.parse(sessionStorage.getItem('airRemote.gameHost') || 'null'); } catch (_) { /* ignore */ }
      if (saved && /^[A-Z0-9]{6}$/.test(saved.room || '') && saved.hostId) ({ room, hostId } = saved);
      else { room = randomCode(); hostId = randomId(); saveRoom(); }
      emit();
      openSocket();
    },
    stop() {
      active = false;
      closePeer(); closeSocket();
      phone = false; error = null;
      try { sessionStorage.removeItem('airRemote.gameHost'); } catch (_) { /* ignore */ }
      emit();
    },
    wasActive() {
      try { return !!sessionStorage.getItem('airRemote.gameHost'); } catch (_) { return false; }
    },
  };
}

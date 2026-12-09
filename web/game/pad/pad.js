/* Air Highway wheel controller.
 * Joins the game's room on the Air Remote relay as the "remote", takes the game's direct WebRTC
 * link when it can, and sends game-specific input:
 *   {t:'hello', kind:'wheel'}            sent once on connect
 *   {t:'steer', v:-1..1}                  analog steering (lossy channel)
 *   {t:'pedal', g, b, n}                  gas / brake / nitro held (reliable)
 *   {t:'cmd', c:'start'|'pause'}          start, resume, drive again / pause
 * The game sends back {type:'host:status', hud:{...}} and {type:'host:status', ev:'nearmiss'|'crash'}.
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  const params = new URLSearchParams(location.search);
  const RELAY = (params.get('relay') || (window.AIR_REMOTE_CONFIG || {}).RELAY_URL || 'https://air-remote-relay.gteckannur82.workers.dev')
    .replace(/\/$/, '').replace(/^http/, 'ws');
  const vibrate = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch (_) { /* ignore */ } };

  // ---------------------------------------------------------------- settings
  const S = { steer: 'tilt', lock: 35, invert: false };
  try { Object.assign(S, JSON.parse(localStorage.getItem('airhighway.wheel') || '{}')); } catch (_) { /* ignore */ }
  const save = () => { try { localStorage.setItem('airhighway.wheel', JSON.stringify(S)); } catch (_) { /* ignore */ } };

  // ---------------------------------------------------------------- connection
  const clientId = (() => {
    try {
      let id = sessionStorage.getItem('airhighway.wheelId');
      if (!id) { id = 'w' + Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('airhighway.wheelId', id); }
      return id;
    } catch (_) { return 'w' + Math.random().toString(36).slice(2); }
  })();
  let room = null, ws = null, joined = false, hostHere = false, closed = true;
  let backoff = 500, reconnectTimer = null, keepaliveTimer = null, pingTimer = null;
  let pc = null, dcFast = null, dcCtl = null, pendingIce = [], rtt = null;

  const directOpen = () => !!(dcCtl && dcCtl.readyState === 'open');
  const relayOpen = () => !!(ws && ws.readyState === WebSocket.OPEN && joined && hostHere);
  const linked = () => directOpen() || relayOpen();
  const wsSend = (o) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };

  function send(msg, lossy) {
    const s = JSON.stringify(msg);
    if (lossy && dcFast && dcFast.readyState === 'open') dcFast.send(s);
    else if (directOpen()) dcCtl.send(s);
    else if (relayOpen()) wsSend(msg.t === 'ping' ? { type: 'ping', ts: msg.ts } : { type: 'in', m: msg });
  }

  function connect(code) {
    room = code; closed = false; backoff = 500;
    show('ctrl');
    hud = null; renderOverlay();
    openSocket();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (linked()) send({ t: 'ping', ts: Math.round(performance.now()) }); else { rtt = null; renderLink(); } }, 2000);
  }

  function openSocket() {
    clearTimeout(reconnectTimer);
    const sock = new WebSocket(`${RELAY}/ws?room=${encodeURIComponent(room)}&role=remote&id=${encodeURIComponent(clientId)}`);
    ws = sock;
    sock.onopen = () => {
      backoff = 500;
      clearInterval(keepaliveTimer);
      keepaliveTimer = setInterval(() => { if (sock.readyState === WebSocket.OPEN) sock.send('__ping'); }, 10000);
    };
    sock.onmessage = (e) => {
      if (ws !== sock || e.data === '__pong') return;
      let m; try { m = JSON.parse(e.data); } catch (_) { return; }
      onMessage(m);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      joined = false;
      clearInterval(keepaliveTimer);
      if (closed) return;
      if (!directOpen()) releaseAll();
      renderLink(); renderOverlay();
      reconnectTimer = setTimeout(openSocket, backoff);
      backoff = Math.min(backoff * 2, 5000);
    };
  }

  function onMessage(m) {
    switch (m.type) {
      case 'hello':
        joined = true; hostHere = !!m.peer;
        if (hostHere) greet();
        renderLink(); renderOverlay();
        break;
      case 'error':
        if (m.code === 'no-room' || m.code === 'room-busy') {
          leave();
          joinError(m.code === 'no-room'
            ? "That game isn't waiting for a phone. In the game, press Connect phone and scan the new code."
            : 'Another phone is already driving this game.');
        }
        break;
      case 'host:connected':
        hostHere = true; greet(); renderLink(); renderOverlay();
        break;
      case 'peer:left':
        if (m.who === 'host') { hostHere = false; closePeer(); releaseAll(); hud = null; renderLink(); renderOverlay(); }
        break;
      case 'host:status':
        if (m.hud) onHud(m.hud);
        if (m.ev) onEvent(m);
        break;
      case 'pong':
        if (typeof m.ts === 'number') { rtt = Math.max(0, Math.round(performance.now() - m.ts)); renderLink(); }
        break;
      case 'signal':
        onSignal(m.data || {}).catch((err) => console.warn('signal failed', err));
        break;
    }
  }
  function greet() { send({ t: 'hello', kind: 'wheel' }); sendPedals(); }

  async function onSignal(data) {
    if (data.sdp && data.sdp.type === 'offer') {
      closePeer();
      if (typeof RTCPeerConnection === 'undefined') return;
      const peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      pc = peer;
      peer.onicecandidate = (e) => { if (e.candidate && pc === peer) wsSend({ type: 'signal', data: { candidate: e.candidate } }); };
      peer.ondatachannel = (e) => {
        const ch = e.channel;
        if (ch.label === 'fast') dcFast = ch;
        else if (ch.label === 'ctl') dcCtl = ch;
        ch.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch (_) { return; } onMessage(m); };
        ch.onopen = () => { rtt = null; renderLink(); if (ch.label === 'ctl') { greet(); send({ t: 'ping', ts: Math.round(performance.now()) }); } };
        ch.onclose = () => { if (pc === peer) { renderLink(); if (!linked()) releaseAll(); } };
      };
      peer.onconnectionstatechange = () => { if (pc === peer) renderLink(); };
      await peer.setRemoteDescription(data.sdp);
      for (const c of pendingIce.splice(0)) await peer.addIceCandidate(c).catch(() => {});
      await peer.setLocalDescription(await peer.createAnswer());
      wsSend({ type: 'signal', data: { sdp: peer.localDescription } });
    } else if (data.candidate) {
      if (pc && pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else pendingIce.push(data.candidate);
    }
  }
  function closePeer() {
    const old = pc;
    pc = null; dcFast = null; dcCtl = null; pendingIce = [];
    if (old) try { old.close(); } catch (_) { /* ignore */ }
  }
  function leave() {
    closed = true;
    releaseAll();
    clearTimeout(reconnectTimer); clearInterval(keepaliveTimer); clearInterval(pingTimer);
    closePeer();
    if (ws) { const s = ws; ws = null; try { s.close(); } catch (_) { /* ignore */ } }
    joined = false; hostHere = false; hud = null;
    renderLink();
  }

  // ---------------------------------------------------------------- screens
  function show(id) { document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id)); }
  function joinError(text) { show('join'); $('joinMsg').textContent = text; $('joinMsg').className = 'msg err'; }
  function renderLink() {
    const el = $('link');
    if (!linked()) { el.textContent = ''; el.className = 'link'; return; }
    const d = directOpen();
    el.textContent = (d ? '⚡ Direct' : '☁ Relay') + (rtt != null ? ` · ${rtt} ms` : '');
    el.className = 'link ' + (d ? 'direct' : 'relay');
  }

  const codeInput = $('code');
  if (params.get('room')) codeInput.value = params.get('room').toUpperCase().slice(0, 6);
  codeInput.addEventListener('input', () => { codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('go').click(); });

  $('go').addEventListener('click', async () => {
    const code = codeInput.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { joinError('Type the 6-character code shown in the game.'); return; }
    $('joinMsg').textContent = '';
    // iOS asks for motion access, and only from a tap.
    try {
      if (window.DeviceMotionEvent && typeof DeviceMotionEvent.requestPermission === 'function') {
        const r = await DeviceMotionEvent.requestPermission();
        if (r !== 'granted') { S.steer = 'touch'; applySettings(true); }
      }
    } catch (_) { /* not iOS, or already decided */ }
    // Android: go fullscreen and lock to landscape so the wheel fills the screen.
    try {
      if (document.documentElement.requestFullscreen && matchMedia('(pointer: coarse)').matches) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
        if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape').catch(() => {});
      }
    } catch (_) { /* not allowed here */ }
    wakeLock();
    connect(code);
    checkSensors();
    recenter(true);
  });

  let lock = null;
  async function wakeLock() {
    try { if ('wakeLock' in navigator && !lock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } } catch (_) { /* ignore */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { releaseAll(); steerTarget = 0; pushSteer(true); }
    else if (!closed) wakeLock();
  });

  // ---------------------------------------------------------------- pedals (multi-touch)
  const pedals = { g: $('gas'), b: $('brake'), n: $('nitro') };
  const held = { g: new Set(), b: new Set(), n: new Set() };
  function sendPedals() { send({ t: 'pedal', g: held.g.size > 0, b: held.b.size > 0, n: held.n.size > 0 }); }
  for (const [k, el] of Object.entries(pedals)) {
    const down = (e) => {
      e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      const was = held[k].size > 0;
      held[k].add(e.pointerId);
      el.classList.add('down');
      if (!was) { vibrate(k === 'n' ? 18 : 8); sendPedals(); }
    };
    const up = (e) => {
      if (!held[k].delete(e.pointerId)) return;
      if (held[k].size === 0) { el.classList.remove('down'); sendPedals(); }
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  function releaseAll() {
    let any = false;
    for (const k of Object.keys(held)) { if (held[k].size) any = true; held[k].clear(); pedals[k].classList.remove('down'); }
    if (any) sendPedals();
  }
  // Re-send pedal state now and then, in case the game reloaded.
  setInterval(() => { if (linked()) sendPedals(); }, 1500);

  // ---------------------------------------------------------------- steering
  let steerTarget = 0, steer = 0, lastSent = 9, lastSentAt = 0;
  let center = null, lastAngle = null, motionSeen = false, flat = false;
  const wheelEl = $('wheel'), dotEl = $('steerDot'), hintEl = $('hint');

  function angleNow() { return lastAngle; }
  function recenter(auto) {
    const a = angleNow();
    if (a == null) { center = null; return; }
    // Holding the phone level sideways reads about ±90°: snap to it so "level" always means straight.
    if (Math.abs(a - 90) < 30) center = 90;
    else if (Math.abs(a + 90) < 30) center = -90;
    else center = a;
    if (!auto) { vibrate(15); hint('Centered', false); }
  }

  addEventListener('devicemotion', (e) => {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null || g.y == null) return;
    motionSeen = true;
    const mag = Math.hypot(g.x, g.y);
    flat = mag < 2.5;
    if (flat) return; // phone lying flat: no reliable wheel angle, keep the last one
    lastAngle = Math.atan2(g.x, g.y) * 180 / Math.PI;
    if (center == null) recenter(true);
    if (S.steer !== 'tilt') return;
    let d = lastAngle - center;
    d = ((d + 540) % 360) - 180;
    // Turning the phone clockwise (like a wheel to the right) lowers this angle.
    let deg = -d * (S.invert ? -1 : 1);
    deg = Math.sign(deg) * Math.max(0, Math.abs(deg) - 1.5); // small dead zone
    steerTarget = Math.max(-1, Math.min(1, deg / S.lock));
  });

  // Touch steering: drag sideways on the wheel; it springs back when released.
  const wrap = $('wheelWrap');
  let drag = null;
  wrap.addEventListener('pointerdown', (e) => {
    if (S.steer !== 'touch') return;
    e.preventDefault();
    try { wrap.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    drag = { id: e.pointerId, x: e.clientX, w: wrap.getBoundingClientRect().width };
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    steerTarget = Math.max(-1, Math.min(1, (e.clientX - drag.x) / (drag.w * 0.45)));
  });
  const endDrag = (e) => { if (drag && e.pointerId === drag.id) { drag = null; steerTarget = 0; } };
  wrap.addEventListener('pointerup', endDrag);
  wrap.addEventListener('pointercancel', endDrag);

  function pushSteer(force) {
    const now = performance.now();
    const gap = directOpen() ? 16 : 50; // fewer messages through the relay
    if (!force && now - lastSentAt < gap) return;
    if (!force && Math.abs(steer - lastSent) < 0.01 && now - lastSentAt < 250) return;
    lastSent = steer; lastSentAt = now;
    if (linked()) send({ t: 'steer', v: Math.round(steer * 1000) / 1000 }, true);
  }

  let hintTimer = null;
  function hint(text, warn) {
    hintEl.textContent = text; hintEl.className = 'hint' + (warn ? ' warn' : '');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hintEl.className = 'hint'; hintEl.textContent = S.steer === 'tilt' ? 'Turn the phone like a wheel' : 'Drag the wheel to steer'; }, 1500);
  }

  let lastFrame = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, (now - lastFrame) / 1000); lastFrame = now;
    steer += (steerTarget - steer) * Math.min(1, dt * (S.steer === 'tilt' ? 22 : 16));
    if (Math.abs(steer) < 0.002) steer = 0;
    wheelEl.style.transform = `rotate(${(steer * 100).toFixed(1)}deg)`;
    dotEl.style.left = `${50 + steer * 48}%`;
    pushSteer(false);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // No motion data shortly after connecting (desktop, or sensors blocked): switch to touch steering.
  function checkSensors() {
    setTimeout(() => {
      if (!motionSeen && S.steer === 'tilt' && !closed) { S.steer = 'touch'; applySettings(true); hint('No motion sensor: drag the wheel to steer', true); }
    }, 3000);
  }
  setInterval(() => { if (S.steer === 'tilt' && flat && !closed) hint('Lift the phone up like a steering wheel', true); }, 1200);

  // ---------------------------------------------------------------- game state from the PC
  let hud = null;
  const ov = { box: $('overlay'), kicker: $('ovKicker'), title: $('ovTitle'), sub: $('ovSub'), btn: $('ovBtn') };
  const ringFill = $('ringFill');

  function onHud(h) {
    const prevMode = hud && hud.m;
    hud = h;
    $('speed').textContent = Math.round(h.s || 0);
    $('score').textContent = Math.floor(h.sc || 0).toLocaleString();
    $('x2').hidden = !h.x2;
    const n = Math.max(0, Math.min(1, h.n == null ? 1 : h.n));
    ringFill.style.strokeDashoffset = String(100 - n * 100);
    $('nitroFill').style.transform = `scaleY(${n})`;
    pedals.n.classList.toggle('empty', n < 0.03);
    if (h.m !== prevMode) {
      renderOverlay();
      if (h.m === 'play' && S.steer === 'tilt' && prevMode !== 'paused') recenter(true);
    }
  }

  function renderOverlay() {
    const set = (kicker, title, sub, btn) => {
      ov.box.hidden = false;
      ov.kicker.textContent = kicker; ov.title.textContent = title; ov.sub.textContent = sub || '';
      ov.btn.hidden = !btn; if (btn) ov.btn.textContent = btn;
    };
    if (!linked()) {
      set('Connecting', joined && !hostHere ? 'Game not open' : 'Finding the game…',
        joined && !hostHere ? 'Keep Air Highway open on your computer. This wheel reconnects by itself.' : `Game code ${room || ''}`);
      return;
    }
    const m = hud && hud.m;
    if (!m || m === 'loading') set('Connected', 'Loading the highway…', 'One moment');
    else if (m === 'start') set('Ready', 'Grip the wheel', 'Hold the phone level, then start.', 'Start');
    else if (m === 'paused') set('Paused', 'Take a breather', '', 'Resume');
    else if (m === 'crashed') set('Ouch', 'CRASH!', '');
    else if (m === 'over') set(hud.nb ? '★ New best!' : 'Crashed', Math.floor(hud.sc || 0).toLocaleString(),
      `${Math.floor(hud.d || 0).toLocaleString()} m · ${hud.nm || 0} near misses · best ${Math.floor(hud.b || 0).toLocaleString()}`, 'Drive again');
    else ov.box.hidden = true;
  }

  function onEvent(m) {
    if (m.ev === 'nearmiss') {
      vibrate(25);
      flash('gold');
      toast(`NEAR MISS +${m.bonus || 100}`);
    } else if (m.ev === 'crash') {
      vibrate([90, 40, 160]);
      flash('red');
      releaseAll();
    }
  }
  function flash(cls) { const f = $('flash'); f.className = 'flash'; void f.offsetWidth; f.className = 'flash ' + cls; }
  function toast(text) { const t = $('toast'); t.textContent = text; t.className = 'toast'; void t.offsetWidth; t.className = 'toast show'; }

  ov.btn.addEventListener('click', () => { vibrate(15); if (S.steer === 'tilt') recenter(true); send({ t: 'cmd', c: 'start' }); });
  $('pauseBtn').addEventListener('click', () => {
    vibrate(10);
    send({ t: 'cmd', c: hud && hud.m === 'play' ? 'pause' : 'start' });
  });

  // ---------------------------------------------------------------- settings sheet
  const sheet = $('sheet');
  function applySettings(noSave) {
    document.querySelectorAll('[data-steer]').forEach((b) => b.classList.toggle('on', b.dataset.steer === S.steer));
    $('lock').value = S.lock; $('lockOut').textContent = `${S.lock}°`;
    $('invert').checked = !!S.invert;
    $('recenter').disabled = S.steer !== 'tilt';
    steerTarget = 0;
    hint(S.steer === 'tilt' ? 'Turn the phone like a wheel' : 'Drag the wheel to steer', false);
    if (!noSave) save();
  }
  document.querySelectorAll('[data-steer]').forEach((b) => b.addEventListener('click', () => { S.steer = b.dataset.steer; applySettings(); }));
  $('lock').addEventListener('input', (e) => { S.lock = Number(e.target.value); $('lockOut').textContent = `${S.lock}°`; save(); });
  $('invert').addEventListener('change', (e) => { S.invert = e.target.checked; save(); });
  $('recenter').addEventListener('click', () => recenter(false));
  $('setBtn').addEventListener('click', () => {
    sheet.hidden = false;
    if (hud && hud.m === 'play') send({ t: 'cmd', c: 'pause' });
  });
  $('sheetClose').addEventListener('click', () => { sheet.hidden = true; });
  $('leave').addEventListener('click', () => { sheet.hidden = true; leave(); show('join'); });
  applySettings(true);
})();

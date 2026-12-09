/* Air Remote phone controller.
 * Sends input over Socket.IO to the relay, which forwards it to the Chrome extension.
 * Messages (all {t:...}):
 *   move {dx,dy} · scroll {dx,dy} · click {b:'left'|'right', s:'down'|'up'}
 *   key {k:<KeyboardEvent.code>, s:'down'|'up'} · press {k} · text {v} · act {a}
 */
(() => {
  'use strict';

  const RELAY_URL = (window.AIR_REMOTE_CONFIG && window.AIR_REMOTE_CONFIG.RELAY_URL) || location.origin;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  // ---------------------------------------------------------------- settings
  const KEY_OPTIONS = [
    ['Space', 'Space'], ['Enter', 'Enter'], ['Escape', 'Esc'], ['Tab', 'Tab'], ['Backspace', 'Backspace'],
    ['ShiftLeft', 'Shift'], ['ControlLeft', 'Ctrl'], ['AltLeft', 'Alt'],
    ['ArrowUp', '↑'], ['ArrowDown', '↓'], ['ArrowLeft', '←'], ['ArrowRight', '→'],
    ['PageUp', 'PgUp'], ['PageDown', 'PgDn'], ['KeyF', 'F'],
  ];
  for (let c = 65; c <= 90; c++) { const L = String.fromCharCode(c); if (L !== 'F') KEY_OPTIONS.push(['Key' + L, L]); }
  for (let d = 0; d <= 9; d++) KEY_OPTIONS.push(['Digit' + d, String(d)]);
  const KEY_LABEL = Object.fromEntries(KEY_OPTIONS);

  const SLOT_NAMES = {
    tiltA: 'Tilt button 1', tiltB: 'Tilt button 2',
    padA: 'Pad A', padB: 'Pad B', padX: 'Pad X', padY: 'Pad Y', padStart: 'Pad Start', padSelect: 'Pad Select',
  };
  const DEFAULTS = {
    sens: 40, padSens: 1.75, tiltThr: 15, tiltPreset: 'arrows', tiltFB: true, tiltInvert: false, mode: 'mouse',
    keys: { tiltA: 'Space', tiltB: 'Enter', padA: 'Space', padB: 'KeyZ', padX: 'KeyX', padY: 'ShiftLeft', padStart: 'Enter', padSelect: 'Escape' },
  };
  const STORE_KEY = 'airremote.settings.v1';
  let S = load();
  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (raw && typeof raw === 'object') return { ...DEFAULTS, ...raw, keys: { ...DEFAULTS.keys, ...(raw.keys || {}) } };
    } catch (_) { /* storage blocked */ }
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
  function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch (_) { /* ignore */ } }

  // ---------------------------------------------------------------- socket
  let socket = null;
  let room = null;
  let joined = false;

  function send(msg, volatile) {
    if (!socket || !joined) return;
    (volatile ? socket.volatile : socket).emit('in', msg);
  }

  const dot = $('#dot');
  const tabTitle = $('#tabTitle');
  function setStatus(kind, text) {
    dot.className = 'dot' + (kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : '');
    tabTitle.textContent = text;
  }

  function connect(code) {
    room = code;
    showScreen('ctrl');
    setStatus('warn', 'Connecting to server…');
    const slowTimer = setTimeout(() => { if (!joined) setStatus('warn', 'Waking up the server (can take ~50 s)…'); }, 3500);

    socket = io(RELAY_URL, { transports: ['websocket', 'polling'], reconnection: true, reconnectionDelay: 500, reconnectionDelayMax: 3000, timeout: 60000 });
    socket.on('connect', () => {
      socket.emit('remote:join', { room }, (res) => {
        clearTimeout(slowTimer);
        if (res && res.ok) {
          joined = true;
          setStatus('ok', 'Connected');
          buzz(20);
        } else {
          joined = false;
          disconnect();
          startError((res && res.error) || 'Could not join the room.');
        }
      });
    });
    socket.on('host:status', (st) => {
      if (st && st.title) setStatus('ok', st.title + (st.fallback ? ' (limited)' : ''));
      else if (st && st.message) setStatus(st.level === 'bad' ? 'bad' : 'ok', st.message);
    });
    socket.on('peer:left', (p) => {
      if (p && p.who === 'host') { joined = false; releaseAll(); setStatus('bad', 'Extension disconnected — waiting for it…'); rejoinLoop(); }
    });
    socket.on('disconnect', () => { joined = false; releaseAll(); setStatus('warn', 'Reconnecting…'); });
    socket.on('connect_error', () => { if (!joined) setStatus('warn', 'Waking up the server (can take ~50 s)…'); });
  }

  // The extension's service worker can restart and re-create the same room; keep trying to rejoin for 2 minutes.
  let rejoinTimer = null;
  function rejoinLoop() {
    clearInterval(rejoinTimer);
    const until = Date.now() + 120000;
    rejoinTimer = setInterval(() => {
      if (!socket || joined || Date.now() > until) {
        clearInterval(rejoinTimer);
        if (!joined && socket) setStatus('bad', 'The extension stopped the remote.');
        return;
      }
      if (!socket.connected) return;
      socket.emit('remote:join', { room }, (res) => {
        if (res && res.ok && !joined) { joined = true; setStatus('ok', 'Connected'); buzz(20); }
      });
    }, 2000);
  }

  function disconnect() {
    clearInterval(rejoinTimer);
    releaseAll();
    if (socket) { socket.removeAllListeners(); socket.disconnect(); socket = null; }
    joined = false;
  }

  // ---------------------------------------------------------------- screens
  function showScreen(id) {
    $$('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  }
  const startMsg = $('#startMsg');
  function startError(text) {
    showScreen('start');
    startMsg.textContent = text;
    startMsg.className = 'msg err';
  }

  const roomInput = $('#roomInput');
  const urlRoom = new URLSearchParams(location.search).get('room');
  if (urlRoom) roomInput.value = urlRoom.toUpperCase().slice(0, 6);
  roomInput.addEventListener('input', () => { roomInput.value = roomInput.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  roomInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#startBtn').click(); });

  $('#startBtn').addEventListener('click', async () => {
    const code = roomInput.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { startMsg.textContent = 'Enter the 6-character code from the extension.'; startMsg.className = 'msg err'; return; }
    startMsg.textContent = '';
    const motionOk = await requestMotion();
    // Keep going without sensors: the touchpad and buttons still work.
    setTimeout(() => {
      if (!motionSeen && joined) setStatus('ok', motionOk ? 'No gyro detected — touchpad & buttons still work' : 'Motion access denied — touchpad & buttons still work');
    }, 4000);
    wakeLock();
    connect(code);
  });

  async function requestMotion() {
    try {
      if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
        const r = await DeviceMotionEvent.requestPermission();
        if (r !== 'granted') return false;
      }
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') return false;
      }
      return 'DeviceMotionEvent' in window;
    } catch (_) {
      return false;
    }
  }

  let lock = null;
  async function wakeLock() {
    try { if ('wakeLock' in navigator) { lock = await navigator.wakeLock.request('screen'); } } catch (_) { /* not allowed */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { if (socket) wakeLock(); }
    else releaseAll();
  });

  function buzz(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (_) { /* ignore */ } }

  // ---------------------------------------------------------------- keys (ref-counted so two sources can hold one key)
  const held = new Map();
  function keyDown(code) {
    const n = held.get(code) || 0;
    held.set(code, n + 1);
    if (n === 0) send({ t: 'key', k: code, s: 'down' });
  }
  function keyUp(code) {
    const n = held.get(code) || 0;
    if (n <= 0) return;
    if (n === 1) { held.delete(code); send({ t: 'key', k: code, s: 'up' }); }
    else held.set(code, n - 1);
  }
  const mouseHeld = new Set();
  function releaseAll() {
    for (const code of held.keys()) send({ t: 'key', k: code, s: 'up' });
    held.clear();
    for (const b of mouseHeld) send({ t: 'click', b, s: 'up' });
    mouseHeld.clear();
    tiltState.clear();
    dpadState.clear();
    $$('.tk.on, .d.on').forEach((e) => e.classList.remove('on'));
    $$('.pressed').forEach((e) => e.classList.remove('pressed'));
  }

  // ---------------------------------------------------------------- modes
  let mode = S.mode;
  function setMode(m) {
    if (m !== mode) releaseAll();
    mode = m;
    S.mode = m; save();
    $$('.mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === m));
    if (m === 'tilt' && !tiltCalibrated) calibrate();
  }
  $$('.mode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  // ---------------------------------------------------------------- air mouse (gyro)
  let airOn = true;
  let clutch = false;
  let acc = { x: 0, y: 0 };
  let lastMotionT = 0;
  let lastGravZ = 9.81;
  let motionSeen = false;

  function screenAngle() {
    const a = (screen.orientation && typeof screen.orientation.angle === 'number') ? screen.orientation.angle : (window.orientation || 0);
    return ((a % 360) + 360) % 360;
  }

  window.addEventListener('devicemotion', (e) => {
    const g = e.accelerationIncludingGravity;
    if (g && typeof g.z === 'number') lastGravZ = g.z;
    const now = performance.now();
    const dt = lastMotionT ? Math.min((now - lastMotionT) / 1000, 0.1) : 0;
    lastMotionT = now;
    const r = e.rotationRate;
    if (r && r.alpha != null) motionSeen = true;
    if (mode !== 'mouse' || !airOn || clutch || !joined || !dt) return;
    if (!r || r.alpha == null) return;

    // Rotation rates (deg/s) about device axes: z (alpha), x (beta), y (gamma).
    const th = screenAngle() * Math.PI / 180;
    const rx = r.beta, ry = r.gamma, rz = r.alpha;
    const rxS = rx * Math.cos(th) + ry * Math.sin(th);
    const ryS = -rx * Math.sin(th) + ry * Math.cos(th);

    // Blend yaw axis by how flat the phone is, so it works held flat or upright like a pointer.
    const wz = Math.min(1, Math.abs(lastGravZ) / 9.81);
    const wy = Math.sqrt(Math.max(0, 1 - wz * wz));
    let yaw = rz * wz + ryS * wy;
    let pitch = rxS;
    const DZ = 1.2;
    if (Math.abs(yaw) < DZ) yaw = 0;
    if (Math.abs(pitch) < DZ) pitch = 0;

    const speed = Math.hypot(yaw, pitch);
    const gain = S.sens * (1 + speed / 250) * dt;
    acc.x += -yaw * gain;
    acc.y += -pitch * gain;
  });

  // Flush accumulated pointer movement ~60 times a second.
  setInterval(() => {
    const dx = Math.round(acc.x), dy = Math.round(acc.y);
    if (dx || dy) {
      acc.x -= dx; acc.y -= dy;
      send({ t: 'move', dx, dy }, true);
    }
    const sx = Math.round(scrollAcc.x), sy = Math.round(scrollAcc.y);
    if (sx || sy) {
      scrollAcc.x -= sx; scrollAcc.y -= sy;
      send({ t: 'scroll', dx: sx, dy: sy }, true);
    }
  }, 16);

  const airToggle = $('#airToggle');
  airToggle.addEventListener('click', () => {
    airOn = !airOn;
    airToggle.classList.toggle('on', airOn);
    airToggle.setAttribute('aria-pressed', String(airOn));
    airToggle.textContent = airOn ? 'Gyro on' : 'Gyro off';
    acc = { x: 0, y: 0 };
  });

  const clutchBtn = $('#clutchBtn');
  pressable(clutchBtn, () => { clutch = true; acc = { x: 0, y: 0 }; }, () => { clutch = false; });

  // Mouse buttons
  $$('.click').forEach((b) => {
    const btn = b.dataset.btn;
    pressable(b, () => { mouseHeld.add(btn); send({ t: 'click', b: btn, s: 'down' }); buzz(8); },
      () => { if (mouseHeld.delete(btn)) send({ t: 'click', b: btn, s: 'up' }); });
  });

  // Touchpad: 1 finger drag = move, tap = left click, 2 finger tap = right click, 2 finger drag = scroll
  const scrollAcc = { x: 0, y: 0 };
  const pad = $('#pad');
  const touches = new Map();
  let gesture = null; // {start, maxFingers, moved}
  pad.addEventListener('pointerdown', (e) => {
    pad.setPointerCapture(e.pointerId);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!gesture) gesture = { start: performance.now(), maxFingers: 0, moved: 0 };
    gesture.maxFingers = Math.max(gesture.maxFingers, touches.size);
    pad.classList.add('touching');
  });
  pad.addEventListener('pointermove', (e) => {
    const t = touches.get(e.pointerId);
    if (!t) return;
    const dx = e.clientX - t.x, dy = e.clientY - t.y;
    t.x = e.clientX; t.y = e.clientY;
    if (gesture) gesture.moved += Math.abs(dx) + Math.abs(dy);
    if (touches.size >= 2) {
      // average of two fingers: each contributes half
      scrollAcc.x += -dx * 1.5 / touches.size;
      scrollAcc.y += -dy * 1.5 / touches.size;
    } else {
      acc.x += dx * S.padSens;
      acc.y += dy * S.padSens;
    }
  });
  const padUp = (e) => {
    if (!touches.delete(e.pointerId)) return;
    if (touches.size === 0) {
      pad.classList.remove('touching');
      if (gesture && performance.now() - gesture.start < 250 && gesture.moved < 10) {
        const b = gesture.maxFingers >= 2 ? 'right' : 'left';
        send({ t: 'click', b, s: 'down' });
        send({ t: 'click', b, s: 'up' });
        buzz(8);
      }
      gesture = null;
    }
  };
  pad.addEventListener('pointerup', padUp);
  pad.addEventListener('pointercancel', padUp);

  // Scroll strip
  const strip = $('#scrollStrip');
  let stripY = null;
  strip.addEventListener('pointerdown', (e) => { strip.setPointerCapture(e.pointerId); stripY = e.clientY; strip.classList.add('touching'); });
  strip.addEventListener('pointermove', (e) => {
    if (stripY == null) return;
    scrollAcc.y += (e.clientY - stripY) * 4;
    stripY = e.clientY;
  });
  const stripUp = () => { stripY = null; strip.classList.remove('touching'); };
  strip.addEventListener('pointerup', stripUp);
  strip.addEventListener('pointercancel', stripUp);

  // ---------------------------------------------------------------- tilt to keys
  let tiltOn = true;
  let tiltCalibrated = false;
  let base = { lr: 0, fb: 0 };
  let lastTilt = { lr: 0, fb: 0 };
  const tiltState = new Map(); // dir -> code currently held
  const tiltBall = $('#tiltBall');

  function tiltKeys() {
    return S.tiltPreset === 'wasd'
      ? { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' }
      : { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
  }

  function screenTilt(e) {
    const b = e.beta || 0, g = e.gamma || 0;
    switch (screenAngle()) {
      case 90: return { lr: -b, fb: g };
      case 180: return { lr: -g, fb: -b };
      case 270: return { lr: b, fb: -g };
      default: return { lr: g, fb: b };
    }
  }
  const wrap = (a) => ((a + 540) % 360) - 180;

  function calibrate() {
    base = { ...lastTilt };
    tiltCalibrated = true;
    buzz(15);
  }
  $('#calibrateBtn').addEventListener('click', calibrate);

  const tiltToggle = $('#tiltToggle');
  tiltToggle.addEventListener('click', () => {
    tiltOn = !tiltOn;
    tiltToggle.classList.toggle('on', tiltOn);
    tiltToggle.setAttribute('aria-pressed', String(tiltOn));
    tiltToggle.textContent = tiltOn ? 'Tilt on' : 'Tilt off';
    if (!tiltOn) releaseTilt();
  });

  function releaseTilt() {
    for (const [dir, code] of tiltState) { keyUp(code); $('.tk.' + dir).classList.remove('on'); }
    tiltState.clear();
  }

  window.addEventListener('deviceorientation', (e) => {
    if (e.beta == null) return;
    lastTilt = screenTilt(e);
    if (mode !== 'tilt') return;
    const lr = wrap(lastTilt.lr - base.lr);
    let fb = wrap(lastTilt.fb - base.fb);
    if (S.tiltInvert) fb = -fb;

    const max = 45;
    const bx = Math.max(-1, Math.min(1, lr / max));
    const by = Math.max(-1, Math.min(1, fb / max));
    const view = tiltBall.parentElement;
    tiltBall.style.transform = `translate(${bx * view.clientWidth * 0.4}px, ${by * view.clientHeight * 0.4}px)`;

    if (!tiltOn || !joined) return;
    const on = S.tiltThr, off = S.tiltThr * 0.65;
    const keys = tiltKeys();
    const want = {
      left: lr < -(tiltState.has('left') ? off : on),
      right: lr > (tiltState.has('right') ? off : on),
      up: S.tiltFB && fb < -(tiltState.has('up') ? off : on),
      down: S.tiltFB && fb > (tiltState.has('down') ? off : on),
    };
    for (const dir of ['left', 'right', 'up', 'down']) {
      const has = tiltState.has(dir);
      if (want[dir] && !has) { tiltState.set(dir, keys[dir]); keyDown(keys[dir]); $('.tk.' + dir).classList.add('on'); buzz(6); }
      else if (!want[dir] && has) { keyUp(tiltState.get(dir)); tiltState.delete(dir); $('.tk.' + dir).classList.remove('on'); }
    }
  });

  // ---------------------------------------------------------------- hold buttons bound to key slots
  function slotLabel(slot) { return KEY_LABEL[S.keys[slot]] || S.keys[slot]; }
  function refreshSlotLabels() {
    $$('[data-key-slot]').forEach((b) => {
      const slot = b.dataset.keySlot;
      if (slot.startsWith('tilt')) b.textContent = slotLabel(slot);
      else if (slot === 'padStart' || slot === 'padSelect') b.textContent = (slot === 'padStart' ? 'Start' : 'Select') + ' · ' + slotLabel(slot);
    });
  }
  $$('[data-key-slot]').forEach((b) => {
    let code = null;
    pressable(b, () => { code = S.keys[b.dataset.keySlot]; keyDown(code); buzz(8); }, () => { if (code) keyUp(code); code = null; });
  });

  // ---------------------------------------------------------------- D-pad (8-way)
  const dpad = $('#dpad');
  const dpadState = new Map(); // dir -> code
  const dpadPointers = new Map();
  function dpadDirs(x, y) {
    const r = dpad.getBoundingClientRect();
    const cx = x - (r.left + r.width / 2), cy = y - (r.top + r.height / 2);
    if (Math.hypot(cx, cy) < r.width * 0.12) return [];
    const a = Math.atan2(cy, cx) * 180 / Math.PI; // 0 = right, 90 = down
    const dirs = [];
    if (a > -67.5 && a < 67.5) dirs.push('right');
    if (a > 112.5 || a < -112.5) dirs.push('left');
    if (a > 22.5 && a < 157.5) dirs.push('down');
    if (a < -22.5 && a > -157.5) dirs.push('up');
    return dirs;
  }
  function dpadUpdate() {
    const want = new Set();
    for (const p of dpadPointers.values()) dpadDirs(p.x, p.y).forEach((d) => want.add(d));
    const keys = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
    for (const dir of ['up', 'down', 'left', 'right']) {
      const has = dpadState.has(dir);
      if (want.has(dir) && !has) { dpadState.set(dir, keys[dir]); keyDown(keys[dir]); $('.d.' + dir).classList.add('on'); buzz(6); }
      else if (!want.has(dir) && has) { keyUp(dpadState.get(dir)); dpadState.delete(dir); $('.d.' + dir).classList.remove('on'); }
    }
  }
  dpad.addEventListener('pointerdown', (e) => { dpad.setPointerCapture(e.pointerId); dpadPointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); dpadUpdate(); });
  dpad.addEventListener('pointermove', (e) => { if (dpadPointers.has(e.pointerId)) { dpadPointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); dpadUpdate(); } });
  const dpadEnd = (e) => { if (dpadPointers.delete(e.pointerId)) dpadUpdate(); };
  dpad.addEventListener('pointerup', dpadEnd);
  dpad.addEventListener('pointercancel', dpadEnd);

  // ---------------------------------------------------------------- browser action bar
  $$('[data-act]').forEach((b) => b.addEventListener('click', () => { send({ t: 'act', a: b.dataset.act }); buzz(8); }));

  // ---------------------------------------------------------------- keyboard sheet
  const kbSheet = $('#kbSheet');
  const kbInput = $('#kbInput');
  $('#kbBtn').addEventListener('click', () => { kbSheet.hidden = false; setTimeout(() => kbInput.focus(), 50); });
  $('#kbForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (kbInput.value) { send({ t: 'text', v: kbInput.value.slice(0, 2000) }); kbInput.value = ''; buzz(8); }
  });
  $$('[data-tap]').forEach((b) => b.addEventListener('click', () => { send({ t: 'press', k: b.dataset.tap }); buzz(6); }));

  // ---------------------------------------------------------------- settings sheet
  const setSheet = $('#setSheet');
  $('#gearBtn').addEventListener('click', () => { renderSettings(); setSheet.hidden = false; });
  $$('.sheet').forEach((sh) => {
    sh.addEventListener('click', (e) => { if (e.target === sh || e.target.closest('[data-close]')) sh.hidden = true; });
  });

  function bindRange(id, key, fmt) {
    const el = $('#' + id), out = $('#' + id + 'Out');
    el.value = S[key]; out.textContent = fmt(S[key]);
    el.oninput = () => { S[key] = Number(el.value); out.textContent = fmt(S[key]); save(); };
  }
  function renderSettings() {
    bindRange('sens', 'sens', (v) => v);
    bindRange('padSens', 'padSens', (v) => v + '×');
    bindRange('tiltThr', 'tiltThr', (v) => v + '°');
    const preset = $('#tiltPreset');
    preset.value = S.tiltPreset;
    preset.onchange = () => { releaseTilt(); S.tiltPreset = preset.value; save(); };
    const fbBox = $('#tiltFB'); fbBox.checked = S.tiltFB; fbBox.onchange = () => { releaseTilt(); S.tiltFB = fbBox.checked; save(); };
    const invBox = $('#tiltInvert'); invBox.checked = S.tiltInvert; invBox.onchange = () => { releaseTilt(); S.tiltInvert = invBox.checked; save(); };

    const slots = $('#keySlots');
    slots.innerHTML = '';
    for (const [slot, name] of Object.entries(SLOT_NAMES)) {
      const label = document.createElement('label');
      label.textContent = name;
      label.htmlFor = 'slot-' + slot;
      const sel = document.createElement('select');
      sel.id = 'slot-' + slot;
      for (const [code, lab] of KEY_OPTIONS) {
        const o = document.createElement('option');
        o.value = code; o.textContent = lab + (lab.length === 1 || lab === code ? '' : ` (${code})`);
        sel.appendChild(o);
      }
      sel.value = S.keys[slot];
      sel.onchange = () => { releaseAll(); S.keys[slot] = sel.value; save(); refreshSlotLabels(); };
      slots.append(label, sel);
    }
  }
  $('#resetBtn').addEventListener('click', () => {
    releaseAll();
    const m = S.mode;
    S = JSON.parse(JSON.stringify(DEFAULTS)); S.mode = m; save();
    renderSettings(); refreshSlotLabels();
  });
  $('#disconnectBtn').addEventListener('click', () => {
    setSheet.hidden = true;
    disconnect();
    showScreen('start');
    startMsg.textContent = 'Disconnected.'; startMsg.className = 'msg';
  });

  // ---------------------------------------------------------------- helpers
  function pressable(el, onDown, onUp) {
    let active = null;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (active !== null) return;
      active = e.pointerId;
      try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      el.classList.add('pressed');
      onDown();
    });
    const end = (e) => {
      if (active !== e.pointerId) return;
      active = null;
      el.classList.remove('pressed');
      onUp();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // Block page gestures (pull-to-refresh, double-tap zoom) inside the controller.
  document.addEventListener('touchmove', (e) => { if (e.target.closest('#ctrl')) e.preventDefault(); }, { passive: false });
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  setMode(mode);
  refreshSlotLabels();
  if (urlRoom && /^[A-Z0-9]{6}$/i.test(urlRoom)) {
    startMsg.textContent = 'Tap Connect to allow motion sensors.';
    startMsg.className = 'msg';
  }
})();

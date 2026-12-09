/* Air Highway — a traffic-weaving racer built on the PolyCar highway scene from Blender.
 * Plays with a keyboard, a mouse, or the Air Remote (which sends real key/mouse input):
 *   steer ←/→ (A/D) · faster ↑ (W) · brake ↓ (S) · nitro Space / left click · start Enter · pause Esc
 *   air mouse: the car drives toward the pointer's horizontal position.
 * World axes (glTF, Y up): the car drives along +X; +Z is the right-hand lane (with traffic),
 * -Z is the oncoming lane.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createRemoteHost } from './remote.js';

// ------------------------------------------------------------------ tuning
const ROAD_TILE = 90;          // Road mesh spans x -30..60 in the Blender scene
const ROAD_HALF = 4.85;        // how far from the centre line the car can drive
const LANE_Z = 2.8;            // lane centres (Blender y = ±2.8)
const CAR_HALF_L = 1.0, CAR_HALF_W = 0.55; // collision box (slightly forgiving)
const VIEW_AHEAD = 230;
const PALETTE = [0x1f6fe0, 0xd62828, 0xf2a20c, 0x2e9e4f, 0x8c8c99, 0x7b3fe4, 0xf2f2f2, 0x13a3a3, 0xff7a1a];

// ------------------------------------------------------------------ renderer / scene
const canvas = document.getElementById('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
const SKY = new THREE.Color(0x9fd0f0);
scene.background = SKY;
scene.fog = new THREE.Fog(SKY, 70, VIEW_AHEAD);

const camera = new THREE.PerspectiveCamera(62, 1, 0.1, 400);
scene.add(new THREE.HemisphereLight(0xdff1ff, 0x4a6a2a, 1.1));
const sun = new THREE.DirectionalLight(0xfff1d6, 2.4);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 1, far: 120 });
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// ------------------------------------------------------------------ DOM
const $ = (id) => document.getElementById(id);
const ui = {
  hud: $('hud'), score: $('score'), best: $('best'), dist: $('dist'), speed: $('speed'), nitro: $('nitro'), mult: $('mult'),
  popups: $('popups'), hint: $('inputHint'), start: $('startScreen'), pause: $('pauseScreen'), over: $('overScreen'),
  overScore: $('overScore'), overDetail: $('overDetail'), overBest: $('overBest'), loading: $('loading'),
  connect: $('connectScreen'), qr: $('qr'), roomCode: $('roomCode'), phoneLink: $('phoneLink'), connectStatus: $('connectStatus'),
  connectBtn: $('connectBtn'), phonePill: $('hudPhone'),
};
let best = 0;
try { best = Number(localStorage.getItem('airhighway.best')) || 0; } catch (_) { /* storage blocked */ }
ui.best.textContent = best.toLocaleString();

// ------------------------------------------------------------------ input
const keys = new Set();        // keyboard (and the extension, which sends real key events)
const remoteKeys = new Set();  // phone connected directly to this page
const GAME_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyZ']);
const input = { padSteer: 0, padSteerAt: -1e9, wheel: false, mouseX: 0.5, lastMouse: -1e9, lastSteerKey: -1e9, mouseNitro: false, remoteNitro: false, remoteX: innerWidth / 2 };

function keyDown(code, set) {
  if (set.has(code)) return;
  set.add(code);
  if (code === 'ArrowLeft' || code === 'ArrowRight' || code === 'KeyA' || code === 'KeyD') input.lastSteerKey = performance.now();
  if (connectOpen() && (code === 'Enter' || code === 'Space' || code === 'Escape')) { closeConnect(); return; }
  if (code === 'Enter' || (code === 'Space' && state.mode !== 'play')) onConfirm();
  else if (code === 'Escape' || code === 'KeyP') togglePause();
  else if (code === 'KeyM') audio.toggleMute();
}

addEventListener('keydown', (e) => {
  if (e.target && e.target.tagName === 'INPUT') return;
  if (GAME_KEYS.has(e.code)) e.preventDefault();
  if (e.repeat) return;
  keyDown(e.code, keys);
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => {
  keys.clear(); input.mouseNitro = false;
  // With a phone linked directly, the PC window doesn't need focus, so keep playing.
  if (state.mode === 'play' && !phoneLinked()) togglePause();
});
document.addEventListener('visibilitychange', () => { if (document.hidden && state.mode === 'play') togglePause(); });

addEventListener('mousemove', (e) => {
  input.mouseX = e.clientX / innerWidth;
  input.lastMouse = performance.now();
});
addEventListener('mousedown', (e) => {
  if (e.target.closest && e.target.closest('button, .connect-card')) return;
  if (state.mode === 'play' && e.button === 0) input.mouseNitro = true;
  else if (state.mode !== 'play' && e.button === 0 && !connectOpen()) onConfirm();
});
addEventListener('mouseup', () => { input.mouseNitro = false; });

// ------------------------------------------------------------------ phone connected directly (no extension)
const cfg = window.AIR_REMOTE_CONFIG || {};
const params = new URLSearchParams(location.search);
const isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
const RELAY_URL = params.get('relay') || cfg.RELAY_URL || 'https://air-remote-relay.gteckannur82.workers.dev';
const PHONE_URL = (params.get('phone') || (isLocal ? 'https://air-remote-gamma.vercel.app' : location.origin)).replace(/\/$/, '') + '/';
const WHEEL_URL = PHONE_URL + 'game/pad/';
const WHEEL_EXTRA = params.get('relay') ? '&relay=' + encodeURIComponent(params.get('relay')) : '';
const PEDAL_KEYS = { g: 'ArrowUp', b: 'ArrowDown', n: 'Space' };
const remoteCursor = $('remoteCursor');

function onRemoteInput(m) {
  const now = performance.now();
  switch (m.t) {
    case 'hello':
      input.wheel = m.kind === 'wheel';
      sendHud(true);
      break;
    case 'steer':
      input.wheel = true;
      input.padSteer = Math.max(-1, Math.min(1, Number(m.v) || 0));
      input.padSteerAt = now;
      break;
    case 'pedal':
      input.wheel = true;
      for (const [k, code] of Object.entries(PEDAL_KEYS)) { if (m[k]) remoteKeys.add(code); else remoteKeys.delete(code); }
      break;
    case 'cmd':
      if (m.c === 'pause') { if (state.mode === 'play') togglePause(); }
      else if (m.c === 'start') { if (connectOpen()) closeConnect(); onConfirm(); }
      break;
    case 'key':
      if (typeof m.k !== 'string') return;
      if (m.s === 'down') keyDown(m.k, remoteKeys); else remoteKeys.delete(m.k);
      break;
    case 'press':
      if (typeof m.k !== 'string') return;
      keyDown(m.k, remoteKeys); remoteKeys.delete(m.k);
      break;
    case 'move': {
      input.remoteX = Math.min(innerWidth, Math.max(0, input.remoteX + (Number(m.dx) || 0)));
      input.mouseX = input.remoteX / innerWidth;
      input.lastMouse = now;
      remoteCursor.style.transform = `translateX(${input.remoteX}px)`;
      remoteCursor.classList.add('on');
      break;
    }
    case 'click':
      if (m.b === 'right') return;
      if (m.s === 'down') {
        if (state.mode === 'play') input.remoteNitro = true;
        else if (connectOpen()) closeConnect();
        else onConfirm();
      } else input.remoteNitro = false;
      break;
  }
}
function releaseRemote() { remoteKeys.clear(); input.remoteNitro = false; input.padSteerAt = -1e9; input.wheel = false; remoteCursor.classList.remove('on'); }

// Live game info for the wheel controller: often over the direct link, rarely through the relay.
let hudSentAt = 0, hudMode = '';
function sendHud(force) {
  if (!phoneLinked()) return;
  const now = performance.now();
  const gap = phoneHost.state.link === 'direct' ? 100 : 500;
  if (!force && state.mode === hudMode && now - hudSentAt < gap) return;
  hudSentAt = now; hudMode = state.mode;
  phoneHost.send({ type: 'host:status', title: 'Air Highway', hud: {
    m: state.mode, s: Math.round(state.speed * 3.6), sc: Math.floor(state.score), n: Math.round(state.nitro * 100) / 100,
    x2: state.mode === 'play' && state.z < 0 && state.speed > 20, b: best, d: Math.floor(state.distance), nm: state.nearMisses, nb: !!state.newBest,
  } });
}
function phoneEvent(ev, extra) { if (phoneLinked()) phoneHost.send({ type: 'host:status', ev, ...extra }); }

const phoneHost = createRemoteHost({
  relayUrl: RELAY_URL,
  title: 'Air Highway',
  onInput: onRemoteInput,
  onState: renderPhone,
});
let wasLinked = false;
function phoneLinked() { const s = phoneHost.state; return s.active && s.phone; }

function renderPhone(s) {
  const linked = s.active && s.phone;
  if (!linked) releaseRemote();
  // pill in the corner
  ui.phonePill.hidden = !s.active;
  ui.phonePill.className = 'phone-pill ' + (linked ? s.link : s.error ? 'err' : 'wait');
  ui.phonePill.textContent = linked ? (s.link === 'direct' ? '📱 Phone · ⚡ direct' : '📱 Phone · ☁ relay')
    : s.error ? '📱 Relay unreachable' : `📱 Waiting for phone · ${s.room || ''}`;
  // connect dialog
  if (s.room) {
    const url = `${WHEEL_URL}?room=${s.room}${WHEEL_EXTRA}`;
    if (ui.qr.dataset.url !== url) {
      ui.qr.dataset.url = url;
      const q = window.qrcode(0, 'M'); q.addData(url); q.make();
      ui.qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
      ui.roomCode.textContent = s.room;
      ui.phoneLink.textContent = PHONE_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
      ui.phoneLink.href = `${PHONE_URL}?room=${s.room}`;
    }
  }
  ui.connectStatus.className = 'connect-status ' + (linked ? 'ok' : s.error ? 'err' : '');
  ui.connectStatus.textContent = linked
    ? (s.link === 'direct' ? 'Phone connected directly ⚡' : 'Phone connected via relay ☁')
    : s.error || (s.joined ? 'Waiting for your phone…' : 'Connecting to the relay…');
  ui.connectBtn.textContent = s.active ? (linked ? '📱 Phone connected' : '📱 Show phone QR code') : '📱 Connect phone (no extension)';
  if (linked && !wasLinked) { popup('PHONE CONNECTED', 'hot'); setTimeout(() => { if (phoneLinked()) closeConnect(); }, 1200); }
  wasLinked = linked;
}

function connectOpen() { return !ui.connect.hidden; }
function openConnect() {
  audio.ensure();
  phoneHost.start();
  ui.connect.hidden = false;
  if (state.mode === 'play') togglePause();
}
function closeConnect() { ui.connect.hidden = true; }
$('connectBtn').addEventListener('click', openConnect);
$('hudPhone').addEventListener('click', openConnect);
$('connectClose').addEventListener('click', closeConnect);
$('connectStop').addEventListener('click', () => { phoneHost.stop(); closeConnect(); });
// After a reload, keep hosting the same room so the phone reconnects on its own.
if (phoneHost.wasActive()) phoneHost.start();
addEventListener('contextmenu', (e) => e.preventDefault());
$('startBtn').addEventListener('click', onConfirm);
$('againBtn').addEventListener('click', onConfirm);

const held = (...codes) => codes.some((c) => keys.has(c) || remoteKeys.has(c));

// ------------------------------------------------------------------ audio (tiny synth, no files)
const audio = (() => {
  let ctx = null, master = null, engine = null, muted = false;
  try { muted = localStorage.getItem('airhighway.muted') === '1'; } catch (_) { /* ignore */ }
  function ensure() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain(); master.gain.value = muted ? 0 : 0.5; master.connect(ctx.destination);
    const o1 = ctx.createOscillator(), o2 = ctx.createOscillator(), lp = ctx.createBiquadFilter(), g = ctx.createGain();
    o1.type = 'sawtooth'; o2.type = 'square'; lp.type = 'lowpass'; lp.frequency.value = 700; g.gain.value = 0;
    o1.connect(lp); o2.connect(lp); lp.connect(g); g.connect(master); o1.start(); o2.start();
    engine = { o1, o2, lp, g };
  }
  function noise(dur, gain, freq) {
    if (!ctx) return;
    const len = Math.floor(ctx.sampleRate * dur), buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = ctx.createBufferSource(), g = ctx.createGain(), f = ctx.createBiquadFilter();
    f.type = 'lowpass'; f.frequency.value = freq; g.gain.value = gain;
    src.buffer = buf; src.connect(f); f.connect(g); g.connect(master); src.start();
  }
  function beep(freq, dur, gain = 0.15) {
    if (!ctx) return;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'triangle'; o.frequency.value = freq; g.gain.setValueAtTime(gain, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
    o.connect(g); g.connect(master); o.start(); o.stop(ctx.currentTime + dur);
  }
  return {
    ensure,
    engine(speed, nitro, on) {
      if (!engine) return;
      const t = ctx.currentTime, f = 48 + speed * 2.6 + (nitro ? 30 : 0);
      engine.o1.frequency.setTargetAtTime(f, t, 0.08);
      engine.o2.frequency.setTargetAtTime(f * 0.5, t, 0.08);
      engine.lp.frequency.setTargetAtTime(500 + speed * 25 + (nitro ? 900 : 0), t, 0.1);
      engine.g.gain.setTargetAtTime(on ? 0.11 : 0, t, 0.15);
    },
    crash() { noise(0.9, 0.9, 1400); beep(70, 0.6, 0.3); },
    nearMiss() { beep(880, 0.12); setTimeout(() => beep(1320, 0.12), 70); },
    scrape() { noise(0.15, 0.25, 3000); },
    nitroOn() { noise(0.35, 0.25, 900); },
    toggleMute() {
      muted = !muted;
      try { localStorage.setItem('airhighway.muted', muted ? '1' : '0'); } catch (_) { /* ignore */ }
      if (master) master.gain.value = muted ? 0 : 0.5;
      popup(muted ? 'SOUND OFF' : 'SOUND ON', 'hot');
    },
  };
})();

// ------------------------------------------------------------------ world built from the Blender scene
const world = { player: null, wheels: [], carTemplate: null, tiles: [], ground: null, traffic: [], trees: null, flames: [], brake: null };

async function loadWorld() {
  const gltf = await new GLTFLoader().loadAsync('assets/highway.glb');
  const root = gltf.scene;
  root.traverse((o) => {
    if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; }
  });

  // Glowing lights on the cars.
  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const n = o.material.name;
    if (n === 'PolyYellow') { o.material.emissive = new THREE.Color(0xffd36b); o.material.emissiveIntensity = 0.9; }
    if (n === 'PolyTail') { o.material.emissive = new THREE.Color(0xff1a1a); o.material.emissiveIntensity = 0.6; }
    if (n === 'PolyGlass') { o.material.metalness = 0.6; o.material.roughness = 0.15; }
    if (/^Paint_|^PolyRed$/.test(n)) { o.material.metalness = 0.35; o.material.roughness = 0.35; }
  });

  // Player car
  const player = root.getObjectByName('PolyCar');
  scene.add(player);
  player.position.set(0, 0, LANE_Z);
  world.player = player;
  player.traverse((o) => {
    if (o.isMesh && /^Wheel/.test(o.name)) world.wheels.push(wheelSpinner(o));
    if (o.isMesh && o.material && o.material.name === 'PolyTail') { o.material = o.material.clone(); world.brake = o.material; }
  });
  // Nitro flames behind the taillights
  const flameGeo = new THREE.ConeGeometry(0.11, 0.9, 10).rotateZ(Math.PI / 2).translate(-0.45, 0, 0);
  const flameMat = new THREE.MeshBasicMaterial({ color: 0x6fd6ff, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false });
  for (const z of [-0.4, 0.4]) {
    const f = new THREE.Mesh(flameGeo, flameMat);
    f.position.set(-1.12, 0.42, z);
    f.visible = false;
    player.add(f);
    world.flames.push(f);
  }

  // Traffic car template (one of the Blender traffic cars); remove the rest of the parked traffic.
  world.carTemplate = root.getObjectByName('Car_0_0_Root');
  const parked = [];
  root.traverse((o) => { if (/^Car_\d+_\d+_Root$/.test(o.name)) parked.push(o); });
  parked.forEach((o) => o.removeFromParent());
  world.carTemplate.position.set(0, 0, 0);

  // Road tile = Road + edges + lane dashes; repeat it along X.
  const tile = new THREE.Group();
  for (const o of [...root.children]) {
    if (o.name === 'Road' || /^Edge/.test(o.name) || /^Dash/.test(o.name)) tile.add(o);
  }
  tile.traverse((o) => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = true; } });
  for (let i = 0; i < 4; i++) {
    const t = i === 0 ? tile : tile.clone();
    t.position.x = (i - 1) * ROAD_TILE;
    scene.add(t);
    world.tiles.push(t);
  }

  // Grass: one big plane that follows the car (flat colour, so moving it is invisible).
  const ground = root.getObjectByName('Ground');
  ground.scale.set(4, 1, 4);
  ground.castShadow = false;
  scene.add(ground);
  world.ground = ground;

  buildTrees();
  buildTraffic();
}

// Spin a wheel around its axle, whatever orientation the mesh was modelled in.
function wheelSpinner(mesh) {
  mesh.geometry.computeBoundingBox();
  const size = new THREE.Vector3(); mesh.geometry.boundingBox.getSize(size);
  const axisLocal = size.x < size.y && size.x < size.z ? new THREE.Vector3(1, 0, 0) : size.y < size.z ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  const base = mesh.quaternion.clone();
  const axis = axisLocal.applyQuaternion(base).normalize();
  const q = new THREE.Quaternion();
  return { mesh, base, axis, angle: 0, set(a) { this.angle = a; q.setFromAxisAngle(this.axis, a); mesh.quaternion.copy(q).multiply(this.base); } };
}

// Low-poly trees on both sides, recycled as the car moves.
function buildTrees() {
  const N = 140;
  const trunk = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.18, 0.25, 1.6, 6).translate(0, 0.8, 0), new THREE.MeshStandardMaterial({ color: 0x6b4a2b, roughness: 1 }), N);
  const leaves = new THREE.InstancedMesh(new THREE.ConeGeometry(1.4, 3.6, 7).translate(0, 3.2, 0), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, flatShading: true }), N);
  trunk.castShadow = leaves.castShadow = true;
  const greens = [0x2f7d32, 0x3c9a3f, 0x24692a, 0x5aa83a];
  const items = [];
  for (let i = 0; i < N; i++) {
    const side = i % 2 ? 1 : -1;
    items.push({ x: -40 + Math.floor(i / 2) * 6 + Math.random() * 4, z: side * (9 + Math.random() * 26), s: 0.7 + Math.random() * 0.8 });
    leaves.setColorAt(i, new THREE.Color(greens[i % greens.length]));
  }
  scene.add(trunk, leaves);
  world.trees = { trunk, leaves, items, span: Math.ceil(N / 2) * 6 };
  placeTrees(true);
}
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3();
function placeTrees(all) {
  const t = world.trees, px = world.player ? world.player.position.x : 0;
  let dirty = all;
  t.items.forEach((it, i) => {
    if (it.x < px - 40) { it.x += t.span; it.z = Math.sign(it.z) * (9 + Math.random() * 26); dirty = true; }
    if (dirty || all) {
      _p.set(it.x, 0, it.z); _s.setScalar(it.s); _q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, it.x);
      _m.compose(_p, _q, _s);
      t.trunk.setMatrixAt(i, _m); t.leaves.setMatrixAt(i, _m);
    }
  });
  if (dirty) { t.trunk.instanceMatrix.needsUpdate = true; t.leaves.instanceMatrix.needsUpdate = true; }
}

function buildTraffic() {
  for (let i = 0; i < 22; i++) {
    const obj = world.carTemplate.clone(true);
    const color = PALETTE[i % PALETTE.length];
    obj.traverse((o) => {
      if (o.isMesh && /_Body$/.test(o.name)) { o.material = o.material.clone(); o.material.color.setHex(color); }
    });
    obj.visible = false;
    scene.add(obj);
    world.traffic.push({ obj, active: false, x: 0, z: 0, v: 0, dir: 1, passed: false, color });
  }
}

// ------------------------------------------------------------------ game state
const state = {
  mode: 'loading',     // loading | start | play | paused | crashed | over
  speed: 0, z: LANE_Z, x: 0, steer: 0, nitro: 1, nitroOn: false,
  score: 0, distance: 0, nearMisses: 0, oncomingTime: 0,
  spawnX: { 1: 0, [-1]: 0 }, shake: 0, crashT: 0, scrapeCd: 0, wheelAngle: 0, inputMode: 'keys',
  debris: [],
};

function resetRun() {
  Object.assign(state, {
    speed: 22, z: LANE_Z, x: 0, steer: 0, nitro: 1, nitroOn: false, score: 0, distance: 0, nearMisses: 0, oncomingTime: 0,
    shake: 0, crashT: 0, scrapeCd: 0, newBest: false,
  });
  state.spawnX = { 1: 70, [-1]: 120 };
  world.player.position.set(0, 0, LANE_Z);
  world.player.rotation.set(0, 0, 0);
  world.traffic.forEach((c) => { c.active = false; c.obj.visible = false; });
  state.debris.forEach((d) => scene.remove(d.mesh));
  state.debris = [];
  world.tiles.forEach((t, i) => { t.position.x = (i - 1) * ROAD_TILE; });
  world.trees.items.forEach((it, i) => { it.x = -40 + Math.floor(i / 2) * 6 + Math.random() * 4; });
  placeTrees(true);
  camPos.set(-9, 3.8, LANE_Z * 0.55);
}

function onConfirm() {
  audio.ensure();
  if (state.mode === 'start' || state.mode === 'over') {
    resetRun();
    state.mode = 'play';
    ui.start.hidden = true; ui.over.hidden = true; ui.hud.hidden = false;
  } else if (state.mode === 'paused') {
    togglePause();
  }
}

function togglePause() {
  if (state.mode === 'play') { state.mode = 'paused'; ui.pause.hidden = false; keys.clear(); }
  else if (state.mode === 'paused') { state.mode = 'play'; ui.pause.hidden = true; }
}

function popup(text, cls) {
  const el = document.createElement('div');
  el.className = 'popup' + (cls ? ' ' + cls : '');
  el.textContent = text;
  ui.popups.appendChild(el);
  setTimeout(() => el.remove(), 1000);
}

// ------------------------------------------------------------------ traffic
function spawnTraffic() {
  const px = state.x;
  const difficulty = Math.min(1, state.distance / 6000);
  for (const dir of [1, -1]) {
    while (state.spawnX[dir] < px + VIEW_AHEAD) {
      const car = world.traffic.find((c) => !c.active);
      if (!car) return;
      const baseGap = dir === 1 ? 34 - 14 * difficulty : 70 - 28 * difficulty;
      const x = state.spawnX[dir];
      state.spawnX[dir] += baseGap * (0.7 + Math.random() * 0.9);
      const laneZ = dir === 1 ? LANE_Z : -LANE_Z;
      Object.assign(car, {
        active: true, passed: false, dir, x,
        z: laneZ + (Math.random() * 2 - 1) * 1.6,
        v: dir * (12 + Math.random() * 9 + difficulty * 4),
      });
      car.obj.visible = true;
      car.obj.rotation.set(0, dir === 1 ? 0 : Math.PI, 0);
    }
  }
}

function updateTraffic(dt) {
  const active = world.traffic.filter((c) => c.active);
  for (const c of active) {
    // Don't drive through the car in front in the same lane: match its speed.
    if (c.dir === 1) {
      for (const o of active) {
        if (o !== c && o.dir === 1 && o.x > c.x && o.x - c.x < 7 && Math.abs(o.z - c.z) < 1.6) c.v = Math.min(c.v, o.v);
      }
    }
    c.x += c.v * dt;
    c.obj.position.set(c.x, 0, c.z);
    if (c.x < state.x - 40 || c.x > state.x + VIEW_AHEAD + 120) { c.active = false; c.obj.visible = false; }
  }
}

// ------------------------------------------------------------------ main update
const camPos = new THREE.Vector3(-9, 3.8, 1.5);
const camLook = new THREE.Vector3();
let last = performance.now();

function update(dt) {
  const now = performance.now();
  const p = world.player;

  // --- steering input: keys (ramped) or air mouse (drive toward pointer)
  const left = held('ArrowLeft', 'KeyA'), right = held('ArrowRight', 'KeyD');
  const mouseActive = now - input.lastMouse < 1500 && now - input.lastSteerKey > 400 && !left && !right;
  const wheelActive = now - input.padSteerAt < 1000 && !left && !right;
  let steerTarget;
  if (wheelActive) {
    steerTarget = input.padSteer;
    state.inputMode = 'wheel';
  } else if (mouseActive) {
    const targetZ = THREE.MathUtils.clamp((input.mouseX - 0.5) * 2.4 * ROAD_HALF, -ROAD_HALF, ROAD_HALF);
    steerTarget = THREE.MathUtils.clamp((targetZ - state.z) * 0.7, -1, 1);
    state.inputMode = 'mouse';
  } else {
    steerTarget = (right ? 1 : 0) - (left ? 1 : 0);
    if (left || right) state.inputMode = 'keys';
  }
  state.steer += (steerTarget - state.steer) * Math.min(1, dt * (wheelActive ? 14 : mouseActive ? 10 : 7));

  // --- speed: cruise by default, ↑ faster, ↓ brake, Space/click nitro
  const cruise = 24 + Math.min(14, state.distance / 450);
  const wantNitro = (held('Space') || input.mouseNitro || input.remoteNitro) && state.nitro > 0.02;
  if (wantNitro && !state.nitroOn) audio.nitroOn();
  state.nitroOn = wantNitro;
  let target = cruise, accel = 10;
  if (held('ArrowUp', 'KeyW')) { target = cruise + 16; accel = 13; }
  if (held('ArrowDown', 'KeyS', 'KeyZ')) { target = 9; accel = 26; }
  if (state.nitroOn) { target = cruise + 32; accel = 30; state.nitro = Math.max(0, state.nitro - dt * 0.32); }
  else state.nitro = Math.min(1, state.nitro + dt * 0.07);
  state.speed += THREE.MathUtils.clamp(target - state.speed, -accel * dt, accel * dt);

  // --- move
  const grip = 0.35 + Math.min(1, state.speed / 25) * 0.65;
  state.z += state.steer * 9 * grip * dt;
  if (Math.abs(state.z) > ROAD_HALF) {
    state.z = Math.sign(state.z) * ROAD_HALF;
    state.speed *= 1 - dt * 1.5;
    state.shake = Math.max(state.shake, 0.15);
    if (state.scrapeCd <= 0) { audio.scrape(); state.scrapeCd = 0.4; }
  }
  state.scrapeCd -= dt;
  state.x += state.speed * dt;
  state.distance = state.x;
  p.position.set(state.x, 0, state.z);
  p.rotation.y = -state.steer * 0.16;
  p.rotation.x = state.steer * 0.05;

  // wheels + flames + brake light
  state.wheelAngle -= (state.speed * dt) / 0.3;
  world.wheels.forEach((w) => w.set(state.wheelAngle));
  world.flames.forEach((f) => { f.visible = state.nitroOn; f.scale.set(0.8 + Math.random() * 0.6, 1, 1); });
  if (world.brake) world.brake.emissiveIntensity = held('ArrowDown', 'KeyS', 'KeyZ') ? 3 : 0.6;

  // --- traffic, collisions, scoring
  spawnTraffic();
  updateTraffic(dt);
  const oncoming = state.z < 0;
  const mult = oncoming && state.speed > 20 ? 2 : 1;
  if (mult === 2) state.oncomingTime += dt;
  state.score += state.speed * dt * mult;

  for (const c of world.traffic) {
    if (!c.active) continue;
    const dx = Math.abs(c.x - state.x), dz = Math.abs(c.z - state.z);
    if (dx < CAR_HALF_L * 2 && dz < CAR_HALF_W * 2) { crash(c); return; }
    if (!c.passed && c.x < state.x - CAR_HALF_L * 2) {
      c.passed = true;
      if (dz < 1.9) {
        const bonus = 100 * mult;
        state.score += bonus; state.nearMisses++;
        state.nitro = Math.min(1, state.nitro + 0.12);
        popup(`NEAR MISS +${bonus}`);
        phoneEvent('nearmiss', { bonus });
        audio.nearMiss();
      }
    }
  }

  // --- world recycling
  for (const t of world.tiles) if (t.position.x + 60 < state.x - 40) t.position.x += ROAD_TILE * world.tiles.length;
  world.ground.position.x = state.x;
  placeTrees(false);

  audio.engine(state.speed, state.nitroOn, true);
}

function crash(car) {
  phoneEvent('crash');
  state.mode = 'crashed';
  state.crashT = 0;
  state.shake = 0.9;
  state.crashSpin = (Math.random() < 0.5 ? -1 : 1) * (4 + Math.random() * 3);
  audio.crash();
  audio.engine(0, false, false);
  // debris in both cars' colours
  const geo = new THREE.BoxGeometry(0.25, 0.25, 0.25);
  const colors = [0xd62828, car.color, 0x222222, 0xffd36b];
  for (let i = 0; i < 40; i++) {
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: colors[i % colors.length], roughness: 0.6 }));
    m.position.set((state.x + car.x) / 2, 0.8, (state.z + car.z) / 2);
    m.castShadow = true;
    scene.add(m);
    state.debris.push({ mesh: m, v: new THREE.Vector3((Math.random() - 0.3) * 18, 4 + Math.random() * 9, (Math.random() - 0.5) * 14), r: new THREE.Vector3(Math.random() * 9, Math.random() * 9, Math.random() * 9) });
  }
  car.v *= 0.2;
}

function updateCrash(dt) {
  state.crashT += dt;
  state.speed *= 1 - dt * 2.5;
  state.x += state.speed * dt;
  const p = world.player;
  p.position.x = state.x;
  p.rotation.y += state.crashSpin * dt * Math.max(0, 1 - state.crashT);
  for (const d of state.debris) {
    d.v.y -= 25 * dt;
    d.mesh.position.addScaledVector(d.v, dt);
    if (d.mesh.position.y < 0.12) { d.mesh.position.y = 0.12; d.v.multiplyScalar(0.5); d.v.y = Math.abs(d.v.y) * 0.3; }
    d.mesh.rotation.x += d.r.x * dt; d.mesh.rotation.y += d.r.y * dt;
  }
  updateTraffic(dt);
  if (state.crashT > 1.4 && state.mode === 'crashed') gameOver();
}

function gameOver() {
  state.mode = 'over';
  const score = Math.floor(state.score);
  const isBest = score > best;
  state.newBest = isBest;
  if (isBest) { best = score; try { localStorage.setItem('airhighway.best', String(best)); } catch (_) { /* ignore */ } }
  ui.best.textContent = best.toLocaleString();
  ui.overScore.textContent = score.toLocaleString();
  ui.overDetail.textContent = `${Math.floor(state.distance).toLocaleString()} m · ${state.nearMisses} near misses · ${Math.round(state.oncomingTime)} s oncoming`;
  ui.overBest.textContent = isBest ? '★ New best!' : `Best: ${best.toLocaleString()}`;
  ui.over.hidden = false;
}

// ------------------------------------------------------------------ camera + HUD + loop
function updateCamera(dt) {
  const p = world.player.position;
  const speedK = Math.min(1, state.speed / 60);
  const desired = new THREE.Vector3(p.x - 8.5 - speedK * 1.5, 3.6 + speedK * 0.4, p.z * 0.55);
  camPos.lerp(desired, 1 - Math.exp(-dt * 6));
  camera.position.copy(camPos);
  if (state.shake > 0) {
    camera.position.x += (Math.random() - 0.5) * state.shake;
    camera.position.y += (Math.random() - 0.5) * state.shake;
    state.shake = Math.max(0, state.shake - dt * 1.5);
  }
  camLook.set(p.x + 12, 0.8, p.z * 0.7);
  camera.lookAt(camLook);
  const fov = 60 + speedK * 16 + (state.nitroOn ? 6 : 0);
  if (Math.abs(camera.fov - fov) > 0.05) { camera.fov += (fov - camera.fov) * Math.min(1, dt * 4); camera.updateProjectionMatrix(); }
  sun.position.set(p.x + 20, 40, p.z + 25);
  sun.target.position.set(p.x + 10, 0, p.z);
}

let hudT = 0;
function updateHud(dt) {
  hudT += dt;
  if (hudT < 0.05) return;
  hudT = 0;
  ui.score.textContent = Math.floor(state.score).toLocaleString();
  ui.dist.textContent = `${Math.floor(state.distance).toLocaleString()} m`;
  ui.speed.textContent = Math.round(state.speed * 3.6);
  ui.nitro.style.width = `${Math.round(state.nitro * 100)}%`;
  ui.nitro.classList.toggle('active', state.nitroOn);
  ui.mult.hidden = !(state.z < 0 && state.speed > 20 && state.mode === 'play');
  if (performance.now() - input.lastMouse > 1500) remoteCursor.classList.remove('on');
  ui.hint.textContent = state.inputMode === 'wheel' ? 'Steering: phone wheel' : state.inputMode === 'mouse' ? 'Steering: pointer (air mouse)' : 'Steering: keys / tilt';
}

function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (state.mode === 'play') update(dt);
  else if (state.mode === 'crashed') updateCrash(dt);
  else if (state.mode === 'start') {
    // Attract mode: cruise slowly behind the start screen.
    state.x += 14 * dt; world.player.position.x = state.x; state.speed = 14;
    state.wheelAngle -= (14 * dt) / 0.3; world.wheels.forEach((w) => w.set(state.wheelAngle));
    for (const t of world.tiles) if (t.position.x + 60 < state.x - 40) t.position.x += ROAD_TILE * world.tiles.length;
    world.ground.position.x = state.x; placeTrees(false);
  }
  if (state.mode !== 'play' && state.mode !== 'loading') audio.engine(state.mode === 'start' ? 0 : state.speed, false, false);
  if (state.mode !== 'loading') { updateCamera(dt); updateHud(dt); sendHud(false); }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

// For automated tests.
window.__airHighway = { state, world, keys, remoteKeys, phoneHost };

loadWorld().then(() => {
  ui.loading.hidden = true;
  state.mode = 'start';
  requestAnimationFrame(frame);
}).catch((e) => {
  console.error(e);
  ui.loading.textContent = 'Could not load the highway model. Check your connection and reload.';
});

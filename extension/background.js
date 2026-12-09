/* Air Remote service worker.
 * The network (relay WebSocket + direct WebRTC link) lives in offscreen.js, because service
 * workers can't use WebRTC. This worker receives phone input from it over a port and turns it
 * into real input in the active tab via the Chrome DevTools Protocol (chrome.debugger), so pages
 * get trusted events. Falls back to synthetic DOM events (content.js) when the debugger can't be used.
 */
importScripts('config.js', 'keymap.js');

const { keyInfo, MOD_BITS } = self.AirKeys;

// ------------------------------------------------------------------ state
const state = {
  phase: 'idle',        // idle | connecting | waiting | connected | error
  room: null,
  error: null,
  phone: false,
  net: 'none',          // none | relay | direct
  tabTitle: '',
  inputMode: 'debugger' // debugger | fallback | blocked
};
let relayUrl = null;
let remoteUrl = null;
let netPort = null;
let portWaiters = [];

let currentTabId = null;
let currentTab = null;             // cached {id, url} so input handling never waits on chrome.tabs.get
let attachedTabId = null;
let debuggerRefused = false;       // user pressed "Cancel" on Chrome's debugging bar
const fallbackTabs = new Set();    // tabs where attach failed
const viewports = new Map();       // tabId -> {w, h, t}
const cursors = new Map();         // tabId -> {x, y}
let buttonsMask = 0;               // 1 left, 2 right
let modifiers = 0;
const heldKeys = new Set();
let lastClick = { t: 0, x: 0, y: 0, count: 0 };
let prevWindowState = 'maximized';

async function getConfig() {
  const d = self.AIR_REMOTE_CONFIG;
  const s = await chrome.storage.local.get(['relayUrl', 'remoteUrl']);
  return {
    relayUrl: (s.relayUrl || d.RELAY_URL).replace(/\/$/, ''),
    remoteUrl: (s.remoteUrl || d.REMOTE_URL).replace(/\/$/, ''),
  };
}

function publicState() {
  return {
    ...state,
    link: state.room && remoteUrl ? `${remoteUrl}/?room=${state.room}` : null,
    relayUrl, remoteUrl,
  };
}

function broadcast() {
  chrome.runtime.sendMessage({ type: 'state', state: publicState() }).catch(() => {});
  const badge = state.phone ? 'ON' : state.phase === 'waiting' || state.phase === 'connecting' ? '…' : '';
  chrome.action.setBadgeText({ text: badge }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: state.phone ? '#1f9d55' : '#6b7280' }).catch(() => {});
}

function setState(patch) {
  Object.assign(state, patch);
  broadcast();
}

function randomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => chars[x % chars.length]).join('');
}
function randomId() {
  return 'h' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ offscreen network document
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WEB_RTC'],
      justification: 'Keeps the phone connection (relay WebSocket and peer-to-peer WebRTC data channel) open.',
    });
  } catch (e) {
    if (!/single offscreen|already/i.test(String(e && e.message))) throw e;
  }
}

function waitForPort() {
  if (netPort) return Promise.resolve(netPort);
  return new Promise((res) => portWaiters.push(res));
}

function netSend(msg) {
  if (netPort) try { netPort.postMessage(msg); } catch (_) { /* reconnecting */ }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'net') return;
  netPort = port;
  port.onMessage.addListener(onNet);
  port.onDisconnect.addListener(() => { if (netPort === port) netPort = null; });
  portWaiters.splice(0).forEach((r) => r(port));
});

async function onNet(msg) {
  switch (msg && msg.ev) {
    case 'in':
      handleInput(msg.m).catch((e) => console.warn('input failed', e));
      break;
    case 'state': {
      const s = msg.state;
      if (state.phase === 'idle') return;
      if (!s.room) {
        // Offscreen document was (re)created without a room: hand it the current session.
        const sess = await chrome.storage.session.get(['active']);
        if (sess.active) startNetwork();
        return;
      }
      const wasPhone = state.phone;
      const phase = s.phone ? 'connected' : s.joined ? 'waiting' : 'connecting';
      setState({ phase, room: s.room, phone: !!s.phone, net: s.link, error: s.error || null });
      if (s.phone && !wasPhone) onPhoneConnected();
      else if (!s.phone && wasPhone) onPhoneLeft();
      break;
    }
    case 'room-taken': {
      const room = randomCode();
      await chrome.storage.session.set({ room });
      startNetwork();
      break;
    }
  }
}

async function onPhoneConnected() {
  await refreshCurrentTab();
  await attachTo(currentTabId);
  sendStatus();
  showCursor();
}

async function onPhoneLeft() {
  releaseEverything();
  hideCursor();
  await detach();
}

// ------------------------------------------------------------------ lifecycle
async function startNetwork() {
  const s = await chrome.storage.session.get(['room', 'hostId']);
  const room = s.room || randomCode();
  const hostId = s.hostId || randomId();
  await chrome.storage.session.set({ room, hostId });
  await ensureOffscreen();
  await waitForPort();
  netSend({ cmd: 'start', relayUrl, room, hostId });
  return room;
}

async function start() {
  const cfg = await getConfig();
  relayUrl = cfg.relayUrl;
  remoteUrl = cfg.remoteUrl;
  await chrome.storage.session.set({ active: true });
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  if (state.phase === 'idle' || state.phase === 'error') setState({ phase: 'connecting', error: null });
  const room = await startNetwork();
  if (!state.room) setState({ room });
  return publicState();
}

async function stop() {
  await chrome.storage.session.set({ active: false, room: null });
  chrome.alarms.clear('keepalive');
  releaseEverything();
  hideCursor();
  netSend({ cmd: 'stop' });
  try { await chrome.offscreen.closeDocument(); } catch (_) { /* none open */ }
  netPort = null;
  await detach();
  setState({ phase: 'idle', room: null, phone: false, net: 'none', error: null });
  return publicState();
}

// Resume after the service worker was suspended and restarted.
(async () => {
  const s = await chrome.storage.session.get(['active']);
  if (s.active) start();
})();

chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== 'keepalive') return;
  const s = await chrome.storage.session.get(['active']);
  if (!s.active) { chrome.alarms.clear('keepalive'); return; }
  await ensureOffscreen();
  netSend({ cmd: 'state' });
});

// ------------------------------------------------------------------ popup messaging
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg && msg.cmd) {
      case 'start': return reply(await start());
      case 'stop': return reply(await stop());
      case 'state': {
        if (!relayUrl) { const c = await getConfig(); relayUrl = c.relayUrl; remoteUrl = c.remoteUrl; }
        return reply(publicState());
      }
      case 'saveConfig': {
        await chrome.storage.local.set({ relayUrl: msg.relayUrl || '', remoteUrl: msg.remoteUrl || '' });
        const wasActive = state.phase !== 'idle';
        if (wasActive) await stop();
        const c = await getConfig(); relayUrl = c.relayUrl; remoteUrl = c.remoteUrl;
        return reply(publicState());
      }
      default: return reply(null);
    }
  })();
  return true;
});

// ------------------------------------------------------------------ tab tracking
async function refreshCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) currentTabId = tab.id;
  return tab;
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  currentTabId = tabId;
  if (!state.phone) return;
  releaseEverything();
  await attachTo(tabId);
  sendStatus();
  showCursor();
});

chrome.windows.onFocusChanged.addListener(async (winId) => {
  if (winId === chrome.windows.WINDOW_ID_NONE) return;
  const [tab] = await chrome.tabs.query({ active: true, windowId: winId });
  if (!tab || tab.id === currentTabId) return;
  currentTabId = tab.id;
  if (!state.phone) return;
  releaseEverything();
  await attachTo(tab.id);
  sendStatus();
  showCursor();
});

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.url && currentTab && currentTab.id === tabId) currentTab.url = info.url;
  if (tabId !== currentTabId || !state.phone) return;
  if (info.status === 'complete' || info.title) {
    viewports.delete(tabId);
    if (info.status === 'complete' && attachedTabId !== tabId) await attachTo(tabId);
    sendStatus();
    if (info.status === 'complete') showCursor();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  viewports.delete(tabId); cursors.delete(tabId); fallbackTabs.delete(tabId);
  if (attachedTabId === tabId) attachedTabId = null;
});

async function sendStatus() {
  if (!currentTabId) return;
  try {
    const tab = await chrome.tabs.get(currentTabId);
    currentTab = { id: tab.id, url: tab.url || tab.pendingUrl || '' };
    const mode = inputModeFor(tab);
    state.inputMode = mode;
    state.tabTitle = tab.title || tab.url || '';
    broadcast();
    if (!state.phone) return;
    netSend({ cmd: 'send', obj: {
      type: 'host:status',
      title: mode === 'blocked' ? 'Chrome page — only the bottom buttons work here' : (tab.title || tab.url || 'Untitled tab'),
      url: tab.url || '',
      fallback: mode === 'fallback',
    } });
  } catch (_) { /* tab gone */ }
}

// ------------------------------------------------------------------ debugger
function isRestricted(url) {
  return !url || /^(chrome|chrome-extension|edge|devtools|about|view-source|chrome-search):/i.test(url)
    || /^https:\/\/chromewebstore\.google\.com\//i.test(url) || /^https:\/\/chrome\.google\.com\/webstore/i.test(url);
}

function inputModeFor(tab) {
  if (!tab || isRestricted(tab.url || tab.pendingUrl)) return 'blocked';
  if (debuggerRefused || fallbackTabs.has(tab.id) || attachedTabId !== tab.id) return 'fallback';
  return 'debugger';
}

async function attachTo(tabId) {
  if (tabId == null) return false;
  if (attachedTabId === tabId) return true;
  await detach();
  if (debuggerRefused || fallbackTabs.has(tabId)) return false;
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch (_) { return false; }
  if (isRestricted(tab.url || tab.pendingUrl)) return false;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabId = tabId;
    return true;
  } catch (e) {
    console.warn('debugger attach failed, using fallback', e && e.message);
    fallbackTabs.add(tabId);
    return false;
  }
}

async function detach() {
  const id = attachedTabId;
  attachedTabId = null;
  if (id == null) return;
  try { await chrome.debugger.detach({ tabId: id }); } catch (_) { /* already gone */ }
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === attachedTabId) attachedTabId = null;
  if (reason === 'canceled_by_user') {
    // The user dismissed Chrome's "is debugging this browser" bar: respect it and use the fallback.
    debuggerRefused = true;
    sendStatus();
  }
});

function cdp(method, params) {
  return chrome.debugger.sendCommand({ tabId: attachedTabId }, method, params);
}

async function viewport(tabId) {
  const v = viewports.get(tabId);
  if (v && Date.now() - v.t < 3000) return v;
  let w = 1280, h = 720;
  try {
    if (attachedTabId === tabId) {
      const r = await cdp('Runtime.evaluate', { expression: '[innerWidth, innerHeight]', returnByValue: true });
      [w, h] = r.result.value;
    } else {
      const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: () => [innerWidth, innerHeight] });
      [w, h] = res.result;
    }
  } catch (_) {
    try { const tab = await chrome.tabs.get(tabId); w = tab.width || w; h = tab.height || h; } catch (_) { /* ignore */ }
  }
  const out = { w, h, t: Date.now() };
  viewports.set(tabId, out);
  return out;
}

async function cursorFor(tabId) {
  let c = cursors.get(tabId);
  if (!c) {
    const v = await viewport(tabId);
    c = { x: Math.round(v.w / 2), y: Math.round(v.h / 2) };
    cursors.set(tabId, c);
  }
  return c;
}

// ------------------------------------------------------------------ input handling
async function handleInput(msg) {
  if (!msg || typeof msg.t !== 'string') return;
  if (msg.t === 'act') return browserAction(msg.a);

  const tabId = currentTabId;
  if (tabId == null) return;
  let tab = currentTab && currentTab.id === tabId ? currentTab : null;
  if (!tab) {
    try { const t = await chrome.tabs.get(tabId); tab = currentTab = { id: t.id, url: t.url || t.pendingUrl || '' }; } catch (_) { return; }
  }
  const mode = inputModeFor(tab);
  if (mode === 'blocked') return;
  if (mode === 'fallback' && !debuggerRefused && !fallbackTabs.has(tabId)) {
    // Not attached yet (e.g. tab just loaded) — try once more.
    if (await attachTo(tabId)) return handleInput(msg);
  }
  const useCdp = inputModeFor(tab) === 'debugger';

  switch (msg.t) {
    case 'move': {
      const v = await viewport(tabId);
      const c = await cursorFor(tabId);
      c.x = clamp(c.x + num(msg.dx), 0, v.w - 1);
      c.y = clamp(c.y + num(msg.dy), 0, v.h - 1);
      if (useCdp) {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, buttons: buttonsMask, button: buttonName(buttonsMask), modifiers });
      } else {
        await toContent(tabId, { type: 'input', msg: { t: 'move' }, x: c.x, y: c.y, buttons: buttonsMask });
      }
      drawCursor(tabId, c);
      return;
    }
    case 'click': {
      const b = msg.b === 'right' ? 'right' : 'left';
      const bit = b === 'right' ? 2 : 1;
      const c = await cursorFor(tabId);
      const down = msg.s === 'down';
      if (down) buttonsMask |= bit; else buttonsMask &= ~bit;
      let clickCount = 1;
      if (down) {
        const now = Date.now();
        if (now - lastClick.t < 450 && Math.abs(c.x - lastClick.x) < 8 && Math.abs(c.y - lastClick.y) < 8) clickCount = lastClick.count + 1;
        lastClick = { t: now, x: c.x, y: c.y, count: clickCount };
      } else {
        clickCount = lastClick.count || 1;
      }
      if (useCdp) {
        await cdp('Input.dispatchMouseEvent', { type: down ? 'mousePressed' : 'mouseReleased', x: c.x, y: c.y, button: b, buttons: buttonsMask, clickCount, modifiers });
      } else {
        await toContent(tabId, { type: 'input', msg: { t: 'click', b, s: msg.s }, x: c.x, y: c.y, buttons: buttonsMask });
      }
      drawCursor(tabId, c, buttonsMask !== 0);
      return;
    }
    case 'scroll': {
      const c = await cursorFor(tabId);
      const dx = clamp(num(msg.dx), -2000, 2000), dy = clamp(num(msg.dy), -2000, 2000);
      if (useCdp) await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: dx, deltaY: dy, modifiers });
      else await toContent(tabId, { type: 'input', msg: { t: 'scroll', dx, dy }, x: c.x, y: c.y });
      return;
    }
    case 'key':
      return key(tabId, String(msg.k), msg.s === 'down', useCdp);
    case 'press':
      await key(tabId, String(msg.k), true, useCdp);
      return key(tabId, String(msg.k), false, useCdp);
    case 'text': {
      const text = String(msg.v || '').slice(0, 2000);
      if (!text) return;
      if (useCdp) await cdp('Input.insertText', { text });
      else await toContent(tabId, { type: 'input', msg: { t: 'text', v: text } });
      return;
    }
  }
}

async function key(tabId, code, down, useCdp) {
  const info = keyInfo(code, (modifiers & 8) !== 0);
  if (!info) return;
  if (down) {
    if (heldKeys.has(code)) return; // ignore duplicate downs
    heldKeys.add(code);
    if (MOD_BITS[code]) modifiers |= MOD_BITS[code];
  } else {
    if (!heldKeys.delete(code)) return;
    if (MOD_BITS[code]) modifiers &= ~MOD_BITS[code];
  }
  if (useCdp) {
    // A text-producing keyDown also fires keypress/input; Ctrl/Alt combos must not insert text.
    const producesText = down && info.text && !(modifiers & (2 | 1));
    await cdp('Input.dispatchKeyEvent', {
      type: down ? (producesText ? 'keyDown' : 'rawKeyDown') : 'keyUp',
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      text: producesText ? info.text : undefined,
      unmodifiedText: producesText ? info.text : undefined,
      location: info.location,
      modifiers,
    });
  } else {
    await toContent(tabId, { type: 'input', msg: { t: 'key', s: down ? 'down' : 'up' }, info, modifiers });
  }
}

function releaseEverything() {
  const tabId = currentTabId;
  const useCdp = attachedTabId != null && attachedTabId === tabId;
  for (const code of Array.from(heldKeys)) key(tabId, code, false, useCdp).catch(() => {});
  heldKeys.clear();
  if (buttonsMask && tabId != null) {
    const c = cursors.get(tabId);
    if (c && useCdp) {
      if (buttonsMask & 1) cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: 1 }).catch(() => {});
      if (buttonsMask & 2) cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'right', buttons: 0, clickCount: 1 }).catch(() => {});
    }
  }
  buttonsMask = 0;
  modifiers = 0;
}

async function browserAction(a) {
  const tab = await refreshCurrentTab();
  if (!tab) return;
  try {
    switch (a) {
      case 'back': await chrome.tabs.goBack(tab.id); break;
      case 'forward': await chrome.tabs.goForward(tab.id); break;
      case 'reload': await chrome.tabs.reload(tab.id); break;
      case 'prevTab':
      case 'nextTab': {
        const tabs = await chrome.tabs.query({ windowId: tab.windowId });
        tabs.sort((x, y) => x.index - y.index);
        const i = tabs.findIndex((t) => t.id === tab.id);
        const next = tabs[(i + (a === 'nextTab' ? 1 : -1) + tabs.length) % tabs.length];
        if (next) await chrome.tabs.update(next.id, { active: true });
        break;
      }
      case 'fullscreen': {
        const win = await chrome.windows.get(tab.windowId);
        if (win.state === 'fullscreen') await chrome.windows.update(win.id, { state: prevWindowState === 'fullscreen' ? 'maximized' : prevWindowState });
        else { prevWindowState = win.state; await chrome.windows.update(win.id, { state: 'fullscreen' }); }
        viewports.delete(tab.id);
        break;
      }
    }
  } catch (e) {
    console.warn('action failed', a, e && e.message);
  }
}

// ------------------------------------------------------------------ content script bridge (cursor + fallback)
async function toContent(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (_) {
    // Content script missing (tab opened before install) — inject and retry once.
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (_) { return null; }
  }
}

let drawQueued = null;
function drawCursor(tabId, c, pressed) {
  // Coalesce cursor redraws to one message per frame-ish.
  drawQueued = { tabId, x: c.x, y: c.y, pressed: !!pressed || buttonsMask !== 0 };
}
setInterval(() => {
  if (!drawQueued) return;
  const d = drawQueued; drawQueued = null;
  chrome.tabs.sendMessage(d.tabId, { type: 'cursor', x: d.x, y: d.y, pressed: d.pressed }).catch(() => {});
}, 16);

async function showCursor() {
  if (currentTabId == null || !state.phone) return;
  const c = await cursorFor(currentTabId);
  await toContent(currentTabId, { type: 'cursor', x: c.x, y: c.y, pressed: false });
}

function hideCursor() {
  if (currentTabId != null) chrome.tabs.sendMessage(currentTabId, { type: 'cursor-hide' }).catch(() => {});
}

// ------------------------------------------------------------------ utils
function num(v) { v = Number(v); return Number.isFinite(v) ? v : 0; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function buttonName(mask) { return mask & 1 ? 'left' : mask & 2 ? 'right' : 'none'; }

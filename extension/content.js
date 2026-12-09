/* Air Remote content script: draws the remote's virtual cursor and, when the debugger
 * can't be used, replays input as synthetic DOM events (some games ignore those). */
(() => {
  if (window.__airRemoteLoaded) return;
  window.__airRemoteLoaded = true;

  let cursorEl = null;
  let hideTimer = null;
  let last = { x: 0, y: 0 };

  function ensureCursor() {
    if (cursorEl && cursorEl.isConnected) return cursorEl;
    cursorEl = document.createElement('div');
    cursorEl.setAttribute('aria-hidden', 'true');
    cursorEl.style.cssText = [
      'position:fixed', 'left:0', 'top:0', 'width:28px', 'height:28px', 'margin:-3px 0 0 -3px',
      'pointer-events:none', 'z-index:2147483647', 'transition:opacity .25s', 'will-change:transform',
      'filter:drop-shadow(0 1px 2px rgba(0,0,0,.6))',
    ].join(';');
    cursorEl.innerHTML =
      '<svg width="28" height="28" viewBox="0 0 28 28"><path d="M3 2 L3 22 L8.5 17 L12.5 26 L16 24.5 L12 15.5 L19.5 15.5 Z" fill="#4cc2ff" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    (document.body || document.documentElement).appendChild(cursorEl);
    return cursorEl;
  }

  function placeCursor(x, y, pressed) {
    last = { x, y };
    const el = ensureCursor();
    el.style.transform = `translate(${x}px, ${y}px) scale(${pressed ? 0.85 : 1})`;
    el.style.opacity = '1';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (cursorEl) cursorEl.style.opacity = '0.25'; }, 4000);
  }

  // ---------------------------------------------------------------- fallback input
  const target = () => document.activeElement && document.activeElement !== document.documentElement ? document.activeElement : (document.body || document.documentElement);

  function mouse(type, x, y, button, buttons) {
    const el = document.elementFromPoint(x, y) || document.body;
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y, button, buttons, view: window };
    const ptype = { mousedown: 'pointerdown', mouseup: 'pointerup', mousemove: 'pointermove' }[type];
    if (ptype) el.dispatchEvent(new PointerEvent(ptype, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent(type, init));
    return el;
  }

  function keyEvent(type, info, modifiers) {
    const ev = new KeyboardEvent(type, {
      key: info.key, code: info.code, location: info.location, bubbles: true, cancelable: true, composed: true,
      shiftKey: !!(modifiers & 8), ctrlKey: !!(modifiers & 2), altKey: !!(modifiers & 1),
    });
    // keyCode/which are read-only on synthetic events; many games still use them.
    Object.defineProperty(ev, 'keyCode', { get: () => info.keyCode });
    Object.defineProperty(ev, 'which', { get: () => info.keyCode });
    const t = target();
    const ok = t.dispatchEvent(ev);
    if (type === 'keydown' && ok && info.text && info.text !== '\r' && isEditable(t)) insertText(info.text);
    if (type === 'keydown' && ok && info.key === 'Backspace' && isEditable(t)) document.execCommand('delete');
  }

  function isEditable(el) {
    return el && (el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName));
  }
  function insertText(text) {
    const t = target();
    if (!isEditable(t)) return;
    if (!document.execCommand('insertText', false, text) && 'value' in t) {
      t.value += text;
      t.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  let downEl = null;
  function fallback(m) {
    const { msg } = m;
    switch (msg.t) {
      case 'move':
        mouse('mousemove', m.x, m.y, 0, m.buttons || 0);
        break;
      case 'click': {
        const button = msg.b === 'right' ? 2 : 0;
        if (msg.s === 'down') {
          downEl = mouse('mousedown', m.x, m.y, button, m.buttons);
          if (downEl && downEl.focus) try { downEl.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
        } else {
          const el = mouse('mouseup', m.x, m.y, button, m.buttons);
          if (button === 0 && el === downEl) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: m.x, clientY: m.y, view: window }));
          if (button === 2) el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: m.x, clientY: m.y, button: 2, view: window }));
          downEl = null;
        }
        break;
      }
      case 'scroll': {
        const el = document.elementFromPoint(m.x, m.y) || document.body;
        const ok = el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: msg.dx, deltaY: msg.dy, clientX: m.x, clientY: m.y }));
        if (ok) scrollNearest(el, msg.dx, msg.dy);
        break;
      }
      case 'key':
        keyEvent(msg.s === 'down' ? 'keydown' : 'keyup', m.info, m.modifiers || 0);
        break;
      case 'text':
        insertText(msg.v);
        break;
    }
  }

  function scrollNearest(el, dx, dy) {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY + cs.overflowX) && (n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth)) {
        n.scrollBy(dx, dy);
        return;
      }
    }
    window.scrollBy(dx, dy);
  }

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (!m) return;
    if (m.type === 'cursor') placeCursor(m.x, m.y, m.pressed);
    else if (m.type === 'cursor-hide') { if (cursorEl) cursorEl.remove(); cursorEl = null; }
    else if (m.type === 'input') {
      if (typeof m.x === 'number') placeCursor(m.x, m.y, !!m.buttons);
      try { fallback(m); } catch (e) { console.warn('[Air Remote]', e); }
    }
    reply(true);
  });

  addEventListener('resize', () => { if (cursorEl) placeCursor(Math.min(last.x, innerWidth - 1), Math.min(last.y, innerHeight - 1)); });
})();

// KeyboardEvent.code -> what Chrome DevTools Protocol needs to synthesize a real key press.
// windowsVirtualKeyCode drives `keyCode`/`which`, which many older games still read.
(function (g) {
  const MAP = {
    ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39],
    Space: [' ', 32, ' '], Enter: ['Enter', 13, '\r'], Escape: ['Escape', 27], Tab: ['Tab', 9], Backspace: ['Backspace', 8],
    ShiftLeft: ['Shift', 16], ControlLeft: ['Control', 17], AltLeft: ['Alt', 18],
    PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], Home: ['Home', 36], End: ['End', 35], Delete: ['Delete', 46],
  };
  for (let c = 65; c <= 90; c++) {
    const l = String.fromCharCode(c).toLowerCase();
    MAP['Key' + l.toUpperCase()] = [l, c, l];
  }
  for (let d = 0; d <= 9; d++) MAP['Digit' + d] = [String(d), 48 + d, String(d)];

  const MOD_BITS = { ShiftLeft: 8, ControlLeft: 2, AltLeft: 1 };

  /** Returns {key, code, keyCode, text, location} or null for unknown codes. */
  function keyInfo(code, shift) {
    const m = MAP[code];
    if (!m) return null;
    let [key, keyCode, text] = m;
    if (shift && text && /^[a-z]$/.test(text)) { key = key.toUpperCase(); text = text.toUpperCase(); }
    const location = /Left$/.test(code) && MOD_BITS[code] ? 1 : 0;
    return { key, code, keyCode, text: text || '', location };
  }

  g.AirKeys = { keyInfo, MOD_BITS };
})(self);

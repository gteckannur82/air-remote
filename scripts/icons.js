// Renders the extension's PNG icons (no dependencies): gradient rounded tile with a phone and signal arcs.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, px) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// signed distance helpers in a 128-unit space
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r, qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
const A = [0x4c, 0xc2, 0xff], B = [0x7c, 0x5c, 0xff], BG = [0x0d, 0x11, 0x17];

function shade(x, y) {
  // returns [r,g,b,a] for a point in 128-space
  const tile = sdRoundRect(x, y, 64, 64, 64, 64, 30);
  if (tile > 0) return null;
  const t = (x + y) / 256;
  const grad = A.map((v, i) => v + (B[i] - v) * t);
  const phone = Math.abs(sdRoundRect(x, y, 64, 64, 24, 46, 12)) - 3.5;
  const btn = Math.hypot(x - 64, y - 88) - 7;
  let arcs = Infinity;
  for (const [cx, sgn] of [[64, -1], [64, 1]]) {
    const d = Math.hypot(x - cx, y - 56);
    const ring = Math.abs(d - 38) - 3;
    const side = sgn * (x - cx) > 30 && Math.abs(y - 56) < 18 ? ring : Infinity;
    arcs = Math.min(arcs, side);
  }
  if (Math.min(phone, btn, arcs) < 0) return grad;
  return BG;
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const c = shade(((x + (sx + 0.5) / ss) / size) * 128, ((y + (sy + 0.5) / ss) / size) * 128);
      if (c) { r += c[0]; g += c[1]; b += c[2]; a += 1; }
    }
    const i = (y * size + x) * 4;
    if (a) { px[i] = r / a; px[i + 1] = g / a; px[i + 2] = b / a; }
    px[i + 3] = Math.round((a / (ss * ss)) * 255);
  }
  return png(size, px);
}

const out = path.join(__dirname, '..', 'extension', 'icons');
fs.mkdirSync(out, { recursive: true });
for (const s of [16, 32, 48, 128]) fs.writeFileSync(path.join(out, s + '.png'), render(s));
console.log('icons written to', out);

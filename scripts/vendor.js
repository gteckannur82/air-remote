// Copies browser builds of socket.io-client and qrcode-generator into the web page and the extension.
// MV3 extensions cannot load remote scripts, so these files must ship inside the extension folder.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const copies = [
  ['node_modules/socket.io-client/dist/socket.io.min.js', 'web/vendor/socket.io.min.js'],
  ['node_modules/socket.io-client/dist/socket.io.min.js', 'extension/lib/socket.io.min.js'],
  ['node_modules/qrcode-generator/qrcode.js', 'extension/lib/qrcode.js'],
];
for (const [from, to] of copies) {
  const dest = path.join(root, to);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, from), dest);
  console.log('copied', from, '->', to);
}

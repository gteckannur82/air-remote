const $ = (id) => document.getElementById(id);
let current = null;

function send(cmd, extra) {
  return chrome.runtime.sendMessage({ cmd, ...(extra || {}) });
}

function render(s) {
  if (!s) return;
  current = s;
  const active = s.phase !== 'idle' && s.phase !== 'error' || (s.phase === 'error' && s.room);
  $('idle').hidden = !!active;
  $('active').hidden = !active;

  const pill = $('pill');
  const labels = { idle: ['Off', ''], connecting: ['Connecting…', 'warn'], waiting: ['Waiting for phone', 'warn'], connected: [s.phone ? 'Phone connected' : 'Waiting for phone', s.phone ? 'ok' : 'warn'], error: ['Error', 'bad'] };
  const [text, cls] = labels[s.phase] || ['', ''];
  pill.textContent = text;
  pill.className = 'pill ' + cls;

  $('err').hidden = !s.error;
  $('err').textContent = s.error || '';

  $('code').textContent = s.room || '······';
  const qr = $('qr');
  if (s.link && qr.dataset.link !== s.link) {
    const q = qrcode(0, 'M');
    q.addData(s.link);
    q.make();
    qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    qr.dataset.link = s.link;
  }
  qr.classList.toggle('dim', !s.link || s.phase === 'connecting');

  const msg = $('msg');
  if (s.phase === 'connecting') { msg.textContent = 'Connecting to the relay…'; msg.className = 'msg'; }
  else if (s.phone) { msg.textContent = (s.net === 'direct' ? '⚡ Phone connected directly' : '☁ Phone connected via relay') + (s.tabTitle ? ' — controlling: ' + s.tabTitle : ''); msg.className = 'msg ok'; }
  else { msg.textContent = 'Scan with your phone camera, or open the link and type the code.'; msg.className = 'msg'; }

  const note = $('modeNote');
  if (s.phone && s.inputMode === 'fallback') { note.hidden = false; note.textContent = 'Limited mode on this tab: simulated events (some games ignore them). Keep Chrome\'s "debugging this browser" bar open for full control.'; }
  else if (s.phone && s.inputMode === 'blocked') { note.hidden = false; note.textContent = 'Chrome pages can\'t be controlled. Switch to a normal web page.'; }
  else note.hidden = true;

  if (document.activeElement !== $('relayUrl')) $('relayUrl').value = s.relayUrl || '';
  if (document.activeElement !== $('remoteUrl')) $('remoteUrl').value = s.remoteUrl || '';
}

$('startBtn').addEventListener('click', async () => {
  $('startBtn').disabled = true;
  render({ ...(current || {}), phase: 'connecting', error: null });
  render(await send('start'));
  $('startBtn').disabled = false;
});
$('stopBtn').addEventListener('click', async () => render(await send('stop')));
$('copyBtn').addEventListener('click', async () => {
  if (!current || !current.link) return;
  await navigator.clipboard.writeText(current.link);
  $('copyBtn').textContent = 'Copied!';
  setTimeout(() => { $('copyBtn').textContent = 'Copy link'; }, 1200);
});
$('saveCfg').addEventListener('click', async () => {
  render(await send('saveConfig', { relayUrl: $('relayUrl').value.trim(), remoteUrl: $('remoteUrl').value.trim() }));
});
$('resetCfg').addEventListener('click', async () => {
  render(await send('saveConfig', { relayUrl: '', remoteUrl: '' }));
});

chrome.runtime.onMessage.addListener((m) => { if (m && m.type === 'state') render(m.state); });
send('state').then(render);

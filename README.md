# Air Remote

Use your phone as a gyro **air remote** for Chrome: point-and-tilt air mouse, tilt-to-keys for games, and an on-screen gamepad, all controlling the active browser tab.

```
Phone (web page on Vercel) ──socket.io──▶ Relay (Node on Render) ──socket.io──▶ Chrome extension ──▶ active tab
```

| Part | Folder | Hosted on |
|---|---|---|
| Phone controller (HTML/JS) | `web/` | Vercel — https://air-remote-gamma.vercel.app |
| Relay (Node + Express + Socket.IO) | `server/` | Render — https://air-remote-relay.onrender.com (Vercel can't keep WebSockets open) |
| Receiver (Chrome MV3 extension) | `extension/` | Loaded unpacked in your Chrome |

## Use it

1. **Install the extension** (one time): open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `extension/` folder.
2. Open the game or page you want to control, click the **Air Remote** toolbar icon, and press **Start remote**.
3. Scan the QR code with your phone (or open the phone link and type the 6-character code). Tap **Connect** and allow motion access.
4. Pick a mode on the phone:
   - **Air mouse** — hold the phone like a remote and point/tilt to move the cursor. L/R buttons click, the strip scrolls, *Hold to pause* lets you re-center (like lifting a mouse). The big pad also works as a touchpad: drag to move, tap to click, two-finger tap to right-click, two-finger drag to scroll.
   - **Tilt keys** — tilt left/right (and optionally forward/back) to hold Arrow keys or WASD. Press **Calibrate** while holding the phone in its neutral position.
   - **Gamepad** — 8-way D-pad (arrows) + A/B/X/Y + Start/Select. Remap the buttons in ⚙ Settings.
   - Bottom bar: Back, Forward, Reload, previous/next tab, fullscreen, keyboard (type text into the page).

The test page at `/test` on the phone site (`https://air-remote-gamma.vercel.app/test`) shows every key/click the remote produces. Open it **on your computer** to check the setup.

### About the "Air Remote started debugging this browser" bar
The extension sends input through Chrome's debugger API, so pages and games receive **real (trusted)** keyboard and mouse events. Chrome shows that bar while the phone is connected. It goes away when the phone disconnects or you press Stop. If you click *Cancel* on the bar, the extension switches to a limited mode using simulated events, which some games ignore. Chrome's own pages (`chrome://…`, the Web Store) can't be controlled, but the bottom-bar buttons still work there.

## Run locally

```bash
npm install            # dev deps for vendoring
npm run vendor         # copies socket.io-client + qrcode into web/vendor and extension/lib
cd server && npm install && node index.js      # relay on :3000
npx http-server web -p 8080 -c-1               # phone page on :8080
```

In the extension popup, open **Server settings** and set the relay to `http://localhost:3000` and the phone page to `http://<your-PC-LAN-IP>:8080`. Phones only give motion sensors to HTTPS pages (iOS especially), so for gyro testing use the deployed Vercel URL, or tunnel the phone page over HTTPS.

## Deploy

**Relay → Render:** web service, root directory `server`, build `npm install`, start `node index.js`, health check `/health`. Optional env var `ALLOWED_ORIGINS=https://<your-app>.vercel.app`. The free plan sleeps after ~15 min idle; the popup shows *Waking server…* while it starts (up to ~50 s).

**Phone page → Vercel:** project root directory `web`, no build step. Set `RELAY_URL` in `web/config.js` to your Render URL.

**Extension:** set `RELAY_URL` and `REMOTE_URL` in `extension/config.js`, or set them in the popup's **Server settings** without editing files.

## Protocol

Phone → relay → extension, event `in`:

| Message | Meaning |
|---|---|
| `{t:'move', dx, dy}` | relative cursor move (CSS px) |
| `{t:'click', b:'left'\|'right', s:'down'\|'up'}` | mouse button |
| `{t:'scroll', dx, dy}` | wheel |
| `{t:'key', k:<KeyboardEvent.code>, s:'down'\|'up'}` | hold/release a key |
| `{t:'press', k}` | tap a key |
| `{t:'text', v}` | insert text |
| `{t:'act', a:'back'\|'forward'\|'reload'\|'prevTab'\|'nextTab'\|'fullscreen'}` | browser action |

Rooms: the extension emits `host:create` (gets a 6-char code), the phone emits `remote:join {room}`. One phone per room, and input only ever goes to that room's extension.

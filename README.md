# Air Remote

Use your phone as a gyro **air remote** for Chrome: point-and-tilt air mouse, tilt-to-keys for games, and an on-screen gamepad, all controlling the active browser tab.

```
            ┌──────── direct WebRTC data channel (same Wi-Fi: ~5–20 ms) ────────┐
Phone page ─┤                                                                    ├─▶ Chrome extension ─▶ active tab
 (Vercel)   └─ WebSocket ─▶ Relay (Cloudflare Worker + Durable Object) ─▶ WebSocket ─┘
                            pairing · WebRTC signaling · fallback (~75 ms)
```

| Part | Folder | Hosted on |
|---|---|---|
| Phone controller (HTML/JS) | `web/` | Vercel — https://air-remote-gamma.vercel.app |
| Relay (Worker + SQLite Durable Object, hibernating WebSockets) | `relay-cf/` | Cloudflare — https://air-remote-relay.gteckannur82.workers.dev |
| Receiver (Chrome MV3 extension; network runs in an offscreen document) | `extension/` | Loaded unpacked in your Chrome |

### Latency
The phone first opens a **direct peer-to-peer link** (WebRTC) to the extension. Pointer moves use an unordered, no-retransmit channel, so a lost packet never delays newer ones; keys, clicks and text use a reliable channel. If the direct link can't be made (different networks, strict NAT), input goes through the Cloudflare relay instead. The phone's header shows the path and round trip, e.g. **⚡ Direct · 6 ms** or **☁ Relay · 75 ms**.

Free-plan note: Cloudflare counts relayed phone messages (20 messages = 1 request; 100,000 requests a day), which is roughly 9 hours of continuous gyro streaming a day **through the relay**. Direct-link traffic doesn't count.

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

## Demo game: Air Highway

A three.js traffic-weaving racer built from the PolyCar highway scene in Blender (`web/game/assets/highway.glb`, exported from `Untitled.blend`). Play it at https://air-remote-gamma.vercel.app/game/. Two ways to connect the phone:

- **No extension (best):** press **📱 Connect phone** on the game's start screen and scan the QR code. It opens the **Air Highway wheel** (`web/game/pad/`), a controller made for this game: hold the phone sideways and turn it like a steering wheel (analog steering), brake under your left thumb, gas and nitro under your right. It shows your live speed, score and nitro, flashes and vibrates on near misses and crashes, and has Start, Pause and Drive again buttons. If the phone has no motion sensor, drag the wheel instead. The classic Air Remote phone page also works with the same code. The game page itself joins the relay as the host and talks to the phone over the same direct WebRTC link (`web/game/remote.js`), so it works in any browser that can run the game, including someone else's computer.
- **With the extension:** press **Start remote** in the extension popup on the game tab.

| Phone mode | Controls |
|---|---|
| Tilt keys | Tilt left/right to steer, forward to speed up, back to brake; Space button = nitro, Enter = start |
| Air mouse | Point where to drive; L = nitro |
| Gamepad | D-pad drives; A = nitro, B = brake, Start = start, Select = pause |

Keyboard also works: arrows or WASD, Space, Enter, Esc, M to mute. Driving in the oncoming lane doubles your points; near misses give a bonus and refill nitro.

## Run locally

```bash
npm install && npm run vendor                  # copies qrcode-generator into extension/lib
cd relay-cf && npm install && npx wrangler dev --port 8787 --ip 0.0.0.0   # relay on :8787
npx http-server web -p 8080 -c-1               # phone page on :8080 (uses the relay on :8787 automatically)
```

In the extension popup, open **Server settings** and set the relay to `http://localhost:8787` and the phone page to `http://<your-PC-LAN-IP>:8080`. Phones only give motion sensors to HTTPS pages (iOS especially), so for gyro testing use the deployed Vercel URL, or tunnel the phone page over HTTPS.

## Deploy

**Relay → Cloudflare:** `cd relay-cf && npx wrangler deploy` (after `npx wrangler login`). `ALLOWED_ORIGINS` in `relay-cf/wrangler.jsonc` lists the phone-page origins allowed to join rooms.

**Phone page → Vercel:** project root directory `web`, no build step; deploys on every push to `main`. `RELAY_URL` is in `web/config.js`.

**Extension:** `RELAY_URL` and `REMOTE_URL` are in `extension/config.js`, or set them in the popup's **Server settings** without editing files. After pulling changes, press the reload button on the extension in `chrome://extensions`.

## Protocol

Phone → extension input messages, sent over the direct `fast`/`ctl` data channels, or wrapped as `{type:'in', m}` through the relay:

| Message | Meaning |
|---|---|
| `{t:'move', dx, dy}` | relative cursor move (CSS px) |
| `{t:'click', b:'left'\|'right', s:'down'\|'up'}` | mouse button |
| `{t:'scroll', dx, dy}` | wheel |
| `{t:'key', k:<KeyboardEvent.code>, s:'down'\|'up'}` | hold/release a key |
| `{t:'press', k}` | tap a key |
| `{t:'text', v}` | insert text |
| `{t:'act', a:'back'\|'forward'\|'reload'\|'prevTab'\|'nextTab'\|'fullscreen'}` | browser action |

Rooms: both sides open `wss://<relay>/ws?room=CODE&role=host|remote&id=<client id>`. The extension picks the 6-character code. The relay keeps one Durable Object per code and allows one extension and one phone per room (the same client reconnecting replaces its old socket). It forwards WebRTC offers, answers and ICE candidates as `{type:'signal'}`. Input only ever goes to that room's extension.

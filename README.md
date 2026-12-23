# Formula Racing GP — Online Multiplayer

Relay server + client netcode for **Formula Racing GP**, the offline Android racing
game. This repo turns the game's MULTIPLAYER button into a real online lobby:
create a room, share a 5-character code, race up to 6 players.

* **Server**: Node.js + `ws`, in-memory rooms, no database, 20 Hz snapshots.
* **Client**: `client/netcode.js` — a small drop-in module with room handling,
  snapshot buffering and interpolation.
* **Test page**: `client/example.html` — open it on two phones and watch both
  cars move in the same room.
* **Cost**: runs on a free Render web service.

---

## Quick start (local)

```bash
git clone https://github.com/<you>/formula-racing-gp-online.git
cd formula-racing-gp-online
npm install
npm start
# -> Formula Racing GP relay listening on :8080
```

Open `client/example.html` (double click, or serve the folder), keep the server
URL as `ws://localhost:8080`, press **CONNECT → CREATE ROOM**, then open the same
page on a second device/browser, type the code and press **JOIN**. Press
**READY** on both, the countdown starts, and **DRIVE TEST** makes the dots move.

Health check: <http://localhost:8080/health> returns room and player counts.

---

## Deploy on Render (free)

1. Push this repo to GitHub (already done if you are reading it there).
2. On [render.com](https://render.com) → **New → Web Service** → connect this repo.
3. Settings:
   * Runtime: **Node**
   * Build command: `npm install`
   * Start command: `npm start`
   * Instance type: **Free**
   * Health check path: `/health`
4. Deploy. You get `https://<name>.onrender.com`, and the WebSocket endpoint is
   `wss://<name>.onrender.com`.

`render.yaml` in the repo root does the same thing as a Blueprint if you prefer
**New → Blueprint**.

### Free tier reality check

| | Free Render web service |
|---|---|
| Price | $0 |
| RAM | 512 MB (plenty: a room is a few KB) |
| Idle behaviour | spins down after 15 min without traffic, wakes in ~1 min |
| WebSocket | supported, no maximum connection duration |
| Instance hours | 750 / month per workspace |

Because the server keeps a 15 s ping on every socket, an **active race never idles
out**. The first player of the day waits ~1 minute for the cold start, so the game
should show "connecting to server…" and retry (the client module already retries
with backoff).

---

## Wiring it into the Android game

The game is one `index.html` inside `assets/www/`. Five small hooks are enough:

1. **Copy** `client/netcode.js` next to `index.html` and add
   `<script src="netcode.js"></script>`.
2. **Create** the client once the player taps MULTIPLAYER:
   ```js
   const net = new FRGPNet({ url: 'wss://your-app.onrender.com' });
   net.connect().then(() => showLobbyScreen());
   ```
3. **Lobby screen**: two buttons — *Create room* (`net.createRoom(name)`) and
   *Join room* (`net.joinRoom(code, name)`), plus the roster from `net.on('players')`.
4. **Race**: on `net.on('go')` start the race as usual, but skip the AI cars and
   instead keep a `remoteCars` map that you update from `net.on('snapshot')`:
   ```js
   net.on('snapshot', (players) => {
       for (const p of players) {
           if (p.id === net.you) continue;
           const car = remoteCars.get(p.id) || spawnRemoteCar(p.id);
           car.x = p.x; car.y = p.y; car.heading = p.h; car.lap = p.lap;
       }
   });
   ```
5. **Every frame** (throttled inside the module) send your own car:
   ```js
   net.sendState(player.x, player.y, player.heading, player.speed, player.lap, player.progress);
   ```

The server owns the countdown, the lap validation and the results order; the game
keeps rendering and simulating exactly like the offline build.

### Latency

The module renders remote cars ~110 ms in the past and interpolates between
snapshots, so cars glide instead of teleporting. Tune with
`new FRGPNet({ url, interpolation: 90 })`.

---

## Repository layout

```
server/index.js        relay server (rooms, validation, 20 Hz snapshots)
client/netcode.js      drop-in client module (rooms + interpolation)
client/example.html    two-phone test page
docs/PROTOCOL.md       every message, field by field
render.yaml            one-click Render blueprint
test/smoke.js          headless two-client smoke test
```

---

## Smoke test

```bash
npm start &          # or in another terminal
node test/smoke.js
```

It connects two clients, creates a room, joins it, marks both ready, waits for the
countdown, sends a few position updates and prints the results. Exit code 0 means
the relay is healthy.

---

## Roadmap

- [ ] Server-side lap timing (authoritative best lap, no trust in the client)
- [ ] Spectator mode and room chat
- [ ] Reconnect mid-race instead of dropping the car
- [ ] Private rooms with a PIN, public quick-match queue

## License

MIT © Kamlesh Suryawanshi — kamleshsuryawanshi50@gmail.com

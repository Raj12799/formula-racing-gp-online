/**
 * Formula Racing GP - online multiplayer relay server
 * ---------------------------------------------------
 * Node.js + WebSocket. No database: rooms live in memory and disappear
 * when they are empty, which is enough for a 4-6 player arcade race.
 *
 * Run locally:  npm install && npm start
 * Deploy:       Render free web service (see README)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// the playable game is served from ../public so the web build needs no extra host
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.ico': 'image/x-icon'
};

function serveStatic(req, res) {
    let rel = decodeURIComponent((req.url || '/').split('?')[0]);
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel.includes('..')) { res.writeHead(403); res.end('Forbidden'); return; }
    const file = path.join(PUBLIC_DIR, rel);
    fs.readFile(file, (err, data) => {
        if (err) {
            // single page app fallback
            fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
                if (e2) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
                res.writeHead(200, { 'Content-Type': MIME['.html'] });
                res.end(html);
            });
            return;
        }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'no-cache'
        });
        res.end(data);
    });
}

const PORT = process.env.PORT || 8080;
const TICK_HZ = 20;                  // snapshots per second
const MAX_PLAYERS = 6;
const MAX_SPEED = 700;               // client reports units/second; clamp hard
const MAX_MSG_PER_SEC = 45;          // per-connection flood guard
const ROOM_IDLE_MS = 30 * 60 * 1000; // drop a room after 30 idle minutes
const COUNTDOWN_MS = 4000;
const LAPS = 3;

/** @type {Map<string, Room>} */
const rooms = new Map();
let nextPlayerId = 1;

function now() { return Date.now(); }

function makeCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code;
    do {
        code = '';
        for (let i = 0; i < 5; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    } while (rooms.has(code));
    return code;
}

function send(ws, obj) {
    if (ws.readyState === ws.OPEN) {
        try { ws.send(JSON.stringify(obj)); } catch (e) { /* socket died */ }
    }
}

function broadcast(room, obj, exceptId) {
    const payload = JSON.stringify(obj);
    for (const p of room.players.values()) {
        if (exceptId && p.id === exceptId) continue;
        if (p.ws.readyState === p.ws.OPEN) {
            try { p.ws.send(payload); } catch (e) { /* ignore */ }
        }
    }
}

function playerList(room) {
    return [...room.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        carIndex: p.carIndex,
        ready: p.ready,
        lap: p.lap,
        progress: Math.round(p.progress),
        finished: p.finished,
        host: p.id === room.hostId
    }));
}

function createRoom(ws, name) {
    const code = makeCode();
    const room = {
        code,
        players: new Map(),
        state: 'lobby',
        hostId: null,
        countdownEndsAt: 0,
        raceStartedAt: 0,
        lastActivity: now()
    };
    rooms.set(code, room);
    return joinRoom(room, ws, name);
}

function joinRoom(room, ws, name) {
    if (room.players.size >= MAX_PLAYERS) {
        send(ws, { t: 'error', msg: 'Room is full' });
        return null;
    }
    if (room.state !== 'lobby') {
        send(ws, { t: 'error', msg: 'Race already started' });
        return null;
    }
    const id = nextPlayerId++;
    const usedCars = new Set([...room.players.values()].map((p) => p.carIndex));
    let carIndex = 0;
    while (usedCars.has(carIndex)) carIndex++;

    const player = {
        id,
        name: String(name || 'Racer').slice(0, 14),
        color: carIndex,
        carIndex,
        ws,
        ready: false,
        x: 0, y: 0, heading: 0, speed: 0,
        lap: 1,
        progress: 0,
        finished: false,
        finishTime: 0,
        lastMsgAt: now(),
        msgCount: 0,
        msgWindowStart: now()
    };
    room.players.set(id, player);
    if (!room.hostId) room.hostId = id;
    room.lastActivity = now();

    send(ws, {
        t: 'joined',
        code: room.code,
        you: id,
        state: room.state,
        players: playerList(room)
    });
    broadcast(room, { t: 'lobby', players: playerList(room), state: room.state });
    return { room, player };
}

function leaveRoom(ws) {
    const { roomCode, playerId } = ws.meta || {};
    const room = rooms.get(roomCode);
    if (!room) return;
    room.players.delete(playerId);
    if (room.players.size === 0) {
        rooms.delete(roomCode);
        return;
    }
    if (room.hostId === playerId) {
        room.hostId = room.players.keys().next().value;
    }
    broadcast(room, { t: 'left', id: playerId, host: room.hostId, players: playerList(room) });
}

function startCountdown(room) {
    if (room.state !== 'lobby') return;
    if (room.players.size < 1) return;
    room.state = 'countdown';
    room.countdownEndsAt = now() + COUNTDOWN_MS;
    for (const p of room.players.values()) {
        p.lap = 1;
        p.progress = 0;
        p.finished = false;
        p.finishTime = 0;
        p.speed = 0;
    }
    broadcast(room, { t: 'countdown', startsAt: room.countdownEndsAt, laps: LAPS });
}

function finishRace(room) {
    room.state = 'finished';
    const results = [...room.players.values()]
        .map((p) => ({ id: p.id, name: p.name, lap: p.lap, finished: p.finished, time: p.finishTime }))
        .sort((a, b) => {
            if (a.finished && b.finished) return a.time - b.time;
            if (a.finished) return -1;
            if (b.finished) return 1;
            return b.lap - a.lap;
        });
    broadcast(room, { t: 'results', results });
    setTimeout(() => {
        if (rooms.get(room.code) !== room) return;
        room.state = 'lobby';
        for (const p of room.players.values()) { p.lap = 1; p.progress = 0; p.finished = false; p.ready = false; }
        broadcast(room, { t: 'lobby', players: playerList(room), state: room.state });
    }, 6000);
}

function handleMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    const meta = ws.meta || {};

    // flood guard
    const t = now();
    if (t - meta.msgWindowStart > 1000) {
        meta.msgWindowStart = t;
        meta.msgCount = 0;
    }
    meta.msgCount++;
    if (meta.msgCount > MAX_MSG_PER_SEC) return;

    if (msg.t === 'create') {
        const res = createRoom(ws, msg.name);
        if (res) ws.meta = { roomCode: res.room.code, playerId: res.player.id };
        return;
    }

    if (msg.t === 'join') {
        const code = String(msg.code || '').toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) { send(ws, { t: 'error', msg: 'Room not found' }); return; }
        const res = joinRoom(room, ws, msg.name);
        if (res) ws.meta = { roomCode: room.code, playerId: res.player.id };
        return;
    }

    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const player = room.players.get(meta.playerId);
    if (!player) return;
    room.lastActivity = now();
    player.lastMsgAt = t;

    if (msg.t === 'ready') {
        player.ready = !!msg.value;
        broadcast(room, { t: 'lobby', players: playerList(room), state: room.state });
        const everyone = [...room.players.values()].every((p) => p.ready);
        // whoever sends the last "ready" starts the race, host or not
        if (everyone && room.players.size >= 1) startCountdown(room);
        return;
    }

    if (msg.t === 'start') {
        if (player.id === room.hostId) startCountdown(room);
        return;
    }

    if (msg.t === 's') {
        // position update from a player: never trust it blindly
        if (room.state !== 'race') return;
        const nx = Number(msg.x), ny = Number(msg.y);
        if (!isFinite(nx) || !isFinite(ny)) return;
        player.x = nx;
        player.y = ny;
        player.heading = Number(msg.h) || 0;
        player.speed = Math.max(0, Math.min(MAX_SPEED, Number(msg.v) || 0));

        const lap = Math.max(1, Math.min(LAPS + 1, Number(msg.lap) || player.lap));
        // a lap may only go up by one step at a time
        if (lap === player.lap + 1) {
            player.lap = lap;
            if (player.lap > LAPS && !player.finished) {
                player.finished = true;
                player.finishTime = now() - room.raceStartedAt;
            }
        }
        player.progress = Number(msg.p) || player.progress;

        const allDone = [...room.players.values()].every((p) => p.finished);
        if (allDone) finishRace(room);
        return;
    }

    if (msg.t === 'ping') {
        send(ws, { t: 'pong', at: msg.at });
    }
}

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            service: 'formula-racing-gp-online',
            rooms: rooms.size,
            players: [...rooms.values()].reduce((n, r) => n + r.players.size, 0),
            uptime: Math.round(process.uptime())
        }));
        return;
    }
    // everything else is the game itself
    serveStatic(req, res);
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.meta = {};
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw) => handleMessage(ws, raw.toString()));
    ws.on('close', () => leaveRoom(ws));
    ws.on('error', () => leaveRoom(ws));
    send(ws, { t: 'hello', server: 'formula-racing-gp-online', maxPlayers: MAX_PLAYERS, laps: LAPS, tickHz: TICK_HZ });
});

// snapshot loop
setInterval(() => {
    const t = now();
    for (const room of rooms.values()) {
        if (room.state === 'countdown' && t >= room.countdownEndsAt) {
            room.state = 'race';
            room.raceStartedAt = t;
            broadcast(room, { t: 'go', at: t });
        }
        if (room.state === 'race') {
            const players = [...room.players.values()].map((p) => ({
                id: p.id, x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10,
                h: Math.round(p.heading * 1000) / 1000, v: Math.round(p.speed),
                lap: p.lap, p: Math.round(p.progress), finished: p.finished
            }));
            broadcast(room, { t: 'snap', at: t, players });
        }
        if (t - room.lastActivity > ROOM_IDLE_MS) {
            for (const p of room.players.values()) {
                try { p.ws.close(); } catch (e) { /* ignore */ }
            }
            rooms.delete(room.code);
        }
    }
}, Math.round(1000 / TICK_HZ));

// keep connections alive (also keeps a Render free instance from idling out)
setInterval(() => {
    for (const ws of wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch (e) { /* ignore */ }
    }
}, 15000);

server.listen(PORT, () => {
    console.log(`Formula Racing GP relay listening on :${PORT} (tick ${TICK_HZ}Hz)`);
});

process.on('SIGTERM', () => {
    console.log('SIGTERM received, closing');
    wss.close();
    server.close(() => process.exit(0));
});

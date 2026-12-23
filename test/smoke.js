/**
 * Headless smoke test: two clients, one room, full race flow.
 * Usage:  node test/smoke.js [ws://host:port]
 */
const WebSocket = require('ws');

const URL = process.argv[2] || process.env.WS_URL || 'ws://localhost:8080';
const log = (...a) => console.log(...a);
let failures = 0;

function check(name, ok, extra) {
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
    if (!ok) failures++;
}

function client(name) {
    const ws = new WebSocket(URL);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        inbox.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].type === msg.t) {
                waiters[i].resolve(msg);
                waiters.splice(i, 1);
            }
        }
    });
    return {
        name,
        ws,
        send: (o) => ws.send(JSON.stringify(o)),
        waitFor(type, timeout = 6000, predicate = null) {
            const found = inbox.find((m) => m.t === type && (!predicate || predicate(m)));
            if (found) return Promise.resolve(found);
            return new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error(`${name}: timeout waiting for ${type}`)), timeout);
                const wrapped = (m) => {
                    if (predicate && !predicate(m)) { waiters.push({ type, resolve: wrapped }); return; }
                    clearTimeout(t);
                    resolve(m);
                };
                waiters.push({ type, resolve: wrapped });
            });
        },
        open: () => new Promise((res) => ws.on('open', res))
    };
}

(async () => {
    const a = client('host');
    const b = client('guest');
    await Promise.all([a.open(), b.open()]);
    check('both sockets open', true);

    const hello = await a.waitFor('hello');
    check('server hello', hello.maxPlayers >= 2, `maxPlayers=${hello.maxPlayers}`);

    a.send({ t: 'create', name: 'Kamlesh' });
    const joinedA = await a.waitFor('joined');
    const code = joinedA.code;
    check('room created', typeof code === 'string' && code.length === 5, `code=${code}`);

    b.send({ t: 'join', code, name: 'Rahul' });
    const joinedB = await b.waitFor('joined');
    check('guest joined', joinedB.code === code);

    const lobby = await a.waitFor('lobby', 6000, (m) => m.players.length === 2);
    check('roster has 2 players', lobby.players.length === 2, `players=${lobby.players.map((p) => p.name).join(',')}`);

    const bad = client('bad');
    await bad.open();
    bad.send({ t: 'join', code: 'ZZZZZ', name: 'Nobody' });
    const err = await bad.waitFor('error');
    check('unknown room rejected', /not found/i.test(err.msg), err.msg);
    bad.ws.close();

    a.send({ t: 'ready', value: true });
    b.send({ t: 'ready', value: true });
    const countdown = await a.waitFor('countdown');
    check('countdown started', countdown.laps === 3, `startsAt=${countdown.startsAt}`);

    const go = await a.waitFor('go', 9000);
    check('race started', !!go);

    for (let i = 0; i < 6; i++) {
        a.send({ t: 's', x: i * 10, y: i * 4, h: 0.2 * i, v: 300, lap: 1, p: i * 100 });
        b.send({ t: 's', x: -i * 10, y: -i * 4, h: -0.2 * i, v: 280, lap: 1, p: i * 90 });
        await new Promise((r) => setTimeout(r, 60));
    }
    const snap = await a.waitFor('snap');
    check('snapshot received', Array.isArray(snap.players) && snap.players.length === 2,
        `n=${snap.players.length}`);

    // lap cheat: jumping from lap 1 straight to lap 3 must be ignored
    b.send({ t: 's', x: 0, y: 0, h: 0, v: 300, lap: 3, p: 1 });
    await new Promise((r) => setTimeout(r, 300));
    const after = await a.waitFor('snap');
    const cheater = after.players.find((p) => p.id === joinedB.you);
    check('lap jump rejected', cheater.lap <= 2, `lap=${cheater.lap}`);

    a.ws.close();
    b.ws.close();
    await new Promise((r) => setTimeout(r, 250));

    log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
    console.error('SMOKE TEST ERROR:', e.message);
    process.exit(1);
});

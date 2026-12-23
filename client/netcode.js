/**
 * Formula Racing GP - client netcode (drop-in)
 * --------------------------------------------
 * Works in the Android WebView build and in any browser.
 *
 *   const net = new FRGPNet({ url: 'wss://your-app.onrender.com' });
 *   net.on('players', list => ...);     // lobby / roster changed
 *   net.on('countdown', ({startsAt}) => ...);
 *   net.on('go', () => ...);
 *   net.on('snapshot', (players, serverTime) => ...);  // 20 Hz, already interpolated
 *   net.on('results', results => ...);
 *   net.on('error', msg => ...);
 *
 *   await net.connect();            // resolves when the socket is open
 *   net.createRoom('Kamlesh');      // host
 *   net.joinRoom('AB12C', 'Rahul'); // guest
 *   net.setReady(true);             // host starts automatically when all ready
 *   net.sendState(x, y, heading, speed, lap, progress);   // call ~20x/second
 */
(function (global) {
    'use strict';

    function FRGPNet(options) {
        this.url = (options && options.url) || 'ws://localhost:8080';
        this.interpolation = (options && options.interpolation) || 110; // ms of smoothing
        this.ws = null;
        this.you = 0;
        this.code = '';
        this.players = [];
        this.state = 'idle';
        this._handlers = {};
        this._buffer = [];       // [{at, players}]
        this._lastSent = 0;
        this._queue = [];          // messages sent before the socket opened
        this._reconnectDelay = 800;
        this._shouldReconnect = true;
    }

    FRGPNet.prototype.on = function (event, fn) {
        (this._handlers[event] = this._handlers[event] || []).push(fn);
        return this;
    };

    FRGPNet.prototype._emit = function (event) {
        var args = Array.prototype.slice.call(arguments, 1);
        (this._handlers[event] || []).forEach(function (fn) {
            try { fn.apply(null, args); } catch (e) { console.error('handler error', event, e); }
        });
    };

    FRGPNet.prototype.connect = function () {
        var self = this;
        return new Promise(function (resolve, reject) {
            var settled = false;
            try {
                self.ws = new WebSocket(self.url);
            } catch (e) {
                reject(e);
                return;
            }
            self.ws.onopen = function () {
                self._reconnectDelay = 800;
                settled = true;
                while (self._queue.length) {
                    try { self.ws.send(JSON.stringify(self._queue.shift())); } catch (e) { break; }
                }
                resolve(self);
            };
            self.ws.onmessage = function (ev) { self._onMessage(ev.data); };
            self.ws.onerror = function () {
                if (!settled) { settled = true; reject(new Error('Cannot reach the game server')); }
            };
            self.ws.onclose = function () {
                self._emit('disconnected');
                if (self._shouldReconnect) {
                    setTimeout(function () { self.connect().catch(function () {}); }, self._reconnectDelay);
                    self._reconnectDelay = Math.min(8000, self._reconnectDelay * 1.6);
                }
            };
        });
    };

    FRGPNet.prototype.close = function () {
        this._shouldReconnect = false;
        if (this.ws) this.ws.close();
    };

    FRGPNet.prototype._send = function (obj) {
        if (this.ws && this.ws.readyState === 1) {
            this.ws.send(JSON.stringify(obj));
        } else if (this._queue.length < 30) {
            // the socket is still opening - send as soon as it is up
            this._queue.push(obj);
        }
    };

    FRGPNet.prototype.createRoom = function (name) {
        this._send({ t: 'create', name: name || 'Racer' });
    };

    FRGPNet.prototype.joinRoom = function (code, name) {
        this._send({ t: 'join', code: String(code || '').toUpperCase().trim(), name: name || 'Racer' });
    };

    FRGPNet.prototype.setReady = function (value) {
        this._send({ t: 'ready', value: !!value });
    };

    FRGPNet.prototype.startNow = function () {
        this._send({ t: 'start' });
    };

    /** call about 20 times per second while racing */
    FRGPNet.prototype.sendState = function (x, y, heading, speed, lap, progress) {
        var t = Date.now();
        if (t - this._lastSent < 40) return;      // never flood the server
        this._lastSent = t;
        this._send({ t: 's', x: x, y: y, h: heading, v: speed, lap: lap, p: progress });
    };

    FRGPNet.prototype._onMessage = function (raw) {
        var msg;
        try { msg = JSON.parse(raw); } catch (e) { return; }

        switch (msg.t) {
            case 'hello':
                this._emit('hello', msg);
                break;
            case 'joined':
                this.you = msg.you;
                this.code = msg.code;
                this.players = msg.players || [];
                this.state = msg.state || 'lobby';
                this._emit('joined', msg);
                this._emit('players', this.players);
                break;
            case 'lobby':
                this.players = msg.players || [];
                this.state = msg.state || 'lobby';
                this._emit('players', this.players);
                break;
            case 'left':
                this.players = msg.players || [];
                this._emit('players', this.players);
                break;
            case 'countdown':
                this.state = 'countdown';
                this._emit('countdown', msg);
                break;
            case 'go':
                this.state = 'race';
                this._emit('go', msg);
                break;
            case 'snap':
                this._pushSnapshot(msg);
                break;
            case 'results':
                this.state = 'finished';
                this._emit('results', msg.results || []);
                break;
            case 'error':
                this._emit('error', msg.msg || 'Server error');
                break;
            case 'pong':
                this._emit('pong', msg);
                break;
            default:
                break;
        }
    };

    // ------------------------------------------------------------------
    // Snapshot buffering + interpolation so remote cars never teleport
    // ------------------------------------------------------------------
    FRGPNet.prototype._pushSnapshot = function (msg) {
        this._buffer.push({ at: Date.now(), players: msg.players || [] });
        if (this._buffer.length > 24) this._buffer.shift();

        var renderAt = Date.now() - this.interpolation;
        while (this._buffer.length > 2 && this._buffer[1].at <= renderAt) {
            this._buffer.shift();
        }
        var a = this._buffer[0];
        var b = this._buffer[1] || a;
        var span = b.at - a.at;
        var k = span > 0 ? Math.max(0, Math.min(1, (renderAt - a.at) / span)) : 1;

        var out = [];
        for (var i = 0; i < a.players.length; i++) {
            var pa = a.players[i];
            var pb = null;
            for (var j = 0; j < b.players.length; j++) {
                if (b.players[j].id === pa.id) { pb = b.players[j]; break; }
            }
            if (!pb) pb = pa;
            out.push({
                id: pa.id,
                x: pa.x + (pb.x - pa.x) * k,
                y: pa.y + (pb.y - pa.y) * k,
                h: pa.h + (pb.h - pa.h) * k,
                v: pb.v,
                lap: pb.lap,
                p: pb.p,
                finished: pb.finished
            });
        }
        this._emit('snapshot', out, msg.at);
    };

    global.FRGPNet = FRGPNet;
})(typeof window !== 'undefined' ? window : globalThis);

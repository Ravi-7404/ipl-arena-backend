import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    P,
    PLAYERS,
    keys,
    counts,
    valid,
    strength,
    newRoom,
    clock,
    event,
    start,
    tick,
    maxBid,
    nextBid,
    bid,
    sell,
    finish,
    xiValid,
    optimize,
    bidWindow,
    setBidWindow,
    currentPool
} from './engine.mjs';

import {
    standings,
    leaders,
    nextMatch
} from './simulation.mjs';

// DATABASE

const here = dirname(fileURLToPath(import.meta.url));

const dbPath =
    process.env.DATABASE_PATH ||
    resolve(here, 'data', 'arena.sqlite');

if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
}

const db = new DatabaseSync(dbPath);

db.exec(`
    PRAGMA journal_mode=WAL;

    CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        state TEXT NOT NULL
    )
`);

const put = db.prepare(`
    INSERT INTO rooms VALUES (?, ?)
    ON CONFLICT(code)
    DO UPDATE SET state = excluded.state
`);

const rooms = new Map(
    db.prepare('SELECT code,state FROM rooms')
        .all()
        .map(x => [
            x.code,
            JSON.parse(x.state)
        ])
);

const sockets = new Map();

// RESTORE PREVIOUS AUCTIONS

for (let r of rooms.values()) {
    r.bidSeconds = bidWindow(r);

    r.ai_mode = 'Adaptive competitive AI';

    if (r.phase === 'auction') {
        r.paused = true;
        r.remain = bidWindow(r);

        event(
            r,
            'pause',
            'Server recovered; host may resume'
        );
    }

    save(r);
}

// EXPRESS SERVER

const app = express();

const server = createServer(app);

const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16384
});

app.disable('x-powered-by');

app.use(
    express.json({ limit: '16kb' })
);

// CORS CONFIGURATION

const allowed = new Set([
    'https://ravi-7404.github.io',

    ...(process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(x => x.trim().replace(/\/$/, ''))
        .filter(Boolean)
]);

function originOK(req) {
    let o = req.headers.origin;

    if (!o) return true;

    try {
        let u = new URL(o);

        return (
            ['http:', 'https:'].includes(u.protocol) &&
            u.origin === o &&
            (
                allowed.has(o) ||
                u.host === req.headers.host
            )
        );
    } catch {
        return false;
    }
}

app.use((req, res, next) => {
    if (!originOK(req)) {
        return res.status(403).send(
            'Origin not allowed. Configure ALLOWED_ORIGINS on the server.'
        );
    }

    let o = req.headers.origin;

    if (o) {
        res.set({
            'Access-Control-Allow-Origin': o,

            'Vary': 'Origin',

            'Access-Control-Allow-Headers':
                'Content-Type, Authorization, X-Arena-Device',

            'Access-Control-Allow-Methods':
                'GET,POST,OPTIONS',

            'Access-Control-Max-Age': '600'
        });
    }

    res.set('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }

    next();
});

// SESSION AUTHENTICATION

const digest = t =>
    createHash('sha256')
        .update(t)
        .digest('hex');

const secret = () =>
    randomBytes(32).toString('base64url');

const validSecret = x =>
    typeof x === 'string' &&
    /^[A-Za-z0-9_-]{32,128}$/.test(x);

const identity = (r, token, device) =>
    validSecret(token) && validSecret(device)
        ? keys.find(k =>
            r.teams[k].owner === digest(token) &&
            r.teams[k].device === digest(device)
        )
        : null;

// SAVE ROOM

function save(r) {
    put.run(
        r.code,
        JSON.stringify(r)
    );
}

// GENERATE PUBLIC ROOM STATE

function publicState(r) {
    let con = sockets.get(r.code) || new Map();

    let teams = {};

    for (let k of keys) {
        let {
            owner,
            device,
            ...t
        } = r.teams[k];

        let [i, o, w, b] = counts(t.squad);

        teams[k] = {
            ...t,

            human: !!owner,

            connected:
                con.get(k)?.readyState === WebSocket.OPEN,

            indian: i,
            overseas: o,
            wk: w,
            bowling: b,

            valid: valid(t.squad),

            rating: strength(t.squad),
            xiRating: strength(t.xi)
        };
    }

    let {
        seed,
        queue,
        events,
        bot_at,
        matches,
        ...state
    } = r;

    let pool = currentPool(r);

    let out = {
        ...state,

        teams,

        serverTime: clock(),

        events: events.slice(-60),

        total: queue.length,

        upcoming: queue.slice(
            r.cursor,
            r.cursor + 8
        ),

        setName: pool?.name || 'Transition',

        currentPool: pool,

        nextBid: nextBid(r),

        matches: matches.map(
            ({ innings, ...m }) => ({
                ...m,

                scores: innings.map(
                    ({ runs, wickets, balls }) => ({
                        runs,
                        wickets,
                        balls
                    })
                )
            })
        ),

        standings: standings(r)
    };

    if (matches.length) {
        out.leaders = leaders(r);
    }

    if (
        r.phase === 'auction' &&
        r.current &&
        !r.paused
    ) {
        out.maxBids = Object.fromEntries(
            keys
                .filter(k => r.teams[k].owner)
                .map(k => [
                    k,
                    maxBid(r, k, r.current)
                ])
        );
    }

    return out;
}

// WEBSOCKET MESSAGE DELIVERY

function send(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) {
        if (ws.bufferedAmount > 1e6) {
            ws.close(1013, 'Slow client');
            return;
        }

        ws.send(JSON.stringify(obj));
    }
}

function broadcast(r) {
    let con = sockets.get(r.code);

    if (!con?.size) return;

    let state = publicState(r);

    for (let ws of con.values()) {
        send(ws, {
            type: 'state',
            state
        });
    }
}

function changed(r) {
    save(r);
    broadcast(r);
}

// ROOM LOOKUP

function room(req, res) {
    let r = rooms.get(
        String(req.params.code || '').toUpperCase()
    );

    if (!r) {
        res.status(404).send('Room not found');
    }

    return r;
}

// RATE LIMITING

if (process.env.RENDER) {
    app.set('trust proxy', 1);
}

const rate = new Map();

app.use('/api', (req, res, next) => {
    let k = req.ip;

    let now = Date.now();

    let v = rate.get(k);

    if (!v || now - v.start > 60000) {
        rate.set(
            k,
            v = {
                start: now,
                n: 0
            }
        );
    }

    if (++v.n > 180) {
        return res.status(429).send(
            'Too many requests'
        );
    }

    next();
});

// HEALTH CHECK

app.get('/healthz', (req, res) => {
    res.json({
        status: 'ok',
        rooms: rooms.size
    });
});

// PLAYER DATABASE

app.get('/api/players', (req, res) => {
    res.json(PLAYERS);
});

// CREATE NEW ROOM

app.post('/api/rooms', (req, res) => {
    let {
        team: k,
        demo,
        device
    } = req.body || {};

    if (
        !keys.includes(k) ||
        !validSecret(device)
    ) {
        return res.status(400).send(
            'Select a franchise and use a supported browser'
        );
    }

    let code;

    do {
        code = randomBytes(3)
            .toString('hex')
            .toUpperCase();
    } while (rooms.has(code));

    let r = newRoom(
        code,
        secret(),
        demo === true
    );

    let token = secret();

    r.host = k;

    r.teams[k].owner = digest(token);

    r.teams[k].device = digest(device);

    rooms.set(code, r);

    save(r);

    res.json({
        code,
        token,
        team: k,
        state: publicState(r)
    });
});

// GET ROOM DETAILS

app.get('/api/rooms/:code', (req, res) => {
    let r = room(req, res);

    if (!r) return;

    res.json({
        code: r.code,
        phase: r.phase,

        teams: Object.fromEntries(
            keys.map(k => [
                k,
                !!r.teams[k].owner
            ])
        )
    });
});

// JOIN OR RECONNECT

app.post('/api/rooms/:code/join', (req, res) => {
    let r = room(req, res);

    if (!r) return;

    let {
        team: k,
        device,
        token
    } = req.body || {};

    if (!validSecret(device)) {
        return res.status(400).send(
            'Missing browser credential'
        );
    }

    let existing = identity(
        r,
        token,
        device
    );

    if (existing) {
        return res.json({
            code: r.code,
            token,
            team: existing,
            state: publicState(r)
        });
    }

    if (
        keys.some(k =>
            r.teams[k].device === digest(device)
        )
    ) {
        return res.status(409).send(
            'This browser already owns a franchise; reconnect with its original session'
        );
    }

    if (
        r.phase !== 'lobby' ||
        !keys.includes(k) ||
        r.teams[k].owner
    ) {
        return res.status(409).send(
            'Franchise unavailable or auction started'
        );
    }

    token = secret();

    r.teams[k].owner = digest(token);
    r.teams[k].device = digest(device);

    event(r, 'join', k + ' joined');

    changed(r);

    res.json({
        code: r.code,
        token,
        team: k,
        state: publicState(r)
    });
});

// MATCH SCORECARDS

app.get(
    '/api/rooms/:code/matches/:id',

    (req, res) => {
        let r = room(req, res);

        if (!r) return;

        let token = (
            req.headers.authorization || ''
        ).replace(/^Bearer /, '');

        if (
            !identity(
                r,
                token,
                req.headers['x-arena-device']
            )
        ) {
            return res.status(401).send(
                'Unauthorized'
            );
        }

        let m = r.matches[
            Number(req.params.id)
        ];

        if (!m) {
            return res.status(404).send(
                'Match not found'
            );
        }

        res.json(m);
    }
);

// SERVER ROOT PAGE

app.get('/', (req, res) => {
    let file = resolve(
        here,
        '../frontend/index.html'
    );

    if (existsSync(file)) {
        res.sendFile(file);
    } else {
        res.send(
            'IPL Arena API online. Deploy frontend/index.html separately.'
        );
    }
});

// EXPRESS ERROR HANDLER

app.use((err, req, res, next) => {
    console.error(err.message);

    if (!res.headersSent) {
        res.status(400).send(
            'Invalid request'
        );
    }
});

// WEBSOCKET UPGRADE

server.on('upgrade', (req, socket, head) => {
    let match = /^\/ws\/([A-Fa-f0-9]{6})$/
        .exec(req.url || '');

    if (!match || !originOK(req)) {
        socket.write(
            'HTTP/1.1 403 Forbidden\r\n\r\n'
        );

        socket.destroy();

        return;
    }

    wss.handleUpgrade(
        req,
        socket,
        head,

        ws => wss.emit(
            'connection',
            ws,
            match[1].toUpperCase()
        )
    );
});

// MULTIPLAYER ROOM HANDLER

wss.on('connection', (ws, code) => {
    let r = rooms.get(code);

    let k = null;
    let con = null;
    let last = 0;
    let burst = 0;

    if (!r) {
        ws.close(4004);
        return;
    }

    let authTimer = setTimeout(
        () => ws.close(4003),
        5000
    );

    ws.isAlive = true;

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('error', () => {});

    ws.on('message', raw => {
        try {
            let d = JSON.parse(raw.toString());

            // Authenticate the browser session.

            if (!k) {
                k = identity(
                    r,
                    d.token,
                    d.device
                );

                if (!k) {
                    ws.close(4003);
                    return;
                }

                clearTimeout(authTimer);

                con = sockets.get(code) || new Map();

                sockets.set(code, con);

                let old = con.get(k);

                con.set(k, ws);

                if (old && old !== ws) {
                    old.close(
                        4001,
                        'Replaced by same session'
                    );
                }

                broadcast(r);

                return;
            }

            if (con.get(k) !== ws) return;

            let now = clock();

            if (now - last > 1) {
                last = now;
                burst = 0;
            }

            if (++burst > 15) {
                throw Error('Too many actions');
            }

            let t = r.teams[k];
            let host = k === r.host;

            let a = d.action;

            // READY STATUS

            if (
                a === 'ready' &&
                r.phase === 'lobby'
            ) {
                t.ready = !t.ready;

                event(
                    r,
                    'ready',
                    k + ' updated readiness'
                );
            }

            // START AUCTION

            else if (
                a === 'start' &&
                host &&
                r.phase === 'lobby'
            ) {
                let humans = keys
                    .map(k => r.teams[k])
                    .filter(t => t.owner);

                if (
                    humans.length < (r.demo ? 1 : 2) ||
                    !humans.every(t => t.ready)
                ) {
                    throw Error(
                        'All humans must be ready; at least two in multiplayer'
                    );
                }

                start(r, now);
            }

            // SELECTABLE TIMER: 3 OR 5 SECONDS

            else if (a === 'timer') {
                setBidWindow(
                    r,
                    k,
                    d.seconds,
                    now
                );
            }

            // PLACE BID

            else if (a === 'bid') {
                if (
                    !Number.isInteger(d.amount) ||
                    !Number.isInteger(d.player) ||
                    !Number.isInteger(d.version)
                ) {
                    throw Error('Invalid bid');
                }

                bid(
                    r,
                    k,
                    d.amount,
                    now,
                    d.player,
                    d.version
                );
            }

            // PAUSE / RESUME

            else if (
                a === 'pause' &&
                host &&
                r.phase === 'auction'
            ) {
                if (r.paused) {
                    r.deadline =
                        now + Math.max(0.2, r.remain);

                    r.bot_at = now + 0.3;
                } else {
                    r.remain = Math.max(
                        0.1,
                        r.deadline - now
                    );
                }

                r.paused = !r.paused;

                event(
                    r,
                    'pause',
                    'Auction ' +
                    (r.paused ? 'paused' : 'resumed')
                );
            }

            // NOMINATE UNSOLD PLAYER

            else if (
                a === 'nominate' &&
                r.phase === 'auction'
            ) {
                let i = Number(d.player);

                if (
                    !r.unsold.includes(i) ||
                    r.sold[i]
                ) {
                    throw Error(
                        'Only unsold players can be nominated'
                    );
                }

                if (
                    r.round &&
                    r.queue.slice(r.cursor).includes(i)
                ) {
                    r.queue.splice(
                        r.queue.indexOf(i),
                        1
                    );

                    r.queue.splice(
                        r.cursor,
                        0,
                        i
                    );
                } else if (
                    !r.nominations.includes(i)
                ) {
                    r.nominations.push(i);
                }

                event(
                    r,
                    'nominate',
                    k + ' nominated ' + P[i].name
                );
            }

            // FINISH SOLO DEMO

            else if (
                a === 'demo_finish' &&
                host &&
                r.demo &&
                r.phase === 'auction'
            ) {
                if (r.current && r.highest) {
                    sell(r, now);
                }

                finish(r);
            }

            // SAVE PLAYING XI

            else if (
                a === 'xi' &&
                r.phase === 'selection'
            ) {
                let ids = d.xi;

                if (
                    !xiValid(ids, t.squad) ||

                    !ids.includes(d.keeper) ||

                    P[d.keeper].role !== 'WK' ||

                    !ids.includes(d.captain) ||

                    (
                        d.impact != null &&
                        (
                            !t.squad.includes(d.impact) ||
                            ids.includes(d.impact)
                        )
                    )
                ) {
                    throw Error(
                        'Invalid XI, captain, keeper or impact nomination'
                    );
                }

                Object.assign(t, {
                    xi: ids,
                    captain: d.captain,
                    keeper: d.keeper,
                    impact: d.impact ?? null
                });

                event(
                    r,
                    'xi',
                    k + ' saved playing XI'
                );
            }

            // AUTO-SELECT PLAYING XI

            else if (
                a === 'auto_xi' &&
                r.phase === 'selection'
            ) {
                optimize(t);

                event(
                    r,
                    'xi',
                    k + ' optimized XI'
                );
            }

            // SIMULATE TOURNAMENT

            else if (
                a === 'sim' &&
                host &&
                ['selection', 'tournament']
                    .includes(r.phase)
            ) {
                if (
                    !keys.every(x =>
                        valid(r.teams[x].squad) &&
                        xiValid(
                            r.teams[x].xi,
                            r.teams[x].squad
                        )
                    )
                ) {
                    throw Error('Invalid squad or XI');
                }

                r.phase = 'tournament';

                let limit =
                    d.mode === 'all'
                        ? 74
                        : d.mode === 'league'
                            ? 70
                            : r.matches.length + 1;

                while (
                    r.matches.length < Math.min(74, limit)
                ) {
                    nextMatch(r);
                }

                event(
                    r,
                    'match',
                    `${r.matches.length} matches completed`
                );
            }

            else {
                throw Error('Action unavailable');
            }

            changed(r);

        } catch (e) {
            send(ws, {
                type: 'error',
                message:
                    e.message || 'Invalid action'
            });
        }
    });

    // Preserve ownership after disconnection.

    ws.on('close', () => {
        clearTimeout(authTimer);

        if (
            k &&
            con?.get(k) === ws
        ) {
            con.delete(k);
            broadcast(r);
        }
    });
});

// CONNECTION HEARTBEAT

setInterval(() => {
    for (let ws of wss.clients) {
        if (!ws.isAlive) {
            ws.terminate();
        } else {
            ws.isAlive = false;
            ws.ping();
        }
    }

    for (let [k, v] of rate) {
        if (Date.now() - v.start > 120000) {
            rate.delete(k);
        }
    }
}, 20000).unref();

// MAIN AUCTION PROCESSING LOOP

setInterval(() => {
    for (let r of rooms.values()) {
        try {
            if (tick(r)) {
                changed(r);
            }
        } catch (e) {
            console.error(
                'Room tick',
                r.code,
                e
            );

            r.paused = true;

            event(
                r,
                'error',
                'Auction paused after a server error'
            );

            changed(r);
        }
    }
}, 80).unref();

// START SERVER

server.listen(
    Number(process.env.PORT || 8080),

    '0.0.0.0',

    () => console.log(
        'IPL Arena Express server listening'
    )
);

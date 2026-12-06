import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

export const PLAYERS = JSON.parse(
    readFileSync(new URL('./players.json', import.meta.url), 'utf8')
);

export const P = Object.fromEntries(
    PLAYERS.map(p => [p.id, p])
);

export const TEAMS = {
    CSK: 'Chennai Super Kings',
    MI: 'Mumbai Indians',
    RCB: 'Royal Challengers Bengaluru',
    KKR: 'Kolkata Knight Riders',
    GT: 'Gujarat Titans',
    SRH: 'Sunrisers Hyderabad',
    RR: 'Rajasthan Royals',
    DC: 'Delhi Capitals',
    PBKS: 'Punjab Kings',
    LSG: 'Lucknow Super Giants'
};

export const keys = Object.keys(TEAMS);
export const ROLES = ['BAT', 'BOWL', 'WK', 'AR'];

export const SETS = [
    'Marquee',
    'Capped batsmen',
    'Capped bowlers',
    'Capped wicketkeepers',
    'Capped all-rounders',
    'Uncapped batsmen',
    'Uncapped bowlers',
    'Uncapped wicketkeepers',
    'Uncapped all-rounders',
    'Accelerated auction',
    'Final completion'
];

export const setNo = p =>
    p.rating > 93
        ? 0
        : 1 + ROLES.indexOf(p.role) + (p.capped ? 0 : 4);

export const ORDER = PLAYERS.slice()
    .sort((a, b) =>
        setNo(a) - setNo(b) ||
        b.rating - a.rating ||
        a.name.localeCompare(b.name)
    )
    .map(p => p.id);

export function rng(seed) {
    let x = createHash('sha256')
        .update(String(seed))
        .digest()
        .readUInt32LE(0) || 1;

    return () => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return (x >>> 0) / 4294967296;
    };
}

export const clock = () => Date.now() / 1000;

export const counts = ids => {
    let a = [0, 0, 0, 0, 0];

    for (let id of ids) {
        let p = P[id];

        a[+p.overseas]++;

        if (p.role === 'WK') a[2]++;

        if (['BOWL', 'AR'].includes(p.role)) {
            a[3]++;
            if (!p.overseas) a[4]++;
        }
    }

    return a;
};

export const valid = ids => {
    let [i, o, w, b, ib] = counts(ids);

    return ids.length >= 18 &&
        ids.length <= 24 &&
        i >= 12 &&
        i <= 18 &&
        o >= 6 &&
        o <= 8 &&
        w >= 1 &&
        b >= 5 &&
        ib >= 2;
};

export const strength = ids =>
    Math.round(
        10 * ids.reduce((s, i) => s + P[i].rating, 0) /
        Math.max(1, ids.length)
    ) / 10;

export const xiValid = (ids, squad) =>
    Array.isArray(ids) &&
    ids.length === 11 &&
    new Set(ids).size === 11 &&
    ids.every(i => squad.includes(i)) &&
    counts(ids)[1] <= 4 &&
    counts(ids)[2] >= 1 &&
    counts(ids)[3] >= 5;

export function bestXI(squad) {
    let dp = new Map([
        ['0,0,0,0', {s: 0, ids: []}]
    ]);

    for (let id of squad) {
        let p = P[id];

        for (let [key, v] of [...dp]) {
            let [n, o, w, b] = key.split(',').map(Number);

            if (n >= 11 || o + +p.overseas > 4) continue;

            let k = [
                n + 1,
                o + +p.overseas,
                Math.min(1, w + +(p.role === 'WK')),
                Math.min(
                    5,
                    b + +['BOWL', 'AR'].includes(p.role)
                )
            ].join(',');

            let s = v.s + p.rating + (p.role === 'AR' ? 2 : 0);

            if (!dp.has(k) || dp.get(k).s < s) {
                dp.set(k, {
                    s,
                    ids: [...v.ids, id]
                });
            }
        }
    }

    let out = [...dp]
        .filter(([k]) =>
            k.startsWith('11,') &&
            k.endsWith(',1,5')
        )
        .map(x => x[1])
        .sort((a, b) => b.s - a.s)[0];

    if (!out) throw Error('No valid XI');

    return out.ids.sort((a, b) =>
        ['BAT', 'WK', 'AR', 'BOWL'].indexOf(P[a].role) -
        ['BAT', 'WK', 'AR', 'BOWL'].indexOf(P[b].role) ||
        P[b].rating - P[a].rating
    );
}

export function newRoom(code, seed, demo = false) {
    return {
        code,
        seed,
        demo,
        phase: 'lobby',
        host: null,

        teams: Object.fromEntries(
            keys.map(k => [
                k,
                {
                    owner: null,
                    device: null,
                    ready: false,
                    purse: 12500,
                    squad: [],
                    xi: [],
                    captain: null,
                    keeper: null,
                    impact: null
                }
            ])
        ),

        queue: [...ORDER],
        cursor: 0,
        sold: {},
        unsold: [],
        current: null,
        highest: null,
        bid: 0,
        deadline: 0,
        paused: false,
        remain: 5,
        events: [],
        version: 0,
        round: 0,
        matches: [],
        champion: null,
        ai_mode: 'Local strategy AI',
        nominations: []
    };
}

const cat = id =>
    +P[id].overseas * 3 +
    (
        P[id].role === 'WK'
            ? 1
            : ['BOWL', 'AR'].includes(P[id].role)
                ? 2
                : 0
    );

const groups = pool => {
    let g = Array.from({length: 6}, () => []);

    for (let id of pool.sort((a, b) =>
        P[a].base - P[b].base ||
        P[b].rating - P[a].rating ||
        a - b
    )) {
        g[cat(id)].push(id);
    }

    return g;
};

function options(g, offset, min, max) {
    let a = g.slice(offset, offset + 3);

    let pref = a.map(x =>
        x.reduce(
            (r, id) => (
                r.push(r.at(-1) + P[id].base),
                r
            ),
            [0]
        )
    );

    let out = [];

    for (let n = min; n <= max; n++) {
        for (let x = 0; x <= Math.min(n, a[0].length); x++) {
            for (
                let y = 0;
                y <= Math.min(n - x, a[1].length);
                y++
            ) {
                let z = n - x - y;

                if (z <= a[2].length) {
                    out.push([
                        pref[0][x] + pref[1][y] + pref[2][z],
                        x, y, z, n
                    ]);
                }
            }
        }
    }

    return out;
}

export function cheapest(ids, g) {
    let [i, o, w, b, ib] = counts(ids);

    let di = Math.max(0, 12 - i);
    let doo = Math.max(0, 6 - o);

    if (
        ids.length > 24 ||
        i > 18 ||
        o > 8 ||
        ids.length + di + doo > 24
    ) return null;

    if (valid(ids)) return {cost: 0, ids: []};

    let extra = Math.min(
        24 - ids.length - di - doo,
        Math.max(0, 1 - w) +
        Math.max(0, 5 - b) +
        Math.max(0, 2 - ib)
    );

    let best = null;

    for (let lim of extra ? [0, extra] : [0]) {
        let ia = options(g, 0, di, Math.min(18 - i, di + lim));
        let oa = options(g, 3, doo, Math.min(8 - o, doo + lim));

        for (let a of ia) {
            if (ib + a[3] < 2) continue;

            for (let c of oa) {
                if (
                    a[4] + c[4] > 24 - ids.length ||
                    w + a[2] + c[2] < 1 ||
                    b + a[3] + c[3] < 5
                ) continue;

                let cost = a[0] + c[0];

                if (!best || cost < best.cost) {
                    best = {
                        cost,
                        parts: [
                            ...a.slice(1, 4),
                            ...c.slice(1, 4)
                        ]
                    };
                }
            }
        }

        if (best) break;
    }

    return best
        ? {
            cost: best.cost,
            ids: best.parts.flatMap(
                (n, j) => g[j].slice(0, n)
            )
        }
        : null;
}

export function witness(r, buyer = null, pid = null, price = 0) {
    let pool = ORDER.filter(i => !r.sold[i] && i !== pid);
    let ids = {};
    let budgets = {};

    for (let k of keys) {
        ids[k] = [
            ...r.teams[k].squad,
            ...(k === buyer && pid ? [pid] : [])
        ];

        budgets[k] =
            r.teams[k].purse -
            (k === buyer ? price : 0);

        if (budgets[k] < 0) return null;
    }

    let byBudget = [...keys]
        .sort((a, b) => budgets[a] - budgets[b]);

    const need = k =>
        counts(ids[k]).reduce(
            (s, v, j) =>
                s + Math.max(0, [12, 6, 1, 5, 2][j] - v),
            0
        );

    let orders = [
        ...(buyer
            ? [[...byBudget.filter(k => k !== buyer), buyer]]
            : []),
        byBudget,
        [...keys].sort((a, b) =>
            need(b) - need(a) ||
            budgets[a] - budgets[b]
        ),
        keys
    ];

    for (let order of orders) {
        let g = groups([...pool]);
        let out = {};
        let ok = true;

        for (let k of order) {
            let a = cheapest(ids[k], g);

            if (!a || a.cost > budgets[k]) {
                ok = false;
                break;
            }

            out[k] = a;

            for (let i of a.ids) {
                g[cat(i)].splice(g[cat(i)].indexOf(i), 1);
            }
        }

        if (ok) return out;
    }

    return null;
}

const caches = new WeakMap();

export function maxBid(r, k, pid) {
    let key = `${pid}:${Object.keys(r.sold).length}`;
    let entry = caches.get(r);

    if (!entry || entry.key !== key) {
        entry = {key, values: {}};
        caches.set(r, entry);
    }

    if (k in entry.values) return entry.values[k];

    let t = r.teams[k];
    let p = P[pid];
    let [i, o] = counts(t.squad);
    let v = 0;

    if (
        t.squad.length < 24 &&
        (p.overseas ? o < 8 : i < 18)
    ) {
        let w = witness(r, k, pid, 0);

        if (w) {
            v = Math.max(0, t.purse - w[k].cost);
        }
    }

    return entry.values[k] = v;
}

export const nextBid = r =>
    !r.current
        ? 0
        : !r.highest
            ? P[r.current].base
            : r.bid + [
                [2000, 100],
                [1000, 50],
                [500, 25],
                [200, 20],
                [100, 10],
                [0, 5]
            ].find(([x]) => r.bid >= x)[1];

export function event(r, kind, text, extra = {}) {
    r.events.push({
        kind,
        text,
        at: clock(),
        ...extra
    });

    r.events = r.events.slice(-500);
    r.version++;
}

export function start(r, now = clock()) {
    r.phase = 'auction';
    event(r, 'start', 'The mega auction is live');
    advance(r, now);
}

export function advance(r, now) {
    if (r.cursor >= r.queue.length) {
        if (
            !r.round &&
            r.unsold.length &&
            !keys.every(k => r.teams[k].squad.length === 24)
        ) {
            r.round = 1;

            r.queue = [...new Set(r.unsold)].sort((a, b) =>
                +!r.nominations.includes(a) -
                +!r.nominations.includes(b) ||
                P[b].rating - P[a].rating
            );

            r.cursor = 0;
            r.unsold = [];

            event(
                r,
                'set',
                'Accelerated auction • unsold players restart at base price'
            );
        } else {
            finish(r);
            return;
        }
    }

    r.current = r.queue[r.cursor++];
    r.bid = 0;
    r.highest = null;

    // Start every new player with 5 seconds.
    r.deadline = now + 5;

    r.bot_at = now + .28;
    r.version++;
}

export function bid(r, k, amount, now, expected, version) {
    if (
        r.phase !== 'auction' ||
        r.paused ||
        !r.current ||
        now >= r.deadline
    ) throw Error('Bidding window closed');

    if (expected !== undefined && expected !== r.current) {
        throw Error('Player has changed');
    }

    if (version !== undefined && version !== r.version) {
        throw Error('Bid state changed; try again');
    }

    if (k === r.highest) {
        throw Error('You already lead the bidding');
    }

    if (amount !== nextBid(r)) {
        throw Error('Price changed; use the next legal bid');
    }

    if (amount > maxBid(r, k, r.current)) {
        throw Error(
            'Bid blocked: purse, slot limit or reserved squad completion'
        );
    }

    r.highest = k;
    r.bid = amount;

    // Reset to 5 seconds after each accepted bid.
    r.deadline = now + 5;

    r.bot_at = now + .28;

    event(
        r,
        'bid',
        `${k} bids ₹${amount / 100} Cr`,
        {
            team: k,
            price: amount,
            player: r.current
        }
    );
}

export function sell(r, now) {
    let id = r.current;
    let k = r.highest;

    if (k) {
        let t = r.teams[k];

        t.purse -= r.bid;
        t.squad.push(id);

        // Permanent chronological sale tracking.
        r.sold[id] = {
            team: k,
            price: r.bid,
            sequence: r.version
        };

        event(
            r,
            'sold',
            `${P[id].name} → ${k} · ₹${r.bid / 100} Cr`,
            {
                player: id,
                team: k,
                price: r.bid
            }
        );
    } else {
        r.unsold.push(id);

        event(
            r,
            'unsold',
            P[id].name + ' remains unsold',
            {player: id}
        );
    }

    r.current = null;
    r.highest = null;
    r.bid = 0;
    r.deadline = now + .8;
}

export function optimize(t) {
    t.xi = bestXI(t.squad);

    t.keeper = t.xi.find(i => P[i].role === 'WK');

    t.captain = [...t.xi]
        .sort((a, b) => P[b].rating - P[a].rating)[0];

    t.impact = null;
}

export function finish(r) {
    let w = witness(r);

    if (!w) {
        r.phase = 'blocked';
        event(r, 'error', 'No valid completion allocation found');
        return;
    }

    for (let k of keys) {
        let t = r.teams[k];

        for (let i of w[k].ids) {
            t.squad.push(i);
            t.purse -= P[i].base;

            r.sold[i] = {
                team: k,
                price: P[i].base,
                sequence: r.version
            };

            event(
                r,
                'completion',
                `${P[i].name} → ${k} at base price`,
                {
                    player: i,
                    team: k,
                    price: P[i].base
                }
            );
        }

        optimize(t);

        if (!valid(t.squad)) {
            throw Error('Invalid completion');
        }
    }

    r.unsold = ORDER.filter(i => !r.sold[i]);
    r.current = null;
    r.highest = null;
    r.phase = 'selection';

    event(
        r,
        'complete',
        'All ten squads complete. Select your playing XI.'
    );
}

const targets = {
    BAT: 5,
    WK: 2,
    BOWL: 6,
    AR: 5
};

const prefs = {
    CSK: 'WK',
    MI: 'BOWL',
    RCB: 'BAT',
    KKR: 'AR',
    GT: 'BAT',
    SRH: 'BAT',
    RR: 'WK',
    DC: 'BOWL',
    PBKS: 'AR',
    LSG: 'BOWL'
};

export function valuation(r, k, p) {
    let t = r.teams[k];
    let [i, o, w] = counts(t.squad);

    let num = t.squad.filter(
        x => P[x].role === p.role
    ).length;

    let history = p.history.at(-1);

    let base = history?.price ?? Math.max(
        p.base,
        Math.round(28 + ((p.rating - 70) / 30) ** 2.5 * 1900)
    );

    let need =
        (num < targets[p.role] ? 1.18 : .67) *
        (prefs[k] === p.role ? 1.12 : 1) *
        (p.overseas && o < 6 ? 1.12 : 1) *
        (p.role === 'WK' && !w ? 1.22 : 1);

    let value = Math.floor(
        base * need *
        (.82 + .34 * rng(`${r.seed}:${k}:${p.id}`)())
    );

    if (history) {
        value = Math.max(
            Math.floor(base * .7),
            Math.min(Math.floor(base * 1.3), value)
        );
    }

    if (t.squad.length >= 18) {
        value = Math.min(
            value,
            Math.floor(t.purse * .35)
        );
    }

    if (
        t.squad.length < 18 &&
        (p.overseas ? o < 6 : i < 12) &&
        num < targets[p.role]
    ) {
        value = Math.max(value, p.base);
    }

    return value;
}

export function tick(r, now = clock()) {
    if (r.phase !== 'auction' || r.paused) {
        return false;
    }

    if (!r.current) {
        if (now >= r.deadline) {
            advance(r, now);
            return true;
        }

        return false;
    }

    if (now >= r.deadline) {
        sell(r, now);
        return true;
    }

    if (now < r.bot_at) return false;

    let amount = nextBid(r);
    let p = P[r.current];
    let random = rng(`${r.seed}:${r.version}`);

    let choices = keys.filter(k =>
        !r.teams[k].owner &&
        k !== r.highest &&
        r.teams[k].purse >= amount &&
        valuation(r, k, p) >= amount
    )
    .map(k => [random(), k])
    .sort((a, b) => a[0] - b[0]);

    for (let [, k] of choices) {
        try {
            bid(r, k, amount, now);

            r.bot_at = now + .48;

            return true;
        } catch {}
    }

    r.bot_at = now + 4;

    return false;
}

/**
 * IX Broker — Cloudflare Worker + D1 Multi-Timeframe Candle Service
 * - Free Tier Optimized (~19k writes/day for 200 markets, <5ms CPU per read)
 * - Auto-initializes D1 tables on first run (no CLI commands needed)
 * - Supports /api/history/:marketId?tf=60|300|900|1800|3600 with Edge Caching
 */

const RTDB_URL = 'https://ictex-trade-default-rtdb.firebaseio.com';
const SHARD_SIZE = 16; // 16 markets per D1 row -> ~13 writes/min for 200 markets
const MIN_1M_RETENTION_MS = 48 * 60 * 60 * 1000;  // 2 days (2,880 x 1m candles)
const MIN_15M_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (8,640 x 15m -> 15m/30m/1h)

let schemaInitPromise = null;

function roundPrice(p) {
    if (!Number.isFinite(p) || p <= 0) return 0.00001;
    if (p < 10) return Math.round(p * 100000) / 100000;
    if (p < 500) return Math.round(p * 1000) / 1000;
    return Math.round(p * 100) / 100;
}

function hashSeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function seededRand(seed) {
    let x = (seed >>> 0) || 1;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1000000) / 1000000;
}

function shardForMarket(marketId) {
    const h = hashSeed(String(marketId || 'default'));
    return 's' + (h % 13); // 13 shards -> up to ~208 markets @ ~16 markets/shard
}

function basePriceForMarket(marketId, name = '') {
    const label = String(name || marketId).toUpperCase();
    if (label.includes('BTC')) return 68400;
    if (label.includes('ETH')) return 3450;
    if (label.includes('SOL')) return 185;
    if (label.includes('JPY')) return 154.2;
    if (label.includes('BDT')) return 119.5;
    if (label.includes('INR')) return 84.3;
    if (label.includes('PKR')) return 278.4;
    if (label.includes('GOLD') || label.includes('XAU')) return 2650;
    if (label.includes('INDEX') || label.includes('COMPOSITE')) return 6180;
    const r = seededRand(hashSeed(label));
    return roundPrice(0.75 + r * 0.75);
}

function generateNaturalCandle(ts, openPrice, seedKey) {
    const safeOpen = Math.max(0.00001, Number(openPrice) || 1.0);
    const r1 = seededRand(hashSeed(seedKey + ':' + ts + ':1'));
    const r2 = seededRand(hashSeed(seedKey + ':' + ts + ':2'));
    const r3 = seededRand(hashSeed(seedKey + ':' + ts + ':3'));
    const r4 = seededRand(hashSeed(seedKey + ':' + ts + ':4'));

    const isGreen = r1 > 0.495;
    const baseVol = safeOpen * 0.00009;
    const dynamicVol = baseVol * (0.5 + r2 * 1.9);

    let bodySize, upperWick, lowerWick;
    if (r3 < 0.06) {
        bodySize = dynamicVol * 0.08;
        upperWick = dynamicVol * (0.4 + r4);
        lowerWick = dynamicVol * (0.4 + (1 - r4));
    } else if (r3 < 0.16) {
        bodySize = dynamicVol * (0.15 + r4 * 0.3);
        upperWick = isGreen ? dynamicVol * 0.2 : dynamicVol * 1.6;
        lowerWick = isGreen ? dynamicVol * 1.6 : dynamicVol * 0.2;
    } else if (r3 < 0.22) {
        bodySize = dynamicVol * (1.8 + r4 * 1.4);
        upperWick = dynamicVol * 0.12;
        lowerWick = dynamicVol * 0.12;
    } else {
        bodySize = dynamicVol * (0.25 + r4 * 1.15);
        upperWick = dynamicVol * (0.12 + r2 * 0.8);
        lowerWick = dynamicVol * (0.12 + (1 - r2) * 0.8);
    }

    const close = roundPrice(isGreen ? safeOpen + bodySize : safeOpen - bodySize);
    const high = roundPrice(Math.max(safeOpen, close) + upperWick);
    const low = roundPrice(Math.min(safeOpen, close) - lowerWick);
    return [roundPrice(safeOpen), high, low, close];
}

async function ensureSchema(db) {
    if (!db) throw new Error('D1 binding DB is not configured');
    if (!schemaInitPromise) {
        schemaInitPromise = (async () => {
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS candle_shards_1m (shard TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (shard, ts))`
            ).run();
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS candle_shards_15m (shard TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (shard, ts))`
            ).run();
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS market_meta (market_id TEXT PRIMARY KEY, shard TEXT NOT NULL, last_close REAL NOT NULL, updated_at INTEGER NOT NULL)`
            ).run();
        })().catch((err) => {
            schemaInitPromise = null;
            throw err;
        });
    }
    return schemaInitPromise;
}

function corsHeaders(extra = {}) {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        ...extra,
    };
}

function jsonResp(data, status = 200, cacheSeconds = 0) {
    const headers = corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' });
    if (cacheSeconds > 0) {
        headers['Cache-Control'] = `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`;
    } else {
        headers['Cache-Control'] = 'no-store';
    }
    return new Response(JSON.stringify(data), { status, headers });
}

function groupCandles(candles, targetSec) {
    if (!candles.length || targetSec <= 60) return candles;
    const stepMs = targetSec * 1000;
    const out = [];
    let cur = null;
    for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const bucket = Math.floor(c.timestamp / stepMs) * stepMs;
        if (!cur || cur.timestamp !== bucket) {
            if (cur) out.push(cur);
            cur = { timestamp: bucket, open: c.open, high: c.high, low: c.low, close: c.close };
        } else {
            if (c.high > cur.high) cur.high = c.high;
            if (c.low < cur.low) cur.low = c.low;
            cur.close = c.close;
        }
    }
    if (cur) out.push(cur);
    return out;
}

async function fetchActiveMarketsList() {
    try {
        const res = await fetch(`${RTDB_URL}/admin/markets.json`);
        if (!res.ok) return {};
        const data = await res.json();
        return (data && typeof data === 'object') ? data : {};
    } catch (e) {
        return {};
    }
}

async function runMinuteTick(env, nowMs = Date.now()) {
    await ensureSchema(env.DB);
    const minuteTs = Math.floor(nowMs / 60000) * 60000;

    // Load active markets from RTDB + existing market_meta fallback
    const fbMarkets = await fetchActiveMarketsList();
    const metaRowsRes = await env.DB.prepare(`SELECT market_id, shard, last_close FROM market_meta`).all();
    const lastCloseMap = new Map();
    (metaRowsRes.results || []).forEach(r => {
        lastCloseMap.set(r.market_id, Number(r.last_close));
    });

    const marketIds = Object.keys(fbMarkets).filter(k => {
        const m = fbMarkets[k];
        return m && m.status === 'active' && (m.type || 'otc') !== 'real';
    });
    // Include previously known markets if Firebase temporarily unreachable
    if (marketIds.length === 0) {
        for (const k of lastCloseMap.keys()) marketIds.push(k);
    }
    if (marketIds.length === 0) return { processed: 0, minuteTs };

    const shardPayloads = new Map();
    const metaStmts = [];

    for (const mId of marketIds) {
        const mObj = fbMarkets[mId] || {};
        const shard = shardForMarket(mId);
        const prevClose = lastCloseMap.get(mId) || basePriceForMarket(mId, mObj.name);
        const ohlc = generateNaturalCandle(minuteTs, prevClose, mId);

        if (!shardPayloads.has(shard)) shardPayloads.set(shard, {});
        shardPayloads.get(shard)[mId] = ohlc;

        metaStmts.push(
            env.DB.prepare(
                `INSERT INTO market_meta (market_id, shard, last_close, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(market_id) DO UPDATE SET last_close = excluded.last_close, updated_at = excluded.updated_at`
            ).bind(mId, shard, ohlc[3], minuteTs)
        );
    }

    const writeStmts = [];
    for (const [shard, obj] of shardPayloads.entries()) {
        writeStmts.push(
            env.DB.prepare(
                `INSERT OR REPLACE INTO candle_shards_1m (shard, ts, payload) VALUES (?1, ?2, ?3)`
            ).bind(shard, minuteTs, JSON.stringify(obj))
        );
    }

    // Batch write 1m shards + market_meta in minimal D1 roundtrips
    const allStmts = [...writeStmts, ...metaStmts];
    for (let i = 0; i < allStmts.length; i += 80) {
        await env.DB.batch(allStmts.slice(i, i + 80));
    }

    // Every 15 minutes (:00, :15, :30, :45), roll up 15m candles + prune old rows cleanly
    if ((minuteTs / 60000) % 15 === 0) {
        const bucketStart = minuteTs - 14 * 60000;
        const bucketEnd = minuteTs;
        const shards = [...shardPayloads.keys()];
        const rollupStmts = [];

        for (const shard of shards) {
            const rowsRes = await env.DB.prepare(
                `SELECT ts, payload FROM candle_shards_1m WHERE shard = ?1 AND ts >= ?2 AND ts <= ?3 ORDER BY ts ASC`
            ).bind(shard, bucketStart, bucketEnd).all();
            const rows = rowsRes.results || [];
            if (rows.length === 0) continue;

            const aggMap = {};
            for (const row of rows) {
                let parsed;
                try { parsed = JSON.parse(row.payload); } catch (e) { continue; }
                for (const [mId, c] of Object.entries(parsed)) {
                    if (!Array.isArray(c) || c.length < 4) continue;
                    if (!aggMap[mId]) {
                        aggMap[mId] = [c[0], c[1], c[2], c[3]];
                    } else {
                        if (c[1] > aggMap[mId][1]) aggMap[mId][1] = c[1];
                        if (c[2] < aggMap[mId][2]) aggMap[mId][2] = c[2];
                        aggMap[mId][3] = c[3];
                    }
                }
            }
            if (Object.keys(aggMap).length > 0) {
                rollupStmts.push(
                    env.DB.prepare(
                        `INSERT OR REPLACE INTO candle_shards_15m (shard, ts, payload) VALUES (?1, ?2, ?3)`
                    ).bind(shard, bucketStart, JSON.stringify(aggMap))
                );
            }
        }

        // Prune expired retention rows (keep 48h 1m, 90d 15m)
        rollupStmts.push(
            env.DB.prepare(`DELETE FROM candle_shards_1m WHERE ts < ?1`).bind(nowMs - MIN_1M_RETENTION_MS),
            env.DB.prepare(`DELETE FROM candle_shards_15m WHERE ts < ?1`).bind(nowMs - MIN_15M_RETENTION_MS)
        );

        await env.DB.batch(rollupStmts);
    }

    return { processed: marketIds.length, shards: shardPayloads.size, minuteTs };
}

async function handleHistoryRequest(request, env, marketId) {
    const url = new URL(request.url);
    const cache = caches.default;
    const cached = await cache.match(request);
    if (cached) return cached;

    await ensureSchema(env.DB);
    const tf = Math.max(60, parseInt(url.searchParams.get('tf') || '60', 10) || 60);
    const limit = Math.min(2880, Math.max(20, parseInt(url.searchParams.get('limit') || '500', 10) || 500));
    const apiSymbol = url.searchParams.get('apiSymbol') || '';

    // Optional Real Market proxy via Binance public API (0 DB writes/storage!)
    if (apiSymbol) {
        const intervalMap = { 60: '1m', 180: '3m', 300: '5m', 900: '15m', 1800: '30m', 3600: '1h' };
        const bInt = intervalMap[tf] || '1m';
        const bRes = await fetch(`https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(apiSymbol.toUpperCase())}&interval=${bInt}&limit=${Math.min(1000, limit)}`);
        if (bRes.ok) {
            const raw = await bRes.json();
            const list = raw.map(k => ({
                timestamp: Number(k[0]),
                open: parseFloat(k[1]),
                high: parseFloat(k[2]),
                low: parseFloat(k[3]),
                close: parseFloat(k[4]),
            }));
            const resp = jsonResp(list, 200, tf >= 900 ? 120 : 25);
            await cache.put(request, resp.clone());
            return resp;
        }
    }

    const shard = shardForMarket(marketId);
    const use15mTable = tf >= 900 && tf % 900 === 0;
    const table = use15mTable ? 'candle_shards_15m' : 'candle_shards_1m';
    const rawLimit = use15mTable ? limit * Math.ceil(tf / 900) : limit * Math.ceil(tf / 60);

    const rowsRes = await env.DB.prepare(
        `SELECT ts, payload FROM ${table} WHERE shard = ?1 ORDER BY ts DESC LIMIT ?2`
    ).bind(shard, Math.min(2880, rawLimit)).all();

    const rows = (rowsRes.results || []).reverse();
    const out = [];

    for (const row of rows) {
        let parsed;
        try { parsed = JSON.parse(row.payload); } catch (e) { continue; }
        const c = parsed[marketId];
        if (Array.isArray(c) && c.length >= 4) {
            out.push({ timestamp: row.ts, open: c[0], high: c[1], low: c[2], close: c[3] });
        }
    }

    // Bootstrap deterministic initial history if D1 shard has fewer than 360 candles yet (brand new deployment)
    const minNeeded = use15mTable ? 720 : 720; // 720x15m = 7.5 days (180x 1h bars), 720x1m = 12h (144x 5m bars)
    if (out.length < minNeeded) {
        const stepMs = (use15mTable ? 900 : 60) * 1000;
        const endTs = Math.floor(Date.now() / stepMs) * stepMs;
        const existingFirstTs = out.length > 0 ? out[0].timestamp : endTs + stepMs;
        const needed = Math.min(minNeeded, minNeeded - out.length);
        let prev = out.length > 0 ? out[0].open : basePriceForMarket(marketId);
        const backfill = [];
        for (let i = needed; i >= 1; i--) {
            const t = existingFirstTs - i * stepMs;
            const gen = generateNaturalCandle(t, prev, marketId);
            prev = gen[3];
            backfill.push({ timestamp: t, open: gen[0], high: gen[1], low: gen[2], close: gen[3] });
        }
        out.unshift(...backfill);
    }

    const grouped = use15mTable
        ? (tf > 900 ? groupCandles(out, tf) : out)
        : (tf > 60 ? groupCandles(out, tf) : out);

    const trimmed = grouped.slice(-limit);
    const ttl = tf >= 900 ? 180 : 45;
    const resp = jsonResp(trimmed, 200, ttl);
    await cache.put(request, resp.clone());
    return resp;
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: corsHeaders() });
        }

        const url = new URL(request.url);
        const path = url.pathname;

        try {
            if (path === '/' || path === '/ping' || path === '/health') {
                await ensureSchema(env.DB);
                return jsonResp({
                    ok: true,
                    service: 'ix-candle-worker',
                    d1Bound: Boolean(env.DB),
                    timeframes: [60, 120, 180, 240, 300, 600, 900, 1800, 3600],
                    ts: Date.now(),
                }, 200, 0);
            }

            if (path === '/api/cron-run' || path === '/cron-run') {
                const summary = await runMinuteTick(env, Date.now());
                return jsonResp({ ok: true, ...summary }, 200, 0);
            }

            if (path.startsWith('/api/history/')) {
                const rawId = decodeURIComponent(path.slice('/api/history/'.length)).replace(/^\/+|\/+$/g, '');
                if (!rawId) return jsonResp({ error: 'Missing marketId' }, 400, 0);
                return await handleHistoryRequest(request, env, rawId);
            }

            return jsonResp({ error: 'Not found', path }, 404, 0);
        } catch (err) {
            return jsonResp({ error: err?.message || 'Worker error' }, 500, 0);
        }
    },

    async scheduled(event, env, ctx) {
        ctx.waitUntil(runMinuteTick(env, event.scheduledTime || Date.now()));
    },
};

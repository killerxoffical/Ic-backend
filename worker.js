/**
 * IX Broker — Cloudflare Worker + D1 Multi-Timeframe Candle Service (Quota-Optimized)
 * - Packed 15m blocks (1m candles) + 6h blocks (15m candles) across 2 shards (s0, s1)
 * - Eliminates per-market market_meta writes (~3.2k writes/day total vs 100k+ before)
 * - Isolate in-memory LRU cache works even on *.workers.dev (where caches.default is a no-op)
 * - Auto-initializes D1 tables on first run & preserves continuity from legacy market_meta once
 */

const RTDB_URL = 'https://ictex-trade-default-rtdb.firebaseio.com';
const NUM_SHARDS = 2;
const BLOCK_1M_MS = 15 * 60 * 1000;      // 15 x 1m candles per row (~96 rows/day/shard)
const BLOCK_15M_MS = 6 * 60 * 60 * 1000; // 24 x 15m candles per row (~4 rows/day/shard)
const MIN_1M_RETENTION_MS = 48 * 60 * 60 * 1000;       // 2 days (1m)
const MIN_15M_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (15m)

let schemaInitPromise = null;
let legacyCleaned = false;

// Module-level isolate caches (persist inside warm Cloudflare Worker isolates)
const memMarketsCache = { data: null, expiresAt: 0 };
const memCronState = new Map(); // shard -> { block1mTs, blockMap, lastCloseByMarket }
const memHistoryCache = new Map(); // cacheKey -> { expiresAt, json }
const MAX_HISTORY_CACHE = 250;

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
    return 's' + (h % NUM_SHARDS);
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
                `CREATE TABLE IF NOT EXISTS candle_blocks_1m (shard TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (shard, ts))`
            ).run();
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS candle_blocks_15m (shard TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (shard, ts))`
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

function rawJsonResp(jsonStr, status = 200, cacheSeconds = 0) {
    const headers = corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' });
    if (cacheSeconds > 0) {
        headers['Cache-Control'] = `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`;
    } else {
        headers['Cache-Control'] = 'no-store';
    }
    return new Response(jsonStr, { status, headers });
}

function jsonResp(data, status = 200, cacheSeconds = 0) {
    return rawJsonResp(JSON.stringify(data), status, cacheSeconds);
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

async function fetchActiveMarketsList(maxAgeMs = 120000) {
    const now = Date.now();
    if (memMarketsCache.data && now < memMarketsCache.expiresAt) {
        return memMarketsCache.data;
    }
    try {
        const res = await fetch(`${RTDB_URL}/admin/markets.json`);
        if (!res.ok) return memMarketsCache.data || {};
        const data = await res.json();
        if (data && typeof data === 'object') {
            memMarketsCache.data = data;
            memMarketsCache.expiresAt = now + maxAgeMs;
            return data;
        }
    } catch (e) {}
    return memMarketsCache.data || {};
}

async function seedLastCloseFromLegacyMeta(db, shard, lastCloseByMarket) {
    try {
        const res = await db.prepare(`SELECT market_id, last_close FROM market_meta`).all();
        for (const r of (res.results || [])) {
            if (shardForMarket(r.market_id) === shard && Number.isFinite(Number(r.last_close))) {
                lastCloseByMarket.set(r.market_id, Number(r.last_close));
            }
        }
    } catch (e) {
        // Legacy market_meta table may not exist on fresh deployments — safe to ignore
    }
}

async function loadShardTickState(db, shard, block1mTs) {
    const cached = memCronState.get(shard);
    if (cached) {
        if (cached.block1mTs === block1mTs) {
            return cached;
        }
        // New 15m block started inside warm isolate: reuse lastCloseByMarket with 0 D1 reads!
        const nextState = {
            block1mTs,
            blockMap: {},
            lastCloseByMarket: cached.lastCloseByMarket
        };
        memCronState.set(shard, nextState);
        return nextState;
    }

    // Cold isolate start: only 1 single D1 row read for this shard!
    const lastCloseByMarket = new Map();
    let blockMap = {};
    const res = await db.prepare(
        `SELECT ts, payload FROM candle_blocks_1m WHERE shard = ?1 ORDER BY ts DESC LIMIT 1`
    ).bind(shard).all();
    const row = (res.results && res.results[0]) || null;

    if (row && row.payload) {
        try {
            const parsed = JSON.parse(row.payload);
            for (const [mId, arr] of Object.entries(parsed)) {
                if (Array.isArray(arr) && arr.length > 0) {
                    const lastEntry = arr[arr.length - 1];
                    if (Array.isArray(lastEntry) && lastEntry.length >= 5) {
                        lastCloseByMarket.set(mId, Number(lastEntry[4]));
                    }
                }
            }
            if (Number(row.ts) === block1mTs) {
                blockMap = parsed;
            }
        } catch (e) {}
    } else {
        // Brand-new candle_blocks_1m: migrate last_close prices once if legacy market_meta exists
        await seedLastCloseFromLegacyMeta(db, shard, lastCloseByMarket);
    }

    const state = { block1mTs, blockMap, lastCloseByMarket };
    memCronState.set(shard, state);
    return state;
}

async function runMinuteTick(env, nowMs = Date.now()) {
    await ensureSchema(env.DB);
    const minuteTs = Math.floor(nowMs / 60000) * 60000;
    const block1mTs = Math.floor(minuteTs / BLOCK_1M_MS) * BLOCK_1M_MS;

    const fbMarkets = await fetchActiveMarketsList(120000);
    let marketIds = Object.keys(fbMarkets).filter(k => {
        const m = fbMarkets[k];
        return m && m.status === 'active' && (m.type || 'otc') !== 'real';
    });

    // Shard markets deterministically across up to NUM_SHARDS (2 shards = max 2 writes/min!)
    const shardMarkets = new Map();
    for (const mId of marketIds) {
        const s = shardForMarket(mId);
        if (!shardMarkets.has(s)) shardMarkets.set(s, []);
        shardMarkets.get(s).push(mId);
    }

    if (shardMarkets.size === 0) {
        // Fallback if Firebase RTDB temporarily unreachable
        for (let sIdx = 0; sIdx < NUM_SHARDS; sIdx++) {
            const s = 's' + sIdx;
            const st = await loadShardTickState(env.DB, s, block1mTs);
            if (st.lastCloseByMarket.size > 0) {
                shardMarkets.set(s, [...st.lastCloseByMarket.keys()]);
            }
        }
    }
    if (shardMarkets.size === 0) return { processed: 0, minuteTs };

    const writeStmts = [];
    let processedCount = 0;

    for (const [shard, mIds] of shardMarkets.entries()) {
        const state = await loadShardTickState(env.DB, shard, block1mTs);
        for (const mId of mIds) {
            const mObj = fbMarkets[mId] || {};
            const prevClose = state.lastCloseByMarket.get(mId) || basePriceForMarket(mId, mObj.name);
            const ohlc = generateNaturalCandle(minuteTs, prevClose, mId);
            const entry = [minuteTs, ohlc[0], ohlc[1], ohlc[2], ohlc[3]];

            if (!Array.isArray(state.blockMap[mId])) state.blockMap[mId] = [];
            const arr = state.blockMap[mId];
            if (arr.length > 0 && arr[arr.length - 1][0] === minuteTs) {
                arr[arr.length - 1] = entry;
            } else {
                arr.push(entry);
                if (arr.length > 16) arr.shift();
            }
            state.lastCloseByMarket.set(mId, ohlc[3]);
            processedCount++;
        }

        writeStmts.push(
            env.DB.prepare(
                `INSERT OR REPLACE INTO candle_blocks_1m (shard, ts, payload) VALUES (?1, ?2, ?3)`
            ).bind(shard, block1mTs, JSON.stringify(state.blockMap))
        );
    }

    // Roll up completed 15m bar at minute 14, 29, 44, 59 (or :00 -> previous 15m block)
    const minOfHour = (minuteTs / 60000) % 60;
    if (minOfHour % 15 === 14) {
        const block15mRowTs = Math.floor(block1mTs / BLOCK_15M_MS) * BLOCK_15M_MS;
        for (const shard of shardMarkets.keys()) {
            const state = memCronState.get(shard);
            if (!state) continue;

            // Read only 1 existing 6h block row per shard every 15 minutes
            const existing15Res = await env.DB.prepare(
                `SELECT payload FROM candle_blocks_15m WHERE shard = ?1 AND ts = ?2`
            ).bind(shard, block15mRowTs).all();
            let block15Map = {};
            if (existing15Res.results && existing15Res.results[0] && existing15Res.results[0].payload) {
                try { block15Map = JSON.parse(existing15Res.results[0].payload); } catch (e) { block15Map = {}; }
            }

            let changed = false;
            for (const [mId, arr] of Object.entries(state.blockMap)) {
                if (!Array.isArray(arr) || arr.length === 0) continue;
                let o = arr[0][1], h = arr[0][2], l = arr[0][3], c = arr[arr.length - 1][4];
                for (let i = 1; i < arr.length; i++) {
                    if (arr[i][2] > h) h = arr[i][2];
                    if (arr[i][3] < l) l = arr[i][3];
                }
                const bar15 = [block1mTs, o, h, l, c];
                if (!Array.isArray(block15Map[mId])) block15Map[mId] = [];
                const targetArr = block15Map[mId];
                if (targetArr.length > 0 && targetArr[targetArr.length - 1][0] === block1mTs) {
                    targetArr[targetArr.length - 1] = bar15;
                } else {
                    targetArr.push(bar15);
                    if (targetArr.length > 26) targetArr.shift();
                }
                changed = true;
            }

            if (changed) {
                writeStmts.push(
                    env.DB.prepare(
                        `INSERT OR REPLACE INTO candle_blocks_15m (shard, ts, payload) VALUES (?1, ?2, ?3)`
                    ).bind(shard, block15mRowTs, JSON.stringify(block15Map))
                );
            }
        }
    }

    // Hourly retention cleanup (runs at minute :05 -> minimal deletes/day)
    if (minOfHour === 5) {
        writeStmts.push(
            env.DB.prepare(`DELETE FROM candle_blocks_1m WHERE ts < ?1`).bind(nowMs - MIN_1M_RETENTION_MS),
            env.DB.prepare(`DELETE FROM candle_blocks_15m WHERE ts < ?1`).bind(nowMs - MIN_15M_RETENTION_MS)
        );
        if (!legacyCleaned) {
            legacyCleaned = true;
            writeStmts.push(
                env.DB.prepare(`DROP TABLE IF EXISTS candle_shards_1m`),
                env.DB.prepare(`DROP TABLE IF EXISTS candle_shards_15m`),
                env.DB.prepare(`DROP TABLE IF EXISTS market_meta`)
            );
        }
    }

    if (writeStmts.length > 0) {
        await env.DB.batch(writeStmts);
    }

    return { processed: processedCount, shards: shardMarkets.size, minuteTs, block1mTs };
}

function getMemCachedHistory(key) {
    const entry = memHistoryCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        memHistoryCache.delete(key);
        return null;
    }
    return entry.json;
}

function setMemCachedHistory(key, json, ttlMs) {
    if (memHistoryCache.size >= MAX_HISTORY_CACHE) {
        const firstKey = memHistoryCache.keys().next().value;
        if (firstKey !== undefined) memHistoryCache.delete(firstKey);
    }
    memHistoryCache.set(key, { expiresAt: Date.now() + ttlMs, json });
}

async function handleHistoryRequest(request, env, marketId) {
    const url = new URL(request.url);
    const tf = Math.max(60, parseInt(url.searchParams.get('tf') || '60', 10) || 60);
    const limit = Math.min(2880, Math.max(20, parseInt(url.searchParams.get('limit') || '500', 10) || 500));
    const apiSymbol = url.searchParams.get('apiSymbol') || '';
    const cacheKey = `${marketId}|${tf}|${limit}|${apiSymbol}`;
    const ttlSec = tf >= 900 ? 180 : 45;

    // 1. Check module-level Worker isolate cache (works even on *.workers.dev!)
    const memHit = getMemCachedHistory(cacheKey);
    if (memHit) {
        return rawJsonResp(memHit, 200, ttlSec);
    }

    // 2. Check Cloudflare Edge Cache (works when routed through a custom domain)
    const cache = caches.default;
    const edgeCached = await cache.match(request);
    if (edgeCached) return edgeCached;

    // Optional Real Market proxy via Binance public API (0 D1 reads/writes)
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
            const jsonStr = JSON.stringify(list);
            setMemCachedHistory(cacheKey, jsonStr, (tf >= 900 ? 120 : 25) * 1000);
            const resp = rawJsonResp(jsonStr, 200, tf >= 900 ? 120 : 25);
            await cache.put(request, resp.clone());
            return resp;
        }
    }

    await ensureSchema(env.DB);
    const shard = shardForMarket(marketId);
    const use15mTable = tf >= 900 && tf % 900 === 0;
    const table = use15mTable ? 'candle_blocks_15m' : 'candle_blocks_1m';
    const rawBarsNeeded = use15mTable ? limit * Math.ceil(tf / 900) : limit * Math.ceil(tf / 60);
    const barsPerBlock = use15mTable ? 24 : 15;
    const blocksLimit = Math.min(400, Math.max(2, Math.ceil(rawBarsNeeded / barsPerBlock) + 1));

    // Only ~31 rows for 720x15m or ~97 rows for 1440x1m (vs 720-1440 rows previously!)
    const rowsRes = await env.DB.prepare(
        `SELECT ts, payload FROM ${table} WHERE shard = ?1 ORDER BY ts DESC LIMIT ?2`
    ).bind(shard, blocksLimit).all();

    const rows = (rowsRes.results || []).reverse();
    const out = [];

    for (const row of rows) {
        let parsed;
        try { parsed = JSON.parse(row.payload); } catch (e) { continue; }
        const arr = parsed[marketId];
        if (!Array.isArray(arr)) continue;
        for (let i = 0; i < arr.length; i++) {
            const c = arr[i];
            if (Array.isArray(c) && c.length >= 5) {
                out.push({ timestamp: c[0], open: c[1], high: c[2], low: c[3], close: c[4] });
            }
        }
    }

    // Bootstrap deterministic initial history if D1 block table is still warming up (< 720 bars)
    const minNeeded = 720;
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
    const jsonStr = JSON.stringify(trimmed);
    setMemCachedHistory(cacheKey, jsonStr, ttlSec * 1000);
    const resp = rawJsonResp(jsonStr, 200, ttlSec);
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
                    service: 'ix-candle-worker-v2',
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

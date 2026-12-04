-- Cloudflare D1 Multi-Timeframe Candle Storage Schema (Free Tier Optimized)
-- Sharded 1m batches (2 days retention) + 15m rollups (90 days retention for 15m/30m/1h)

CREATE TABLE IF NOT EXISTS candle_shards_1m (
    shard TEXT NOT NULL,
    ts INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (shard, ts)
);

CREATE TABLE IF NOT EXISTS candle_shards_15m (
    shard TEXT NOT NULL,
    ts INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (shard, ts)
);

CREATE TABLE IF NOT EXISTS market_meta (
    market_id TEXT PRIMARY KEY,
    shard TEXT NOT NULL,
    last_close REAL NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shards_1m_ts ON candle_shards_1m(ts);
CREATE INDEX IF NOT EXISTS idx_shards_15m_ts ON candle_shards_15m(ts);

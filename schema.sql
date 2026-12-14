-- Cloudflare D1 Multi-Timeframe Candle Storage Schema (Free Tier Quota-Optimized v2)
-- 15m packed blocks (48h 1m retention) + 6h packed blocks (90d 15m retention) across 2 shards

CREATE TABLE IF NOT EXISTS candle_blocks_1m (
    shard TEXT NOT NULL,
    ts INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (shard, ts)
);

CREATE TABLE IF NOT EXISTS candle_blocks_15m (
    shard TEXT NOT NULL,
    ts INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (shard, ts)
);

CREATE INDEX IF NOT EXISTS idx_blocks_1m_ts ON candle_blocks_1m(ts);
CREATE INDEX IF NOT EXISTS idx_blocks_15m_ts ON candle_blocks_15m(ts);

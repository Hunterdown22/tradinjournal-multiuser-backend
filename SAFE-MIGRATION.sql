-- =====================================================
-- v4.7.0 SAFETY MIGRATION — Run in Supabase SQL Editor
-- This DOES NOT delete any data. It just ensures constraints
-- and helps recover from previous issues.
-- =====================================================

-- 1. Ensure unique constraint exists for upsert dedup
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE indexname = 'idx_trades_unique_external'
  ) THEN
    CREATE UNIQUE INDEX idx_trades_unique_external
    ON trades(user_id, exchange, exchange_trade_id)
    WHERE exchange_trade_id IS NOT NULL;
  END IF;
END $$;

-- 2. Show current trade count by status
SELECT status, COUNT(*) as count, exchange
FROM trades
GROUP BY status, exchange
ORDER BY status, exchange;

-- 3. Show last 10 trades to verify data exists
SELECT id, symbol, status, exchange, exchange_trade_id,
       opened_at, closed_at, pnl
FROM trades
ORDER BY created_at DESC
LIMIT 10;

-- =====================================================
-- IF YOU SEE 0 TRADES BELOW:
-- - Click "Sync Trades" button on website
-- - Check Render logs (backend service → Logs)
-- - Look for [SYNC] messages
-- =====================================================

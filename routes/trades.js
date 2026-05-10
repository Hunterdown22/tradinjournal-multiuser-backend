import express from 'express';
import { supabase } from '../config/supabase.js';
import { getTrades, getPositions } from '../services/exchangeManager.js';
import { getAllCredentials } from './connect.js';

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const { exchange, symbol, limit = 200, offset = 0, status, side, from_date, to_date } = req.query;
    let query = supabase
      .from('trades')
      .select('*', { count: 'exact' })
      .eq('user_id', req.userId)
      .order('closed_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);
    if (exchange) query = query.eq('exchange', exchange.toLowerCase());
    if (symbol) query = query.ilike('symbol', `%${symbol.toUpperCase()}%`);
    if (status) query = query.eq('status', status);
    if (side) query = query.eq('side', side.toUpperCase());
    if (from_date) query = query.gte('opened_at', from_date);
    if (to_date) query = query.lte('opened_at', to_date);
    const { data, error, count } = await query;
    if (error) throw error;

    // Fetch journal entries for these trades
    const tradeIds = (data || []).map(t => t.id);
    let journalMap = {};
    if (tradeIds.length > 0) {
      const { data: journals } = await supabase
        .from('journal')
        .select('*')
        .eq('user_id', req.userId)
        .in('trade_id', tradeIds);
      (journals || []).forEach(j => { if (j.trade_id) journalMap[j.trade_id] = j; });
    }

    // Attach journal to each trade
    const tradesWithJournal = (data || []).map(t => ({ ...t, journal: journalMap[t.id] || null }));

    res.json({ trades: tradesWithJournal, total: count, limit: parseInt(limit), offset: parseInt(offset) });
  } catch (err) { next(err); }
});

router.delete('/all', async (req, res, next) => {
  try {
    const { error } = await supabase.from('trades').delete().eq('user_id', req.userId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) { next(err); }
});

// Cleanup stale "open" trades that are actually closed
router.post('/cleanup-stale', async (req, res, next) => {
  try {
    // Mark trades as closed if they've been "open" for >24 hours and have an exit_price
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const { data: staleTrades } = await supabase
      .from('trades')
      .select('id, exchange, status, closed_at, exit_price')
      .eq('user_id', req.userId)
      .eq('status', 'open')
      .lt('closed_at', oneDayAgo);

    let updated = 0;
    if (staleTrades && staleTrades.length > 0) {
      // Bulk update: mark all old "open" Binance trades as closed
      const { error } = await supabase
        .from('trades')
        .update({ status: 'closed' })
        .eq('user_id', req.userId)
        .eq('status', 'open')
        .lt('closed_at', oneDayAgo);
      if (error) throw error;
      updated = staleTrades.length;
    }

    res.json({
      success: true,
      stale_trades_found: staleTrades?.length || 0,
      marked_as_closed: updated,
      sample: (staleTrades || []).slice(0, 5)
    });
  } catch (err) { next(err); }
});

router.get('/stats/summary', async (req, res, next) => {
  try {
    const { data: allTrades, error } = await supabase
      .from('trades')
      .select('pnl, pnl_percent, opened_at, closed_at, symbol, side, exchange, status, quantity, entry_price')
      .eq('user_id', req.userId)
      .order('closed_at', { ascending: false });
    if (error) throw error;
    const trades = (allTrades || []).filter(t => t.status === 'closed');
    const openTrades = (allTrades || []).filter(t => t.status === 'open');
    const list = trades;
    const wins = list.filter(t => parseFloat(t.pnl) > 0);
    const losses = list.filter(t => parseFloat(t.pnl) < 0);
    const totalPnl = list.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0);
    const grossProfit = wins.reduce((s, t) => s + parseFloat(t.pnl), 0);
    const grossLoss = losses.reduce((s, t) => s + Math.abs(parseFloat(t.pnl)), 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const todayList = list.filter(t => new Date(t.closed_at) >= today);
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const monthList = list.filter(t => new Date(t.closed_at) >= monthStart);
    const sortedByPnl = [...list].sort((a, b) => (parseFloat(b.pnl) || 0) - (parseFloat(a.pnl) || 0));
    const durations = list.filter(t => t.opened_at && t.closed_at)
      .map(t => (new Date(t.closed_at) - new Date(t.opened_at)) / 60000)
      .filter(d => d > 0);
    const avgDuration = durations.length ? durations.reduce((s, d) => s + d, 0) / durations.length : 0;
    const dayMap = {};
    list.forEach(t => {
      const d = new Date(t.closed_at).toISOString().split('T')[0];
      dayMap[d] = (dayMap[d] || 0) + (parseFloat(t.pnl) || 0);
    });
    const dayEntries = Object.entries(dayMap).sort((a, b) => b[1] - a[1]);
    const bestDay = dayEntries[0] || [null, 0];
    const worstDay = dayEntries[dayEntries.length - 1] || [null, 0];

    res.json({
      total_trades: list.length,
      open_trades: openTrades.length,
      total_with_open: list.length + openTrades.length,
      wins: wins.length,
      losses: losses.length,
      win_rate: list.length ? (wins.length / list.length) * 100 : 0,
      total_pnl: totalPnl,
      gross_profit: grossProfit,
      gross_loss: grossLoss,
      profit_factor: grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 999 : 0),
      avg_win: wins.length ? grossProfit / wins.length : 0,
      avg_loss: losses.length ? grossLoss / losses.length : 0,
      best_trade: parseFloat(sortedByPnl[0]?.pnl || 0),
      worst_trade: parseFloat(sortedByPnl[sortedByPnl.length - 1]?.pnl || 0),
      today_pnl: todayList.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0),
      today_trades: todayList.length,
      month_pnl: monthList.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0),
      month_trades: monthList.length,
      streak: calcStreak(list),
      avg_duration_minutes: avgDuration,
      best_day: { date: bestDay[0], pnl: bestDay[1] },
      worst_day: { date: worstDay[0], pnl: worstDay[1] }
    });
  } catch (err) { next(err); }
});

router.get('/stats/calendar', async (req, res, next) => {
  try {
    const { year, month } = req.query;
    const { data: trades } = await supabase
      .from('trades')
      .select('pnl, closed_at, status')
      .eq('user_id', req.userId)
      .eq('status', 'closed');
    const map = {};
    (trades || []).forEach(t => {
      const d = new Date(t.closed_at);
      if (year && d.getFullYear() !== parseInt(year)) return;
      if (month && d.getMonth() + 1 !== parseInt(month)) return;
      const key = d.toISOString().split('T')[0];
      if (!map[key]) map[key] = { date: key, pnl: 0, trades: 0, wins: 0, losses: 0 };
      const pnl = parseFloat(t.pnl) || 0;
      map[key].pnl += pnl;
      map[key].trades++;
      if (pnl > 0) map[key].wins++;
      if (pnl < 0) map[key].losses++;
    });
    res.json({ days: Object.values(map).sort((a, b) => a.date.localeCompare(b.date)) });
  } catch (err) { next(err); }
});

router.get('/stats/monthly', async (req, res, next) => {
  try {
    const { data: trades } = await supabase
      .from('trades')
      .select('pnl, closed_at')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('closed_at', { ascending: true });
    const map = {};
    (trades || []).forEach(t => {
      const d = new Date(t.closed_at);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!map[key]) map[key] = { month: key, pnl: 0, trades: 0, wins: 0, losses: 0 };
      const pnl = parseFloat(t.pnl) || 0;
      map[key].pnl += pnl;
      map[key].trades++;
      if (pnl > 0) map[key].wins++;
      else if (pnl < 0) map[key].losses++;
    });
    res.json({ months: Object.values(map) });
  } catch (err) { next(err); }
});

router.get('/stats/day-of-week', async (req, res, next) => {
  try {
    const { tz_offset = 330, basis = 'closed_at' } = req.query;
    const offsetMs = parseInt(tz_offset) * 60 * 1000;
    const dateField = basis === 'opened_at' ? 'opened_at' : 'closed_at';
    const { data: trades } = await supabase
      .from('trades')
      .select(`pnl, ${dateField}`)
      .eq('user_id', req.userId)
      .eq('status', 'closed');
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const stats = days.map(d => ({ day: d, pnl: 0, trades: 0, wins: 0, losses: 0 }));
    (trades || []).forEach(t => {
      if (!t[dateField]) return;
      const localTime = new Date(new Date(t[dateField]).getTime() + offsetMs);
      const dow = localTime.getUTCDay();
      const pnl = parseFloat(t.pnl) || 0;
      stats[dow].pnl += pnl;
      stats[dow].trades++;
      if (pnl > 0) stats[dow].wins++;
      else if (pnl < 0) stats[dow].losses++;
    });
    res.json({ days: stats, tz_offset_minutes: parseInt(tz_offset), basis });
  } catch (err) { next(err); }
});

router.get('/stats/hourly', async (req, res, next) => {
  try {
    const { tz_offset = 330, basis = 'closed_at' } = req.query;
    const offsetMs = parseInt(tz_offset) * 60 * 1000;
    const dateField = basis === 'opened_at' ? 'opened_at' : 'closed_at';
    const { data: trades } = await supabase
      .from('trades')
      .select(`pnl, ${dateField}`)
      .eq('user_id', req.userId)
      .eq('status', 'closed');
    const stats = Array.from({ length: 24 }, (_, i) => ({ hour: i, pnl: 0, trades: 0, wins: 0, losses: 0 }));
    (trades || []).forEach(t => {
      if (!t[dateField]) return;
      const localTime = new Date(new Date(t[dateField]).getTime() + offsetMs);
      const h = localTime.getUTCHours();
      const pnl = parseFloat(t.pnl) || 0;
      stats[h].pnl += pnl;
      stats[h].trades++;
      if (pnl > 0) stats[h].wins++;
      else if (pnl < 0) stats[h].losses++;
    });
    res.json({ hours: stats, tz_offset_minutes: parseInt(tz_offset), basis });
  } catch (err) { next(err); }
});

// NEW: Period-based green/red days
router.get('/stats/period', async (req, res, next) => {
  try {
    const { period = 'overall', tz_offset = 330 } = req.query;
    const offsetMs = parseInt(tz_offset) * 60 * 1000;
    const { data: trades } = await supabase
      .from('trades')
      .select('pnl, closed_at')
      .eq('user_id', req.userId)
      .eq('status', 'closed');

    // Group by local date
    const dayMap = {};
    (trades || []).forEach(t => {
      const localTime = new Date(new Date(t.closed_at).getTime() + offsetMs);
      const date = localTime.toISOString().split('T')[0];
      if (!dayMap[date]) dayMap[date] = { date, pnl: 0, trades: 0, wins: 0, losses: 0 };
      const pnl = parseFloat(t.pnl) || 0;
      dayMap[date].pnl += pnl;
      dayMap[date].trades++;
      if (pnl > 0) dayMap[date].wins++;
      else if (pnl < 0) dayMap[date].losses++;
    });

    const allDays = Object.values(dayMap).sort((a, b) => a.date.localeCompare(b.date));

    // Apply period filter (using local time)
    const nowLocal = new Date(Date.now() + offsetMs);
    const todayStr = nowLocal.toISOString().split('T')[0];
    let filteredDays = allDays;

    if (period === 'today') {
      filteredDays = allDays.filter(d => d.date === todayStr);
    } else if (period === 'week') {
      const weekStart = new Date(nowLocal);
      weekStart.setUTCDate(weekStart.getUTCDate() - weekStart.getUTCDay());
      const weekStartStr = weekStart.toISOString().split('T')[0];
      filteredDays = allDays.filter(d => d.date >= weekStartStr);
    } else if (period === 'month') {
      const monthStartStr = `${nowLocal.getUTCFullYear()}-${String(nowLocal.getUTCMonth() + 1).padStart(2, '0')}-01`;
      filteredDays = allDays.filter(d => d.date >= monthStartStr);
    } else if (period === 'last7') {
      const cutoff = new Date(Date.now() + offsetMs - 7 * 86400000).toISOString().split('T')[0];
      filteredDays = allDays.filter(d => d.date >= cutoff);
    } else if (period === 'last30') {
      const cutoff = new Date(Date.now() + offsetMs - 30 * 86400000).toISOString().split('T')[0];
      filteredDays = allDays.filter(d => d.date >= cutoff);
    }

    const greenDays = filteredDays.filter(d => d.pnl > 0).length;
    const redDays = filteredDays.filter(d => d.pnl < 0).length;
    const neutralDays = filteredDays.filter(d => d.pnl === 0).length;
    const totalDays = filteredDays.length;
    const totalPnl = filteredDays.reduce((s, d) => s + d.pnl, 0);
    const avgDailyPnl = totalDays > 0 ? totalPnl / totalDays : 0;

    res.json({
      period,
      total_trading_days: totalDays,
      green_days: greenDays,
      red_days: redDays,
      neutral_days: neutralDays,
      consistency_percent: totalDays > 0 ? (greenDays / totalDays) * 100 : 0,
      total_pnl: totalPnl,
      avg_daily_pnl: avgDailyPnl,
      days: filteredDays
    });
  } catch (err) { next(err); }
});

router.get('/stats/leaderboard', async (req, res, next) => {
  try {
    const { type = 'best', limit = 10 } = req.query;
    const ascending = type === 'worst';
    const { data, error } = await supabase
      .from('trades')
      .select('*')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('pnl', { ascending })
      .limit(parseInt(limit));
    if (error) throw error;
    res.json({ type, trades: data || [] });
  } catch (err) { next(err); }
});

router.get('/stats/by-symbol', async (req, res, next) => {
  try {
    const { data: trades } = await supabase
      .from('trades')
      .select('symbol, pnl, status, exchange')
      .eq('user_id', req.userId)
      .eq('status', 'closed');
    const map = {};
    (trades || []).forEach(t => {
      if (!map[t.symbol]) map[t.symbol] = { symbol: t.symbol, trades: 0, pnl: 0, wins: 0, exchange: t.exchange };
      map[t.symbol].trades++;
      map[t.symbol].pnl += parseFloat(t.pnl) || 0;
      if (parseFloat(t.pnl) > 0) map[t.symbol].wins++;
    });
    const symbols = Object.values(map).map(s => ({
      ...s,
      win_rate: s.trades > 0 ? (s.wins / s.trades) * 100 : 0
    })).sort((a, b) => b.pnl - a.pnl);
    res.json({ symbols });
  } catch (err) { next(err); }
});

router.get('/stats/equity-curve', async (req, res, next) => {
  try {
    const { data: trades } = await supabase
      .from('trades')
      .select('pnl, closed_at, symbol')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('closed_at', { ascending: true });
    let cumulative = 0;
    const curve = (trades || []).map((t, i) => {
      cumulative += parseFloat(t.pnl) || 0;
      return { idx: i + 1, date: t.closed_at, pnl: parseFloat(t.pnl), cumulative, symbol: t.symbol };
    });
    res.json({ curve });
  } catch (err) { next(err); }
});

router.post('/sync', async (req, res, next) => {
  try {
    const { exchange } = req.body;
    const credentials = await getAllCredentials(req.userId);
    const filtered = exchange ? credentials.filter(c => c.exchange === exchange.toLowerCase()) : credentials;
    if (filtered.length === 0) return res.status(400).json({ error: 'NO_CONNECTIONS', message: 'No exchange connections' });
    const results = [];
    for (const cred of filtered) {
      try {
        console.log(`[SYNC] Starting for ${cred.exchange}...`);
        const trades = await getTrades(cred.exchange, cred.apiKey, cred.apiSecret, cred.passphrase);
        console.log(`[SYNC] ${cred.exchange} returned ${trades.length} trades from API`);
        if (trades.length === 0) {
          results.push({ exchange: cred.exchange, synced: 0, api_returned: 0, message: 'No trades from API' });
          await supabase.from('exchange_connections').update({ last_synced_at: new Date().toISOString() }).eq('id', cred.id);
          continue;
        }
        const tradesToInsert = trades.map(t => ({ user_id: req.userId, exchange: cred.exchange, ...t }));
        let synced = 0;
        let upsertErrors = [];
        for (let i = 0; i < tradesToInsert.length; i += 100) {
          const batch = tradesToInsert.slice(i, i + 100);
          const { error, data } = await supabase
            .from('trades')
            .upsert(batch, { onConflict: 'user_id,exchange,exchange_trade_id', ignoreDuplicates: false })
            .select('id');
          if (error) {
            console.error(`[SYNC ERROR] Batch ${i}: ${error.message}`, error);
            upsertErrors.push(error.message);
          } else {
            synced += data ? data.length : batch.length;
          }
        }

        // POST-SYNC MIGRATION: Move journal data from open-position entries to closed entries
        // When user journals an open trade (entry stored as `blofin-pos-{positionId}`),
        // and that position closes (now stored as `blofin-{historyId}`), we need to:
        // 1. Find the open entry by `blofin-pos-{positionId}`
        // 2. Find the new closed entry that matches (same positionId in raw_data)
        // 3. Move journal entries from open trade to closed trade
        // 4. Delete the now-orphaned open entry
        try {
          const positionIds = trades.map(t => t.raw_data?.positionId).filter(Boolean);
          if (positionIds.length > 0) {
            // Find open entries that match these positionIds
            const openExternalIds = positionIds.map(pid => `${cred.exchange}-pos-${pid}`);
            const { data: openEntries } = await supabase
              .from('trades')
              .select('id, exchange_trade_id, raw_data')
              .eq('user_id', req.userId)
              .eq('exchange', cred.exchange)
              .eq('status', 'open')
              .in('exchange_trade_id', openExternalIds);

            if (openEntries && openEntries.length > 0) {
              for (const openEntry of openEntries) {
                const positionId = openEntry.exchange_trade_id.replace(`${cred.exchange}-pos-`, '');
                // Find the closed trade(s) with matching positionId in raw_data
                const { data: closedMatches } = await supabase
                  .from('trades')
                  .select('id')
                  .eq('user_id', req.userId)
                  .eq('exchange', cred.exchange)
                  .eq('status', 'closed')
                  .filter('raw_data->>positionId', 'eq', positionId)
                  .order('closed_at', { ascending: false })
                  .limit(1);

                if (closedMatches && closedMatches.length > 0) {
                  const newClosedTradeId = closedMatches[0].id;
                  // Move journal entries from open to closed
                  await supabase
                    .from('journal')
                    .update({ trade_id: newClosedTradeId })
                    .eq('user_id', req.userId)
                    .eq('trade_id', openEntry.id);

                  // Merge raw_data preservations (chart links etc) into closed trade
                  if (openEntry.raw_data && (openEntry.raw_data.tradingview_links || openEntry.raw_data.strategies || openEntry.raw_data.emotions)) {
                    const { data: closedFull } = await supabase
                      .from('trades').select('raw_data').eq('id', newClosedTradeId).eq('user_id', req.userId).single();
                    const mergedRaw = {
                      ...(closedFull?.raw_data || {}),
                      tradingview_links: openEntry.raw_data.tradingview_links || closedFull?.raw_data?.tradingview_links,
                      strategies: openEntry.raw_data.strategies || closedFull?.raw_data?.strategies,
                      emotions: openEntry.raw_data.emotions || closedFull?.raw_data?.emotions,
                      mistakes: openEntry.raw_data.mistakes || closedFull?.raw_data?.mistakes,
                      pre_trade_thought: openEntry.raw_data.pre_trade_thought || closedFull?.raw_data?.pre_trade_thought,
                      during_trade_thought: openEntry.raw_data.during_trade_thought || closedFull?.raw_data?.during_trade_thought,
                      post_trade_thought: openEntry.raw_data.post_trade_thought || closedFull?.raw_data?.post_trade_thought,
                      confidence: openEntry.raw_data.confidence || closedFull?.raw_data?.confidence
                    };
                    await supabase.from('trades').update({ raw_data: mergedRaw }).eq('id', newClosedTradeId).eq('user_id', req.userId);
                  }

                  // Delete the now-orphaned open entry
                  await supabase.from('trades').delete().eq('id', openEntry.id).eq('user_id', req.userId);
                  console.log(`[SYNC] Migrated open→closed for position ${positionId}`);
                }
              }
            }
          }
        } catch (migrationErr) {
          console.error('[SYNC] Open→closed migration error (non-fatal):', migrationErr.message);
        }

        await supabase.from('exchange_connections').update({ last_synced_at: new Date().toISOString() }).eq('id', cred.id);
        console.log(`[SYNC] ${cred.exchange} complete: ${synced}/${trades.length} synced`);
        results.push({
          exchange: cred.exchange,
          synced,
          api_returned: trades.length,
          errors: upsertErrors.length > 0 ? upsertErrors : undefined
        });
      } catch (err) {
        console.error(`[SYNC] ${cred.exchange} FAILED:`, err.message);
        results.push({ exchange: cred.exchange, error: err.message });
      }
    }
    res.json({ success: true, results });
  } catch (err) { next(err); }
});

// Sync OPEN positions to trades table — keeps 1 entry per position
// On close, the regular /sync endpoint will update this same entry with exit data
router.post('/sync-open', async (req, res, next) => {
  try {
    const credentials = await getAllCredentials(req.userId);
    if (credentials.length === 0) return res.json({ success: true, synced: 0, message: 'No connections' });

    const results = [];
    for (const cred of credentials) {
      try {
        const positions = await getPositions(cred.exchange, cred.apiKey, cred.apiSecret, cred.passphrase);
        if (!positions || positions.length === 0) {
          results.push({ exchange: cred.exchange, open_positions: 0 });
          continue;
        }

        let created = 0, updated = 0;
        for (const p of positions) {
          if (!p.positionId) continue; // need unique ID

          const externalId = `${cred.exchange}-pos-${p.positionId}`;

          // Check if already in trades table
          const { data: existingRow } = await supabase
            .from('trades')
            .select('id, status, entry_price, quantity, raw_data')
            .eq('user_id', req.userId)
            .eq('exchange', cred.exchange)
            .eq('exchange_trade_id', externalId)
            .maybeSingle();

          if (existingRow) {
            // Position still open — UPDATE entry_price + quantity (handles DCA / averaging)
            // But ONLY update these fields, preserve user's journal data
            const entryChanged = Math.abs((existingRow.entry_price || 0) - (p.entryPrice || 0)) > 0.0001;
            const qtyChanged = Math.abs((existingRow.quantity || 0) - (p.size || 0)) > 0.00001;

            if (entryChanged || qtyChanged) {
              await supabase
                .from('trades')
                .update({
                  entry_price: p.entryPrice,
                  quantity: p.size,
                  raw_data: {
                    ...(existingRow.raw_data || {}),
                    is_open_position: true,
                    position_id: p.positionId,
                    leverage: p.leverage,
                    live_data: p.rawPosition || {},
                    last_dca_sync: new Date().toISOString()
                  }
                })
                .eq('id', existingRow.id)
                .eq('user_id', req.userId);
              updated++;
            }
            continue;
          }

          // Create new entry with status='open'
          const newTrade = {
            user_id: req.userId,
            exchange: cred.exchange,
            exchange_trade_id: externalId,
            symbol: p.symbol,
            side: p.side,
            entry_price: p.entryPrice,
            exit_price: null,
            quantity: p.size,
            pnl: 0,
            pnl_percent: 0,
            fee: 0,
            status: 'open',
            opened_at: p.openTime || new Date().toISOString(),
            closed_at: null,
            raw_data: {
              is_open_position: true,
              position_id: p.positionId,
              leverage: p.leverage,
              live_data: p.rawPosition || {}
            }
          };

          const { error: insertErr } = await supabase.from('trades').insert(newTrade);
          if (!insertErr) created++;
        }

        results.push({ exchange: cred.exchange, open_positions: positions.length, created, updated });
      } catch (err) {
        results.push({ exchange: cred.exchange, error: err.message });
      }
    }
    res.json({ success: true, results });
  } catch (err) { next(err); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('trades')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.userId)
      .single();
    if (error) throw error;
    const { data: journal } = await supabase
      .from('journal')
      .select('*')
      .eq('trade_id', req.params.id)
      .eq('user_id', req.userId)
      .maybeSingle();
    res.json({ ...data, journal });
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const body = req.body;
    const tradeId = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const entryPrice = parseFloat(body.entry_price) || 0;
    const exitPrice = body.exit_price ? parseFloat(body.exit_price) : null;
    const qty = parseFloat(body.quantity) || 0;
    let pnl = parseFloat(body.pnl) || 0;
    let pnlPercent = parseFloat(body.pnl_percent) || 0;
    if (exitPrice && entryPrice > 0 && !body.pnl) {
      const isLong = ['BUY', 'LONG'].includes((body.side || '').toUpperCase());
      pnl = isLong ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty;
      pnl -= parseFloat(body.fee || 0);
      pnlPercent = (pnl / (entryPrice * qty)) * 100;
    }
    const payload = {
      user_id: req.userId,
      exchange: body.exchange || 'manual',
      exchange_trade_id: tradeId,
      symbol: (body.symbol || '').toUpperCase(),
      side: (body.side || 'BUY').toUpperCase(),
      entry_price: entryPrice,
      exit_price: exitPrice,
      quantity: qty,
      pnl,
      pnl_percent: pnlPercent,
      fee: parseFloat(body.fee) || 0,
      status: body.status || (exitPrice ? 'closed' : 'open'),
      opened_at: body.opened_at || new Date().toISOString(),
      closed_at: body.closed_at || new Date().toISOString(),
      raw_data: {
        manual: true,
        connection_id: body.connection_id || null,
        account_label: body.account_label || null,
        strategy: body.strategy || null,
        tradingview_links: body.tradingview_links || [],
        notes: body.notes || ''
      }
    };
    const { data, error } = await supabase.from('trades').insert(payload).select().single();
    if (error) throw error;

    // Auto-create journal entry if pre/during/post thoughts provided
    if (body.pre_trade_thought || body.during_trade_thought || body.post_trade_thought || body.tradingview_links?.length) {
      await supabase.from('journal').insert({
        user_id: req.userId,
        trade_id: data.id,
        pre_trade_thought: body.pre_trade_thought || '',
        during_trade_thought: body.during_trade_thought || '',
        post_trade_thought: body.post_trade_thought || '',
        emotion: body.emotion || '',
        confidence: body.confidence || 5,
        mistake: body.mistake || 'None',
        chart_link: body.tradingview_links?.[0] || '',
        notes: body.notes || '',
        tags: body.strategy ? [body.strategy] : []
      });
    }

    res.json({ success: true, trade: data });
  } catch (err) { next(err); }
});

router.put('/:id', async (req, res, next) => {
  try {
    const body = req.body;

    // Build trade update payload (only fields that exist in trades table)
    const tradeUpdate = {};
    const tradeFields = ['symbol', 'side', 'entry_price', 'exit_price', 'quantity', 'pnl', 'pnl_percent', 'fee', 'status', 'exchange', 'opened_at', 'closed_at'];
    const numericFields = ['entry_price', 'exit_price', 'quantity', 'pnl', 'pnl_percent', 'fee'];

    for (const f of tradeFields) {
      if (body[f] !== undefined) {
        // Convert empty strings to null for numeric fields (PostgreSQL needs null, not "")
        if (numericFields.includes(f) && (body[f] === '' || body[f] === null)) {
          tradeUpdate[f] = null;
        } else if (numericFields.includes(f)) {
          const n = parseFloat(body[f]);
          tradeUpdate[f] = isNaN(n) ? null : n;
        } else {
          tradeUpdate[f] = body[f];
        }
      }
    }

    // Recalc PnL if entry/exit/qty given but pnl not given
    if (body.entry_price && body.exit_price && body.quantity && body.pnl === undefined) {
      const e = parseFloat(body.entry_price);
      const x = parseFloat(body.exit_price);
      const q = parseFloat(body.quantity);
      const f = parseFloat(body.fee || 0);
      if (!isNaN(e) && !isNaN(x) && !isNaN(q)) {
        const isLong = ['BUY', 'LONG'].includes((body.side || '').toUpperCase());
        const pnl = (isLong ? (x - e) * q : (e - x) * q) - f;
        tradeUpdate.pnl = pnl;
        if (e > 0 && q > 0) tradeUpdate.pnl_percent = (pnl / (e * q)) * 100;
      }
    }

    // Merge raw_data instead of overwriting
    if (body.raw_data) {
      const { data: existing } = await supabase
        .from('trades').select('raw_data').eq('id', req.params.id).eq('user_id', req.userId).single();
      tradeUpdate.raw_data = { ...(existing?.raw_data || {}), ...body.raw_data };
    } else {
      // Build raw_data from individual fields if any
      const rawFields = ['strategy', 'tradingview_links', 'notes', 'connection_id', 'account_label', 'tags'];
      const rawUpdates = {};
      for (const f of rawFields) {
        if (body[f] !== undefined) rawUpdates[f] = body[f];
      }
      if (Object.keys(rawUpdates).length > 0) {
        const { data: existing } = await supabase
          .from('trades').select('raw_data').eq('id', req.params.id).eq('user_id', req.userId).single();
        tradeUpdate.raw_data = { ...(existing?.raw_data || {}), ...rawUpdates };
      }
    }

    const { data, error } = await supabase
      .from('trades')
      .update(tradeUpdate)
      .eq('id', req.params.id)
      .eq('user_id', req.userId)
      .select()
      .single();
    if (error) throw error;

    // Auto-create OR update journal entry based on thoughts/emotion etc
    const hasJournalData = body.pre_trade_thought || body.during_trade_thought || body.post_trade_thought
      || body.emotion || body.confidence || body.mistake || body.tradingview_links?.length;

    if (hasJournalData) {
      const { data: existingJournal } = await supabase
        .from('journal').select('*').eq('trade_id', req.params.id).eq('user_id', req.userId).maybeSingle();

      const journalPayload = {
        user_id: req.userId,
        trade_id: req.params.id,
        pre_trade_thought: body.pre_trade_thought ?? existingJournal?.pre_trade_thought ?? '',
        during_trade_thought: body.during_trade_thought ?? existingJournal?.during_trade_thought ?? '',
        post_trade_thought: body.post_trade_thought ?? existingJournal?.post_trade_thought ?? '',
        emotion: body.emotion ?? existingJournal?.emotion ?? '',
        confidence: body.confidence ?? existingJournal?.confidence ?? 5,
        mistake: body.mistake ?? existingJournal?.mistake ?? 'None',
        chart_link: (body.tradingview_links?.[0]) ?? existingJournal?.chart_link ?? '',
        image_url: existingJournal?.image_url ?? '',
        notes: body.notes ?? existingJournal?.notes ?? '',
        tags: body.tags ?? (body.strategy ? [body.strategy] : existingJournal?.tags ?? [])
      };

      if (existingJournal) {
        await supabase.from('journal').update(journalPayload).eq('id', existingJournal.id).eq('user_id', req.userId);
      } else {
        await supabase.from('journal').insert(journalPayload);
      }
    }

    res.json({ success: true, trade: data });
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase
      .from('trades')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.userId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) { next(err); }
});

function calcStreak(trades) {
  if (!trades.length) return 0;
  let streak = 0;
  const isWinning = parseFloat(trades[0].pnl) > 0;
  for (const t of trades) {
    const pnl = parseFloat(t.pnl) || 0;
    if ((isWinning && pnl > 0) || (!isWinning && pnl < 0)) streak++;
    else break;
  }
  return isWinning ? streak : -streak;
}

export default router;

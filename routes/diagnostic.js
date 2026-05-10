import express from 'express';
import axios from 'axios';
import CryptoJS from 'crypto-js';
import { supabase } from '../config/supabase.js';
import { getAllCredentials } from './connect.js';
import blofinService from '../services/blofinService.js';

const router = express.Router();
const BLOFIN_BASE = 'https://openapi.blofin.com';

function signBlofin(timestamp, method, requestPath, body, apiSecret) {
  const nonce = timestamp;
  const message = requestPath + method + timestamp + nonce + (body || '');
  const hmac = CryptoJS.HmacSHA256(message, apiSecret);
  const hex = hmac.toString(CryptoJS.enc.Hex);
  return CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(hex));
}

function buildHeaders(apiKey, apiSecret, passphrase, method, path) {
  const timestamp = Date.now().toString();
  const signature = signBlofin(timestamp, method, path, '', apiSecret);
  return {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': signature,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-NONCE': timestamp,
    'ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json'
  };
}

router.get('/full', async (req, res) => {
  const report = {
    timestamp: new Date().toISOString(),
    issues_being_diagnosed: [
      'Issue 1: Blofin candle/chart data fetch (eye icon empty)',
      'Issue 2: AVG Trade Time calculation accuracy',
      'Issue 3: Day of Week / Hour of Day correctness',
      'Issue 4: Green/Red days range (overall/month/week)',
      'Issue 5: Avg Daily P&L calculation',
      'Issue 6: User settings (presets) saved in DB after SQL run',
      'Issue 7: Journal entries vs total trades coverage',
      'Issue 8: AI context — what data is actually injected'
    ],
    findings: {}
  };

  try {
    // ===== ISSUE 1: BLOFIN CANDLES TEST =====
    try {
      const candles = await blofinService.getCandles('XAU-USDT', '15m', 5);
      report.findings.issue_1_candles = {
        status: candles.length > 0 ? 'WORKING' : 'EMPTY',
        sample_count: candles.length,
        first_candle: candles[0] || null,
        last_candle: candles[candles.length - 1] || null
      };
    } catch (err) {
      report.findings.issue_1_candles = { status: 'ERROR', error: err.message };
    }

    // ===== Get all closed trades for analysis =====
    const { data: dbTrades } = await supabase
      .from('trades')
      .select('*')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('closed_at', { ascending: true });

    const closedTrades = dbTrades || [];

    // ===== ISSUE 2: AVG TRADE TIME =====
    const tradeDurations = closedTrades.map(t => {
      const open = new Date(t.opened_at).getTime();
      const close = new Date(t.closed_at).getTime();
      return (close - open) / 60000; // minutes
    }).filter(d => d > 0);

    const avgMinutes = tradeDurations.length > 0
      ? tradeDurations.reduce((s, d) => s + d, 0) / tradeDurations.length
      : 0;

    report.findings.issue_2_avg_trade_time = {
      total_trades_analyzed: tradeDurations.length,
      avg_minutes: avgMinutes.toFixed(2),
      avg_hours: (avgMinutes / 60).toFixed(2),
      avg_display: avgMinutes < 60 ? `${avgMinutes.toFixed(0)}m`
                 : avgMinutes < 1440 ? `${(avgMinutes / 60).toFixed(1)}h`
                 : `${(avgMinutes / 1440).toFixed(1)}d`,
      shortest_trade_min: Math.min(...tradeDurations).toFixed(2),
      longest_trade_min: Math.max(...tradeDurations).toFixed(2),
      sample_5_durations: tradeDurations.slice(0, 5).map(d => `${d.toFixed(0)}min`)
    };

    // ===== ISSUE 3: DAY OF WEEK / HOUR OF DAY =====
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const dowStats = days.map(d => ({ day: d, pnl: 0, trades: 0, wins: 0, losses: 0 }));
    const hourStats = Array.from({ length: 24 }, (_, i) => ({ hour: i, pnl: 0, trades: 0, wins: 0, losses: 0 }));

    closedTrades.forEach(t => {
      const d = new Date(t.closed_at);
      const dow = d.getDay();
      const h = d.getHours();
      const pnl = parseFloat(t.pnl) || 0;
      dowStats[dow].pnl += pnl;
      dowStats[dow].trades++;
      hourStats[h].pnl += pnl;
      hourStats[h].trades++;
      if (pnl > 0) { dowStats[dow].wins++; hourStats[h].wins++; }
      else if (pnl < 0) { dowStats[dow].losses++; hourStats[h].losses++; }
    });

    report.findings.issue_3_dow_hour = {
      day_of_week: dowStats.filter(d => d.trades > 0).map(d => ({
        day: d.day,
        trades: d.trades,
        pnl: d.pnl.toFixed(2),
        win_rate: ((d.wins / d.trades) * 100).toFixed(0) + '%'
      })),
      hour_of_day_active: hourStats.filter(h => h.trades > 0).map(h => ({
        hour: `${String(h.hour).padStart(2, '0')}:00`,
        trades: h.trades,
        pnl: h.pnl.toFixed(2)
      })),
      timezone_note: 'These calculations use server timezone (UTC). Ensure user timezone matches expectation.'
    };

    // ===== ISSUE 4: GREEN/RED DAYS BY PERIOD =====
    const dayMap = {};
    closedTrades.forEach(t => {
      const date = new Date(t.closed_at).toISOString().split('T')[0];
      if (!dayMap[date]) dayMap[date] = { date, pnl: 0, trades: 0 };
      dayMap[date].pnl += parseFloat(t.pnl) || 0;
      dayMap[date].trades++;
    });
    const allDays = Object.values(dayMap);

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const weekStart = new Date(today); weekStart.setDate(today.getDate() - today.getDay());
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);

    const filterByDate = (start) => allDays.filter(d => new Date(d.date) >= start);

    const calcGR = (days) => ({
      total: days.length,
      green: days.filter(d => d.pnl > 0).length,
      red: days.filter(d => d.pnl < 0).length,
      neutral: days.filter(d => d.pnl === 0).length
    });

    report.findings.issue_4_green_red_days = {
      overall: calcGR(allDays),
      this_month: calcGR(filterByDate(monthStart)),
      this_week: calcGR(filterByDate(weekStart)),
      last_30_days: calcGR(filterByDate(new Date(Date.now() - 30 * 86400000))),
      last_7_days: calcGR(filterByDate(new Date(Date.now() - 7 * 86400000))),
      current_progress_tracker_shows: 'overall (all-time)'
    };

    // ===== ISSUE 5: AVG DAILY P&L =====
    const totalPnl = closedTrades.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0);
    report.findings.issue_5_avg_daily_pnl = {
      total_pnl: totalPnl.toFixed(2),
      total_unique_trading_days: allDays.length,
      avg_pnl_per_trading_day: allDays.length > 0 ? (totalPnl / allDays.length).toFixed(2) : 'N/A',
      avg_pnl_per_trade: closedTrades.length > 0 ? (totalPnl / closedTrades.length).toFixed(2) : 'N/A',
      first_trade_date: closedTrades[0]?.closed_at?.split('T')[0],
      last_trade_date: closedTrades[closedTrades.length - 1]?.closed_at?.split('T')[0]
    };

    // ===== ISSUE 6: USER SETTINGS (presets) =====
    try {
      const { data: userRow } = await supabase
        .from('users')
        .select('id, settings')
        .eq('id', req.userId)
        .single();

      report.findings.issue_6_user_settings = {
        column_exists: 'settings' in (userRow || {}),
        settings_value: userRow?.settings || null,
        has_strategies: Array.isArray(userRow?.settings?.strategies),
        has_emotions: Array.isArray(userRow?.settings?.emotions),
        has_mistakes: Array.isArray(userRow?.settings?.mistakes),
        has_goals: !!userRow?.settings?.goals
      };
    } catch (err) {
      report.findings.issue_6_user_settings = {
        error: err.message,
        likely_cause: 'settings column may not exist in users table'
      };
    }

    // ===== ISSUE 7: JOURNAL COVERAGE =====
    const { data: journals } = await supabase
      .from('journal')
      .select('id, trade_id, emotion, confidence, mistake, chart_link, image_url, tags, pre_trade_thought, post_trade_thought')
      .eq('user_id', req.userId);

    const journalMap = {};
    (journals || []).forEach(j => {
      if (j.trade_id) journalMap[j.trade_id] = j;
    });

    const tradesWithJournal = closedTrades.filter(t => journalMap[t.id]);
    const tradesWithCharts = closedTrades.filter(t =>
      (t.raw_data?.tradingview_links?.length > 0) ||
      journalMap[t.id]?.chart_link ||
      journalMap[t.id]?.image_url
    );

    report.findings.issue_7_journal_coverage = {
      total_closed_trades: closedTrades.length,
      total_journal_entries: (journals || []).length,
      trades_with_journal: tradesWithJournal.length,
      trades_with_charts_or_images: tradesWithCharts.length,
      journal_coverage_percent: closedTrades.length > 0
        ? ((tradesWithJournal.length / closedTrades.length) * 100).toFixed(1) + '%'
        : '0%',
      sample_journal_entries: (journals || []).slice(0, 3).map(j => ({
        trade_id: j.trade_id,
        has_emotion: !!j.emotion,
        has_thoughts: !!(j.pre_trade_thought || j.post_trade_thought),
        has_chart: !!(j.chart_link || j.image_url),
        tags: j.tags
      }))
    };

    // ===== ISSUE 8: AI CONTEXT QUALITY =====
    const wins = closedTrades.filter(t => parseFloat(t.pnl) > 0);
    const losses = closedTrades.filter(t => parseFloat(t.pnl) < 0);
    const symbolMap = {};
    closedTrades.forEach(t => {
      if (!symbolMap[t.symbol]) symbolMap[t.symbol] = { count: 0, pnl: 0, wins: 0 };
      symbolMap[t.symbol].count++;
      symbolMap[t.symbol].pnl += parseFloat(t.pnl) || 0;
      if (parseFloat(t.pnl) > 0) symbolMap[t.symbol].wins++;
    });

    report.findings.issue_8_ai_context_check = {
      data_available_for_ai: {
        total_trades: closedTrades.length,
        win_loss: `${wins.length}W / ${losses.length}L`,
        win_rate: ((wins.length / closedTrades.length) * 100).toFixed(1) + '%',
        symbols_traded: Object.keys(symbolMap).length,
        top_symbol: Object.entries(symbolMap).sort((a, b) => b[1].pnl - a[1].pnl)[0]?.[0],
        worst_symbol: Object.entries(symbolMap).sort((a, b) => a[1].pnl - b[1].pnl)[0]?.[0],
        date_range: closedTrades.length > 0
          ? `${closedTrades[0].closed_at.split('T')[0]} to ${closedTrades[closedTrades.length - 1].closed_at.split('T')[0]}`
          : 'no data',
        journal_entries: (journals || []).length,
        unique_emotions_logged: [...new Set((journals || []).map(j => j.emotion).filter(Boolean))],
        unique_mistakes_logged: [...new Set((journals || []).map(j => j.mistake).filter(m => m && m !== 'None'))]
      },
      ai_chat_endpoint_test: '/api/ai/chat — context built from full trades + journals',
      note: 'If AI says "I cant access data", the issue is in prompt construction, not data availability'
    };

    res.json(report);

  } catch (err) {
    res.status(500).json({
      error: err.message,
      partial_report: report
    });
  }
});

// Trade-by-trade verification - each trade with its day/hour assignment
router.get('/verify-time', async (req, res) => {
  try {
    const offsetMs = 330 * 60 * 1000; // IST
    const { data: trades } = await supabase
      .from('trades')
      .select('id, symbol, side, pnl, opened_at, closed_at')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('opened_at', { ascending: false });

    const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const formatIST = (d) => {
      const local = new Date(d.getTime() + offsetMs);
      const yyyy = local.getUTCFullYear();
      const mm = String(local.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(local.getUTCDate()).padStart(2, '0');
      let h = local.getUTCHours();
      const mi = String(local.getUTCMinutes()).padStart(2, '0');
      const ampm = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 || 12;
      return `${yyyy}-${mm}-${dd} ${String(h12).padStart(2, '0')}:${mi} ${ampm}`;
    };

    // Format each trade with full IST detail
    const tradeDetails = (trades || []).map(t => {
      const opened = new Date(t.opened_at);
      const closed = new Date(t.closed_at);
      const localOpen = new Date(opened.getTime() + offsetMs);
      const localClose = new Date(closed.getTime() + offsetMs);
      return {
        symbol: t.symbol,
        side: t.side,
        pnl: parseFloat(t.pnl).toFixed(2),
        ist_entry: formatIST(opened),
        entry_day: dows[localOpen.getUTCDay()],
        entry_hour: localOpen.getUTCHours(),
        ist_exit: formatIST(closed),
        exit_day: dows[localClose.getUTCDay()],
        exit_hour: localClose.getUTCHours()
      };
    });

    // Group by entry day
    const entryDayMap = {};
    const entryHourMap = {};
    tradeDetails.forEach(t => {
      if (!entryDayMap[t.entry_day]) entryDayMap[t.entry_day] = { trades: 0, pnl: 0, list: [] };
      entryDayMap[t.entry_day].trades++;
      entryDayMap[t.entry_day].pnl += parseFloat(t.pnl);
      entryDayMap[t.entry_day].list.push(`${t.symbol} ${t.ist_entry} ($${t.pnl})`);

      const hKey = t.entry_hour;
      if (!entryHourMap[hKey]) entryHourMap[hKey] = { trades: 0, pnl: 0, list: [] };
      entryHourMap[hKey].trades++;
      entryHourMap[hKey].pnl += parseFloat(t.pnl);
      entryHourMap[hKey].list.push(`${t.symbol} ${t.ist_entry} ($${t.pnl})`);
    });

    res.json({
      total_trades: tradeDetails.length,
      summary_by_entry_day: Object.entries(entryDayMap).map(([day, d]) => ({
        day,
        trades: d.trades,
        pnl: d.pnl.toFixed(2),
        sample_trades: d.list.slice(0, 5)
      })),
      summary_by_entry_hour: Object.entries(entryHourMap).sort((a, b) => a[0] - b[0]).map(([hour, d]) => ({
        hour: `${hour.padStart(2, '0')}:00`,
        trades: d.trades,
        pnl: d.pnl.toFixed(2),
        trades_in_this_hour: d.list
      })),
      all_trades_detailed: tradeDetails.slice(0, 50)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;

// === TIMEZONE COMPARISON DIAGNOSTIC ===
router.get('/timezone', async (req, res) => {
  try {
    const { tz_offset = 330 } = req.query; // IST default
    const offsetMs = parseInt(tz_offset) * 60 * 1000;

    const { data: trades } = await supabase
      .from('trades')
      .select('id, symbol, side, pnl, opened_at, closed_at')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('closed_at', { ascending: false });

    const dows = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    // Show first 10 trades with both UTC and IST conversions
    const sampleTrades = (trades || []).slice(0, 10).map(t => {
      const utcDate = new Date(t.closed_at);
      const localDate = new Date(utcDate.getTime() + offsetMs);
      return {
        symbol: t.symbol,
        pnl: t.pnl,
        closed_at_raw: t.closed_at,
        utc_day: dows[utcDate.getUTCDay()],
        utc_hour: utcDate.getUTCHours(),
        ist_day: dows[localDate.getUTCDay()],
        ist_hour: localDate.getUTCHours(),
        ist_full_time: localDate.toISOString().replace('T', ' ').slice(0, 16) + ' IST'
      };
    });

    // Compute DOW stats both ways
    const utcDowStats = dows.map(d => ({ day: d, pnl: 0, trades: 0 }));
    const istDowStats = dows.map(d => ({ day: d, pnl: 0, trades: 0 }));
    const utcHourStats = Array.from({ length: 24 }, (_, h) => ({ hour: h, pnl: 0, trades: 0 }));
    const istHourStats = Array.from({ length: 24 }, (_, h) => ({ hour: h, pnl: 0, trades: 0 }));

    (trades || []).forEach(t => {
      const utcDate = new Date(t.closed_at);
      const localDate = new Date(utcDate.getTime() + offsetMs);
      const pnl = parseFloat(t.pnl) || 0;

      utcDowStats[utcDate.getUTCDay()].pnl += pnl;
      utcDowStats[utcDate.getUTCDay()].trades++;
      utcHourStats[utcDate.getUTCHours()].pnl += pnl;
      utcHourStats[utcDate.getUTCHours()].trades++;

      istDowStats[localDate.getUTCDay()].pnl += pnl;
      istDowStats[localDate.getUTCDay()].trades++;
      istHourStats[localDate.getUTCHours()].pnl += pnl;
      istHourStats[localDate.getUTCHours()].trades++;
    });

    res.json({
      tz_offset_minutes: parseInt(tz_offset),
      total_trades: (trades || []).length,
      sample_first_10_trades_with_dates: sampleTrades,
      dow_stats_utc: utcDowStats.filter(d => d.trades > 0).map(d => ({ ...d, pnl: d.pnl.toFixed(2) })),
      dow_stats_ist: istDowStats.filter(d => d.trades > 0).map(d => ({ ...d, pnl: d.pnl.toFixed(2) })),
      hour_stats_utc: utcHourStats.filter(h => h.trades > 0).map(h => ({ ...h, pnl: h.pnl.toFixed(2) })),
      hour_stats_ist: istHourStats.filter(h => h.trades > 0).map(h => ({ ...h, pnl: h.pnl.toFixed(2) })),
      explanation: 'Compare ist_day with what your Trades table shows. If they match, code is correct.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sync diagnostic - shows what's happening with sync
router.get('/sync-status', async (req, res) => {
  try {
    const credentials = await getAllCredentials(req.userId);
    const result = {
      connections: credentials.length,
      exchanges: [],
      database: {}
    };

    // Check DB state
    const { count: dbTotal } = await supabase
      .from('trades')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', req.userId);

    const { count: dbClosed } = await supabase
      .from('trades')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', req.userId)
      .eq('status', 'closed');

    const { count: dbOpen } = await supabase
      .from('trades')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', req.userId)
      .eq('status', 'open');

    const { data: lastTrade } = await supabase
      .from('trades')
      .select('symbol, status, exchange_trade_id, closed_at, opened_at')
      .eq('user_id', req.userId)
      .order('closed_at', { ascending: false })
      .limit(1);

    result.database = {
      total_trades: dbTotal || 0,
      closed_trades: dbClosed || 0,
      open_trades: dbOpen || 0,
      last_trade: lastTrade?.[0] || null
    };

    // Check each exchange
    for (const cred of credentials) {
      try {
        const apiTrades = await blofinService.getTrades(cred.apiKey, cred.apiSecret, cred.passphrase);
        const apiPositions = await blofinService.getPositions(cred.apiKey, cred.apiSecret, cred.passphrase);
        result.exchanges.push({
          exchange: cred.exchange,
          api_returned_closed: apiTrades.length,
          api_returned_open: apiPositions.length,
          first_3_closed_ids: apiTrades.slice(0, 3).map(t => t.exchange_trade_id),
          first_3_positions: apiPositions.slice(0, 3).map(p => ({
            symbol: p.symbol,
            positionId: p.positionId,
            external_id_format: `${cred.exchange}-pos-${p.positionId}`
          }))
        });
      } catch (err) {
        result.exchanges.push({ exchange: cred.exchange, error: err.message });
      }
    }

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

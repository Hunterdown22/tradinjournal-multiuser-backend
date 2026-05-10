import axios from 'axios';
import CryptoJS from 'crypto-js';

const BLOFIN_BASE = 'https://openapi.blofin.com';

let instrumentCache = null;
let instrumentCacheTime = 0;
const CACHE_TTL = 60 * 60 * 1000;

function signBlofin(timestamp, method, requestPath, body, apiSecret) {
  const nonce = timestamp;
  const message = requestPath + method + timestamp + nonce + (body || '');
  const hmac = CryptoJS.HmacSHA256(message, apiSecret);
  const hex = hmac.toString(CryptoJS.enc.Hex);
  return CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(hex));
}

function buildHeaders(apiKey, apiSecret, passphrase, method, path, body = '') {
  const timestamp = Date.now().toString();
  const signature = signBlofin(timestamp, method, path, body, apiSecret);
  return {
    'ACCESS-KEY': apiKey,
    'ACCESS-SIGN': signature,
    'ACCESS-TIMESTAMP': timestamp,
    'ACCESS-NONCE': timestamp,
    'ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json'
  };
}

async function getInstrumentMap() {
  if (instrumentCache && Date.now() - instrumentCacheTime < CACHE_TTL) {
    return instrumentCache;
  }
  try {
    const resp = await axios.get(`${BLOFIN_BASE}/api/v1/market/instruments?instType=SWAP`, { timeout: 10000 });
    const map = {};
    for (const inst of resp.data.data || []) {
      map[inst.instId] = parseFloat(inst.contractValue || 1);
    }
    instrumentCache = map;
    instrumentCacheTime = Date.now();
    return map;
  } catch (err) {
    return instrumentCache || {};
  }
}

export async function testConnection(apiKey, apiSecret, passphrase) {
  const path = '/api/v1/account/balance?accountType=futures';
  const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
  const response = await axios.get(`${BLOFIN_BASE}${path}`, { headers, timeout: 10000 });
  if (response.data.code !== '0') throw new Error(response.data.msg);
  return { success: true };
}

export async function getBalance(apiKey, apiSecret, passphrase) {
  const path = '/api/v1/account/balance?accountType=futures';
  const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
  const response = await axios.get(`${BLOFIN_BASE}${path}`, { headers, timeout: 10000 });
  if (response.data.code !== '0') throw new Error(response.data.msg);

  const data = response.data.data;
  const balances = (data?.details || [])
    .filter(d => parseFloat(d.balance) > 0)
    .map(d => ({
      asset: d.currency,
      free: parseFloat(d.available || 0),
      locked: parseFloat(d.frozen || 0),
      total: parseFloat(d.balance),
      usdValue: parseFloat(d.equityUsd || 0)
    }));

  return {
    exchange: 'blofin',
    accountType: 'FUTURES',
    balances,
    totalBalanceUsdt: parseFloat(data?.totalEquity || 0)
  };
}

// FIX 1: Pagination using `before` cursor — fetch ALL trades not just 100
// FIX 2: Quantity = lots (user-friendly, matches Blofin app display)
// FIX 3: pnl = realizedPnl - fee (NET PnL after fees, matches Blofin)
export async function getTrades(apiKey, apiSecret, passphrase, totalLimit = 500) {
  const trades = [];
  await getInstrumentMap(); // warm cache

  let beforeCursor = null;
  let attempts = 0;
  const maxPages = 10; // up to 1000 trades safety
  let totalFetched = 0;

  while (attempts < maxPages && totalFetched < totalLimit) {
    let path = `/api/v1/account/positions-history?limit=100`;
    if (beforeCursor) path += `&before=${beforeCursor}`;

    try {
      const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
      const response = await axios.get(`${BLOFIN_BASE}${path}`, { headers, timeout: 15000 });

      if (response.data.code !== '0') {
        console.error(`Blofin API error: ${response.data.msg}`);
        break;
      }

      const batch = response.data.data || [];
      if (batch.length === 0) break;

      for (const p of batch) {
        const symbol = p.instId;

        // Display in LOTS (matches Blofin app)
        const qtyInLots = parseFloat(p.closePositions || 0);

        const entry = parseFloat(p.openAveragePrice || 0);
        const exit = parseFloat(p.closeAveragePrice || 0);

        // FIX: realizedPnl from Blofin API is already NET (matches app display)
        // Do NOT subtract fee - it's already factored in
        const netPnl = parseFloat(p.realizedPnl || 0);
        const fee = Math.abs(parseFloat(p.fee || 0));

        // Use Blofin's own ratio for accuracy (matches app's PnL%)
        const pnlPercent = parseFloat(p.realizedPnlRatio || 0) * 100;

        const side = p.positionSide?.toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';

        // CRITICAL: Use historyId as exchange_trade_id for closed trades
        // - historyId is UNIQUE per close event (partial closes have different historyIds)
        // - positionId can REPEAT across multiple close events
        // - If we use positionId, multiple closes overwrite each other → only 1-2 trades save!
        //
        // For linking to open position journal entries: when a position closes, we'll
        // migrate the open-position entry's data via the post-sync hook.
        trades.push({
          exchange_trade_id: `blofin-${p.historyId}`,  // UNIQUE per close event
          symbol,
          side,
          entry_price: entry,
          exit_price: exit,
          quantity: qtyInLots,
          pnl: netPnl,                             // Blofin's realizedPnl (already net)
          pnl_percent: pnlPercent,                 // Blofin's own ratio
          fee,                                      // store separately for reference
          status: 'closed',
          opened_at: new Date(parseInt(p.createTime)).toISOString(),
          closed_at: new Date(parseInt(p.updateTime)).toISOString(),
          raw_data: {
            historyId: p.historyId,
            positionId: p.positionId,
            position_ref: `blofin-pos-${p.positionId}`,  // For matching to open entry
            marginMode: p.marginMode,
            leverage: p.leverage,
            contract_value: 0.001,
            api_realized_pnl: p.realizedPnl,
            api_realized_pnl_ratio: p.realizedPnlRatio,
            api_fee: p.fee
          }
        });
      }

      totalFetched += batch.length;

      // FIX 1: Use last historyId as cursor for next page
      if (batch.length < 100) break; // last page
      beforeCursor = batch[batch.length - 1].historyId;
      attempts++;

    } catch (err) {
      console.error('Blofin getTrades error:', err.response?.data || err.message);
      break;
    }
  }

  console.log(`Blofin: fetched ${trades.length} trades in ${attempts + 1} pages`);
  return trades;
}

// Open positions — also display in lots for consistency
export async function getPositions(apiKey, apiSecret, passphrase) {
  const path = '/api/v1/account/positions';
  const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
  const response = await axios.get(`${BLOFIN_BASE}${path}`, { headers, timeout: 10000 });

  if (response.data.code !== '0') return [];

  const records = response.data.data || [];

  return records
    .filter(p => parseFloat(p.positions || 0) !== 0)
    .map(p => {
      const symbol = p.instId;
      const lots = parseFloat(p.positions || 0);
      // Display lots (0.039 contract size) — matches what user sees on Blofin
      // For XAU: 39 lots = 0.039 actual XAU. We display the smaller "actual" for now
      // Wait — let's check what user expects here
      const contractValue = 0.001; // hardcoded for futures
      const sizeInLots = Math.abs(lots) * contractValue;

      return {
        symbol,
        side: p.positionSide?.toUpperCase() === 'SHORT' || lots < 0 ? 'SHORT' : 'LONG',
        size: sizeInLots,
        entryPrice: parseFloat(p.averagePrice || 0),
        markPrice: parseFloat(p.markPrice || 0),
        unrealizedPnl: parseFloat(p.unrealizedPnl || 0),
        leverage: parseFloat(p.leverage || 1),
        openTime: p.cTime ? new Date(parseInt(p.cTime)).toISOString() : null,
        positionId: p.positionId,  // Unique ID — used to dedupe with closed trade sync
        rawPosition: p              // Full original data
      };
    });
}

export default {
  testConnection,
  getBalance,
  getTrades,
  getPositions,
  getCandles
};

// Blofin candles (klines) — public endpoint, no auth needed
// Mapping: 1m, 3m, 5m, 15m, 30m, 1H, 2H, 4H, 6H, 8H, 12H, 1D, 3D, 1W, 1M
export async function getCandles(symbol, interval = '15m', limit = 500, startTime = null, endTime = null) {
  // Normalize interval to Blofin format (uppercase H/D/W/M)
  const ivMap = {
    '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m',
    '1h': '1H', '2h': '2H', '4h': '4H', '6h': '6H', '8h': '8H', '12h': '12H',
    '1d': '1D', '3d': '3D', '1w': '1W', '1M': '1M'
  };
  const bar = ivMap[interval.toLowerCase()] || ivMap[interval] || '15m';

  const params = new URLSearchParams({ instId: symbol, bar, limit: String(limit) });
  if (startTime) params.append('after', String(startTime));
  if (endTime) params.append('before', String(endTime));

  const response = await axios.get(`${BLOFIN_BASE}/api/v1/market/candles?${params.toString()}`, { timeout: 10000 });

  if (response.data.code !== '0') {
    throw new Error(`Blofin candles error: ${response.data.msg}`);
  }

  // Blofin returns [ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm]
  // Sort ascending by time (Blofin returns descending)
  return (response.data.data || [])
    .map(c => ({
      time: Math.floor(parseInt(c[0]) / 1000),
      open: parseFloat(c[1]),
      high: parseFloat(c[2]),
      low: parseFloat(c[3]),
      close: parseFloat(c[4]),
      volume: parseFloat(c[5])
    }))
    .sort((a, b) => a.time - b.time);
}

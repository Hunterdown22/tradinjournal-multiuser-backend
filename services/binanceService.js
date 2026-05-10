import axios from 'axios';
import CryptoJS from 'crypto-js';

const BINANCE_BASE = 'https://api.binance.com';
const BINANCE_FUTURES = 'https://fapi.binance.com';

function sign(queryString, apiSecret) {
  return CryptoJS.HmacSHA256(queryString, apiSecret).toString(CryptoJS.enc.Hex);
}

function buildSignedUrl(baseUrl, endpoint, params, apiSecret) {
  const timestamp = Date.now();
  const queryParams = { ...params, timestamp, recvWindow: 60000 };
  const queryString = Object.entries(queryParams).map(([k, v]) => `${k}=${v}`).join('&');
  const signature = sign(queryString, apiSecret);
  return `${baseUrl}${endpoint}?${queryString}&signature=${signature}`;
}

export async function testConnection(apiKey, apiSecret) {
  const url = buildSignedUrl(BINANCE_BASE, '/api/v3/account', {}, apiSecret);
  const response = await axios.get(url, {
    headers: { 'X-MBX-APIKEY': apiKey },
    timeout: 10000
  });
  return { success: true, accountType: response.data.accountType };
}

/**
 * Get all prices in one call (efficient)
 */
async function getAllPrices() {
  try {
    const res = await axios.get(`${BINANCE_BASE}/api/v3/ticker/price`, { timeout: 8000 });
    return res.data.reduce((acc, p) => { acc[p.symbol] = parseFloat(p.price); return acc; }, {});
  } catch {
    return {};
  }
}

export async function getBalance(apiKey, apiSecret) {
  const url = buildSignedUrl(BINANCE_BASE, '/api/v3/account', {}, apiSecret);
  const response = await axios.get(url, {
    headers: { 'X-MBX-APIKEY': apiKey },
    timeout: 10000
  });

  const prices = await getAllPrices();
  let totalUsdt = 0;

  const balances = response.data.balances
    .filter(b => parseFloat(b.free) > 0 || parseFloat(b.locked) > 0)
    .map(b => {
      const total = parseFloat(b.free) + parseFloat(b.locked);
      let usdValue = 0;
      if (['USDT', 'USDC', 'BUSD', 'FDUSD', 'DAI'].includes(b.asset)) {
        usdValue = total;
      } else {
        const sym = `${b.asset}USDT`;
        if (prices[sym]) usdValue = total * prices[sym];
      }
      totalUsdt += usdValue;
      return {
        asset: b.asset,
        free: parseFloat(b.free),
        locked: parseFloat(b.locked),
        total,
        usdValue
      };
    })
    .sort((a, b) => b.usdValue - a.usdValue);

  return {
    exchange: 'binance',
    accountType: response.data.accountType,
    balances,
    totalBalanceUsdt: totalUsdt
  };
}

/**
 * Get raw spot trades for a symbol
 */
async function getRawSpotTrades(apiKey, apiSecret, symbol, limit = 1000) {
  const url = buildSignedUrl(BINANCE_BASE, '/api/v3/myTrades', { symbol, limit }, apiSecret);
  const response = await axios.get(url, {
    headers: { 'X-MBX-APIKEY': apiKey },
    timeout: 15000
  });
  return response.data;
}

/**
 * FIFO PnL calculation for buy/sell pairs
 * Properly calculates entry price, exit price, PnL for closed trades
 */
function calculatePnLFromTrades(rawTrades, symbol) {
  const sorted = [...rawTrades].sort((a, b) => a.time - b.time);
  const buyQueue = []; // FIFO queue of {price, qty, fee, time, id}
  const closedTrades = [];

  for (const t of sorted) {
    const qty = parseFloat(t.qty);
    const price = parseFloat(t.price);
    const fee = parseFloat(t.commission);
    const feeAsset = t.commissionAsset;
    const time = t.time;

    if (t.isBuyer) {
      buyQueue.push({ price, qty, fee, feeAsset, time, id: t.id });
    } else {
      // SELL - match against buys (FIFO)
      let remainingSell = qty;
      let totalCost = 0;
      let totalBuyFee = 0;
      let earliestBuyTime = time;
      let firstBuyId = null;

      while (remainingSell > 0 && buyQueue.length > 0) {
        const buy = buyQueue[0];
        const matchQty = Math.min(remainingSell, buy.qty);

        totalCost += matchQty * buy.price;
        const feePortion = (buy.fee * (matchQty / buy.qty));
        totalBuyFee += feePortion;
        if (!firstBuyId) firstBuyId = buy.id;
        if (buy.time < earliestBuyTime) earliestBuyTime = buy.time;

        buy.qty -= matchQty;
        buy.fee -= feePortion;
        remainingSell -= matchQty;

        if (buy.qty <= 0.00000001) buyQueue.shift();
      }

      const matchedQty = qty - remainingSell;
      if (matchedQty > 0) {
        const avgEntry = totalCost / matchedQty;
        const exitValue = matchedQty * price;
        const pnl = exitValue - totalCost - fee - totalBuyFee;
        const pnlPercent = totalCost > 0 ? (pnl / totalCost) * 100 : 0;

        closedTrades.push({
          exchange_trade_id: `${symbol}-${t.id}`,
          symbol,
          side: 'SELL',
          entry_price: avgEntry,
          exit_price: price,
          quantity: matchedQty,
          pnl,
          pnl_percent: pnlPercent,
          fee: fee + totalBuyFee,
          status: 'closed',
          opened_at: new Date(earliestBuyTime).toISOString(),
          closed_at: new Date(time).toISOString(),
          raw_data: { sellId: t.id, firstBuyId, ...t }
        });
      }
    }
  }

  // Open positions - remaining buys without sells
  for (const buy of buyQueue) {
    if (buy.qty > 0.00000001) {
      closedTrades.push({
        exchange_trade_id: `${symbol}-open-${buy.id}`,
        symbol,
        side: 'BUY',
        entry_price: buy.price,
        exit_price: null,
        quantity: buy.qty,
        pnl: 0,
        pnl_percent: 0,
        fee: buy.fee,
        status: 'open',
        opened_at: new Date(buy.time).toISOString(),
        closed_at: new Date(buy.time).toISOString(),
        raw_data: { id: buy.id, type: 'open_position' }
      });
    }
  }

  return closedTrades;
}

/**
 * Get all spot trades with PROPER PnL
 */
export async function getAllSpotTrades(apiKey, apiSecret) {
  const account = await getBalance(apiKey, apiSecret);
  const symbols = new Set();

  // User's current holdings
  for (const balance of account.balances) {
    if (!['USDT', 'USDC', 'BUSD', 'FDUSD', 'DAI'].includes(balance.asset)) {
      symbols.add(`${balance.asset}USDT`);
    }
  }

  // Common popular pairs (in case user traded them earlier)
  const popular = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'ADAUSDT',
    'DOGEUSDT', 'MATICUSDT', 'DOTUSDT', 'AVAXUSDT', 'LINKUSDT', 'LTCUSDT',
    'ATOMUSDT', 'NEARUSDT', 'ARBUSDT', 'OPUSDT', 'INJUSDT', 'SEIUSDT',
    'TIAUSDT', 'SUIUSDT', 'APTUSDT', 'PEPEUSDT', 'SHIBUSDT', 'TRXUSDT'];
  popular.forEach(s => symbols.add(s));

  const allTrades = [];
  for (const symbol of symbols) {
    try {
      const rawTrades = await getRawSpotTrades(apiKey, apiSecret, symbol, 1000);
      if (rawTrades.length > 0) {
        const calculated = calculatePnLFromTrades(rawTrades, symbol);
        allTrades.push(...calculated);
      }
      await new Promise(r => setTimeout(r, 200));
    } catch (err) {
      const msg = err.response?.data?.msg || '';
      if (!msg.includes('Invalid symbol')) {
        console.warn(`Skipped ${symbol}:`, msg || err.message);
      }
    }
  }

  return allTrades;
}

export async function getFuturesTrades(apiKey, apiSecret) {
  try {
    const url = buildSignedUrl(BINANCE_FUTURES, '/fapi/v1/userTrades', { limit: 500 }, apiSecret);
    const response = await axios.get(url, {
      headers: { 'X-MBX-APIKEY': apiKey },
      timeout: 15000
    });

    return response.data
      .filter(t => parseFloat(t.realizedPnl) !== 0)
      .map(t => ({
        exchange_trade_id: `fut-${t.id}`,
        symbol: t.symbol,
        side: t.side,
        entry_price: parseFloat(t.price),
        exit_price: parseFloat(t.price),
        quantity: parseFloat(t.qty),
        pnl: parseFloat(t.realizedPnl),
        pnl_percent: 0,
        fee: parseFloat(t.commission),
        status: 'closed',
        opened_at: new Date(t.time).toISOString(),
        closed_at: new Date(t.time).toISOString(),
        raw_data: t
      }));
  } catch {
    return [];
  }
}

export async function getFuturesPositions(apiKey, apiSecret) {
  try {
    const url = buildSignedUrl(BINANCE_FUTURES, '/fapi/v2/positionRisk', {}, apiSecret);
    const response = await axios.get(url, {
      headers: { 'X-MBX-APIKEY': apiKey },
      timeout: 10000
    });
    return response.data
      .filter(p => parseFloat(p.positionAmt) !== 0)
      .map(p => ({
        symbol: p.symbol,
        positionAmt: parseFloat(p.positionAmt),
        entryPrice: parseFloat(p.entryPrice),
        markPrice: parseFloat(p.markPrice),
        unrealizedPnl: parseFloat(p.unRealizedProfit),
        leverage: parseInt(p.leverage),
        side: parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT'
      }));
  } catch {
    return [];
  }
}

export async function getCandles(symbol, interval = '15m', limit = 500, startTime = null, endTime = null) {
  const params = { symbol, interval, limit };
  if (startTime) params.startTime = startTime;
  if (endTime) params.endTime = endTime;
  const queryString = Object.entries(params).map(([k, v]) => `${k}=${v}`).join('&');
  const response = await axios.get(`${BINANCE_BASE}/api/v3/klines?${queryString}`, { timeout: 10000 });
  return response.data.map(c => ({
    time: c[0] / 1000,
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
    volume: parseFloat(c[5])
  }));
}

export default { testConnection, getBalance, getAllSpotTrades, getFuturesTrades, getFuturesPositions, getCandles };

import axios from 'axios';
import CryptoJS from 'crypto-js';

const BYBIT_BASE = 'https://api.bybit.com';

function signBybit(timestamp, apiKey, recvWindow, queryString, apiSecret) {
  const payload = timestamp + apiKey + recvWindow + queryString;
  return CryptoJS.HmacSHA256(payload, apiSecret).toString(CryptoJS.enc.Hex);
}

function buildHeaders(apiKey, apiSecret, queryString = '') {
  const timestamp = Date.now().toString();
  const recvWindow = '60000';
  const signature = signBybit(timestamp, apiKey, recvWindow, queryString, apiSecret);
  return {
    'X-BAPI-API-KEY': apiKey,
    'X-BAPI-TIMESTAMP': timestamp,
    'X-BAPI-RECV-WINDOW': recvWindow,
    'X-BAPI-SIGN': signature,
    'Content-Type': 'application/json'
  };
}

export async function testConnection(apiKey, apiSecret) {
  const queryString = 'accountType=UNIFIED';
  const headers = buildHeaders(apiKey, apiSecret, queryString);
  const response = await axios.get(`${BYBIT_BASE}/v5/account/wallet-balance?${queryString}`, { headers, timeout: 10000 });
  if (response.data.retCode !== 0) throw new Error(response.data.retMsg);
  return { success: true };
}

export async function getBalance(apiKey, apiSecret) {
  const queryString = 'accountType=UNIFIED';
  const headers = buildHeaders(apiKey, apiSecret, queryString);
  const response = await axios.get(`${BYBIT_BASE}/v5/account/wallet-balance?${queryString}`, { headers, timeout: 10000 });
  if (response.data.retCode !== 0) throw new Error(response.data.retMsg);

  const account = response.data.result.list[0];
  const balances = (account?.coin || [])
    .filter(c => parseFloat(c.walletBalance) > 0)
    .map(c => ({
      asset: c.coin,
      free: parseFloat(c.availableToWithdraw || 0),
      locked: parseFloat(c.locked || 0),
      total: parseFloat(c.walletBalance),
      usdValue: parseFloat(c.usdValue || 0)
    }))
    .sort((a, b) => b.usdValue - a.usdValue);

  return {
    exchange: 'bybit',
    accountType: 'UNIFIED',
    balances,
    totalBalanceUsdt: parseFloat(account?.totalEquity || 0)
  };
}

export async function getClosedPnl(apiKey, apiSecret, category = 'linear', limit = 200) {
  const queryString = `category=${category}&limit=${limit}`;
  const headers = buildHeaders(apiKey, apiSecret, queryString);
  const response = await axios.get(`${BYBIT_BASE}/v5/position/closed-pnl?${queryString}`, { headers, timeout: 15000 });
  if (response.data.retCode !== 0) throw new Error(response.data.retMsg);

  return (response.data.result?.list || []).map(t => {
    const entry = parseFloat(t.avgEntryPrice);
    const exit = parseFloat(t.avgExitPrice);
    const qty = parseFloat(t.qty);
    const pnl = parseFloat(t.closedPnl);
    return {
      exchange_trade_id: `bybit-${t.orderId}`,
      symbol: t.symbol,
      side: t.side.toUpperCase() === 'BUY' ? 'LONG' : 'SHORT',
      entry_price: entry,
      exit_price: exit,
      quantity: qty,
      pnl,
      pnl_percent: entry > 0 ? (pnl / (entry * qty)) * 100 : 0,
      fee: 0,
      status: 'closed',
      opened_at: new Date(parseInt(t.createdTime)).toISOString(),
      closed_at: new Date(parseInt(t.updatedTime)).toISOString(),
      raw_data: t
    };
  });
}

export async function getPositions(apiKey, apiSecret, category = 'linear') {
  const queryString = `category=${category}&settleCoin=USDT`;
  const headers = buildHeaders(apiKey, apiSecret, queryString);
  const response = await axios.get(`${BYBIT_BASE}/v5/position/list?${queryString}`, { headers, timeout: 10000 });
  if (response.data.retCode !== 0) throw new Error(response.data.retMsg);

  return (response.data.result?.list || [])
    .filter(p => parseFloat(p.size) > 0)
    .map(p => ({
      symbol: p.symbol,
      positionAmt: parseFloat(p.size),
      entryPrice: parseFloat(p.avgPrice),
      markPrice: parseFloat(p.markPrice),
      unrealizedPnl: parseFloat(p.unrealisedPnl),
      leverage: parseInt(p.leverage),
      side: p.side.toUpperCase()
    }));
}

export async function getCandles(symbol, interval = '15', limit = 500, category = 'linear') {
  const intervalMap = { '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240', '1d': 'D' };
  const bybitInterval = intervalMap[interval] || interval;
  const response = await axios.get(`${BYBIT_BASE}/v5/market/kline`, {
    params: { category, symbol, interval: bybitInterval, limit },
    timeout: 10000
  });
  if (response.data.retCode !== 0) throw new Error(response.data.retMsg);
  return (response.data.result?.list || []).reverse().map(c => ({
    time: parseInt(c[0]) / 1000,
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
    volume: parseFloat(c[5])
  }));
}

export default { testConnection, getBalance, getClosedPnl, getPositions, getCandles };

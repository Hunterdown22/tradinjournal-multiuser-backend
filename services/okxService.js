import axios from 'axios';
import CryptoJS from 'crypto-js';

const OKX_BASE = 'https://www.okx.com';

function signOkx(timestamp, method, requestPath, body, apiSecret) {
  const message = timestamp + method + requestPath + (body || '');
  return CryptoJS.HmacSHA256(message, apiSecret).toString(CryptoJS.enc.Base64);
}

function buildHeaders(apiKey, apiSecret, passphrase, method, path, body = '') {
  const timestamp = new Date().toISOString();
  const signature = signOkx(timestamp, method, path, body, apiSecret);
  return {
    'OK-ACCESS-KEY': apiKey,
    'OK-ACCESS-SIGN': signature,
    'OK-ACCESS-TIMESTAMP': timestamp,
    'OK-ACCESS-PASSPHRASE': passphrase,
    'Content-Type': 'application/json'
  };
}

export async function testConnection(apiKey, apiSecret, passphrase) {
  const path = '/api/v5/account/balance';
  const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
  const response = await axios.get(`${OKX_BASE}${path}`, { headers, timeout: 10000 });
  if (response.data.code !== '0') throw new Error(response.data.msg);
  return { success: true };
}

export async function getBalance(apiKey, apiSecret, passphrase) {
  const path = '/api/v5/account/balance';
  const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
  const response = await axios.get(`${OKX_BASE}${path}`, { headers, timeout: 10000 });
  if (response.data.code !== '0') throw new Error(response.data.msg);

  const account = response.data.data[0];
  const balances = (account?.details || [])
    .filter(d => parseFloat(d.eq) > 0)
    .map(d => ({
      asset: d.ccy,
      free: parseFloat(d.availBal || 0),
      locked: parseFloat(d.frozenBal || 0),
      total: parseFloat(d.eq),
      usdValue: parseFloat(d.eqUsd || 0)
    }));

  return {
    exchange: 'okx',
    accountType: 'UNIFIED',
    balances,
    totalBalanceUsdt: parseFloat(account?.totalEq || 0)
  };
}

export async function getTrades(apiKey, apiSecret, passphrase, instType = 'SPOT', limit = 100) {
  const path = `/api/v5/trade/fills-history?instType=${instType}&limit=${limit}`;
  const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
  const response = await axios.get(`${OKX_BASE}${path}`, { headers, timeout: 15000 });
  if (response.data.code !== '0') throw new Error(response.data.msg);

  return (response.data.data || []).map(t => {
    const qty = parseFloat(t.fillSz || t.sz || 0);
    const price = parseFloat(t.fillPx || t.px || 0);
    const fee = parseFloat(t.fee || 0);
    const pnl = parseFloat(t.fillPnl || t.pnl || 0);
    return {
      exchange_trade_id: `okx-${t.tradeId || t.billId}`,
      symbol: t.instId,
      side: (t.side || '').toUpperCase(),
      entry_price: price,
      exit_price: price,
      quantity: qty,
      pnl,
      pnl_percent: price > 0 && qty > 0 ? (pnl / (price * qty)) * 100 : 0,
      fee,
      status: 'closed',
      opened_at: new Date(parseInt(t.fillTime || t.ts || Date.now())).toISOString(),
      closed_at: new Date(parseInt(t.fillTime || t.ts || Date.now())).toISOString(),
      raw_data: t
    };
  });
}

export async function getPositions(apiKey, apiSecret, passphrase) {
  try {
    const path = '/api/v5/account/positions';
    const headers = buildHeaders(apiKey, apiSecret, passphrase, 'GET', path);
    const response = await axios.get(`${OKX_BASE}${path}`, { headers, timeout: 10000 });
    if (response.data.code !== '0') return [];
    return (response.data.data || [])
      .filter(p => parseFloat(p.pos) !== 0)
      .map(p => ({
        symbol: p.instId,
        positionAmt: parseFloat(p.pos),
        entryPrice: parseFloat(p.avgPx),
        markPrice: parseFloat(p.markPx),
        unrealizedPnl: parseFloat(p.upl),
        leverage: parseInt(p.lever),
        side: p.posSide?.toUpperCase() || 'LONG'
      }));
  } catch { return []; }
}

export async function getCandles(symbol, interval = '15m', limit = 300) {
  const response = await axios.get(`${OKX_BASE}/api/v5/market/candles`, {
    params: { instId: symbol, bar: interval, limit },
    timeout: 10000
  });
  if (response.data.code !== '0') throw new Error(response.data.msg);
  return (response.data.data || []).reverse().map(c => ({
    time: parseInt(c[0]) / 1000,
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
    volume: parseFloat(c[5])
  }));
}

export default { testConnection, getBalance, getTrades, getPositions, getCandles };

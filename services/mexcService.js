import axios from 'axios';
import CryptoJS from 'crypto-js';

const MEXC_BASE = 'https://api.mexc.com';

function sign(qs, apiSecret) {
  return CryptoJS.HmacSHA256(qs, apiSecret).toString(CryptoJS.enc.Hex);
}

function buildSignedUrl(endpoint, params, apiSecret) {
  const timestamp = Date.now();
  const queryParams = { ...params, timestamp, recvWindow: 60000 };
  const queryString = Object.entries(queryParams).map(([k, v]) => `${k}=${v}`).join('&');
  const signature = sign(queryString, apiSecret);
  return `${MEXC_BASE}${endpoint}?${queryString}&signature=${signature}`;
}

export async function testConnection(apiKey, apiSecret) {
  const url = buildSignedUrl('/api/v3/account', {}, apiSecret);
  const response = await axios.get(url, { headers: { 'X-MEXC-APIKEY': apiKey }, timeout: 10000 });
  return { success: true };
}

export async function getBalance(apiKey, apiSecret) {
  const url = buildSignedUrl('/api/v3/account', {}, apiSecret);
  const response = await axios.get(url, { headers: { 'X-MEXC-APIKEY': apiKey }, timeout: 10000 });

  let prices = {};
  try {
    const pr = await axios.get(`${MEXC_BASE}/api/v3/ticker/price`, { timeout: 8000 });
    prices = pr.data.reduce((a, p) => { a[p.symbol] = parseFloat(p.price); return a; }, {});
  } catch {}

  let totalUsdt = 0;
  const balances = (response.data.balances || [])
    .filter(b => parseFloat(b.free) > 0 || parseFloat(b.locked) > 0)
    .map(b => {
      const total = parseFloat(b.free) + parseFloat(b.locked);
      let usdValue = 0;
      if (['USDT', 'USDC'].includes(b.asset)) usdValue = total;
      else if (prices[`${b.asset}USDT`]) usdValue = total * prices[`${b.asset}USDT`];
      totalUsdt += usdValue;
      return { asset: b.asset, free: parseFloat(b.free), locked: parseFloat(b.locked), total, usdValue };
    })
    .sort((a, b) => b.usdValue - a.usdValue);

  return { exchange: 'mexc', accountType: 'SPOT', balances, totalBalanceUsdt: totalUsdt };
}

async function getRawTrades(apiKey, apiSecret, symbol, limit = 1000) {
  const url = buildSignedUrl('/api/v3/myTrades', { symbol, limit }, apiSecret);
  const response = await axios.get(url, { headers: { 'X-MEXC-APIKEY': apiKey }, timeout: 15000 });
  return response.data || [];
}

function calculatePnL(rawTrades, symbol) {
  const sorted = [...rawTrades].sort((a, b) => a.time - b.time);
  const buys = [];
  const closed = [];

  for (const t of sorted) {
    const qty = parseFloat(t.qty || t.quantity);
    const price = parseFloat(t.price);
    const fee = parseFloat(t.commission || t.fee || 0);
    const time = t.time;
    const isBuy = t.isBuyer || t.side === 'BUY';

    if (isBuy) {
      buys.push({ price, qty, fee, time, id: t.id });
    } else {
      let rem = qty;
      let cost = 0;
      let buyFee = 0;
      let earliest = time;

      while (rem > 0 && buys.length > 0) {
        const b = buys[0];
        const m = Math.min(rem, b.qty);
        cost += m * b.price;
        buyFee += b.fee * (m / b.qty);
        if (b.time < earliest) earliest = b.time;
        b.qty -= m;
        rem -= m;
        if (b.qty <= 0.00000001) buys.shift();
      }

      const matched = qty - rem;
      if (matched > 0) {
        const avgEntry = cost / matched;
        const pnl = (matched * price) - cost - fee - buyFee;
        closed.push({
          exchange_trade_id: `${symbol}-${t.id}`,
          symbol,
          side: 'SELL',
          entry_price: avgEntry,
          exit_price: price,
          quantity: matched,
          pnl,
          pnl_percent: cost > 0 ? (pnl / cost) * 100 : 0,
          fee: fee + buyFee,
          status: 'closed',
          opened_at: new Date(earliest).toISOString(),
          closed_at: new Date(time).toISOString(),
          raw_data: t
        });
      }
    }
  }

  for (const b of buys) {
    if (b.qty > 0.00000001) {
      closed.push({
        exchange_trade_id: `${symbol}-open-${b.id}`,
        symbol,
        side: 'BUY',
        entry_price: b.price,
        exit_price: null,
        quantity: b.qty,
        pnl: 0,
        pnl_percent: 0,
        fee: b.fee,
        status: 'open',
        opened_at: new Date(b.time).toISOString(),
        closed_at: new Date(b.time).toISOString(),
        raw_data: { id: b.id, type: 'open' }
      });
    }
  }
  return closed;
}

export async function getAllSpotTrades(apiKey, apiSecret) {
  const account = await getBalance(apiKey, apiSecret);
  const symbols = new Set();
  for (const b of account.balances) {
    if (!['USDT', 'USDC'].includes(b.asset)) symbols.add(`${b.asset}USDT`);
  }
  ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT'].forEach(s => symbols.add(s));

  const all = [];
  for (const s of symbols) {
    try {
      const raw = await getRawTrades(apiKey, apiSecret, s);
      if (raw.length) all.push(...calculatePnL(raw, s));
      await new Promise(r => setTimeout(r, 300));
    } catch (err) {
      const msg = err.response?.data?.msg || '';
      if (!msg.includes('Invalid symbol')) console.warn(`MEXC ${s}:`, msg);
    }
  }
  return all;
}

export async function getCandles(symbol, interval = '15m', limit = 500) {
  const response = await axios.get(`${MEXC_BASE}/api/v3/klines`, {
    params: { symbol, interval, limit },
    timeout: 10000
  });
  return response.data.map(c => ({
    time: c[0] / 1000,
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
    volume: parseFloat(c[5])
  }));
}

export default { testConnection, getBalance, getAllSpotTrades, getCandles };

import binanceService from './binanceService.js';
import bybitService from './bybitService.js';
import mexcService from './mexcService.js';
import blofinService from './blofinService.js';
import okxService from './okxService.js';

const services = {
  binance: binanceService,
  bybit: bybitService,
  mexc: mexcService,
  blofin: blofinService,
  okx: okxService
};

export const SUPPORTED_EXCHANGES = ['binance', 'bybit', 'mexc', 'blofin', 'okx'];
export const EXCHANGES_NEEDING_PASSPHRASE = ['blofin', 'okx'];

export function getService(exchange) {
  const service = services[exchange?.toLowerCase()];
  if (!service) throw new Error(`Unsupported exchange: ${exchange}`);
  return service;
}

export async function testConnection(exchange, apiKey, apiSecret, passphrase = null) {
  const service = getService(exchange);
  if (EXCHANGES_NEEDING_PASSPHRASE.includes(exchange.toLowerCase())) {
    if (!passphrase) throw new Error(`${exchange} requires passphrase`);
    return service.testConnection(apiKey, apiSecret, passphrase);
  }
  return service.testConnection(apiKey, apiSecret);
}

export async function getBalance(exchange, apiKey, apiSecret, passphrase = null) {
  const service = getService(exchange);
  if (EXCHANGES_NEEDING_PASSPHRASE.includes(exchange.toLowerCase())) {
    return service.getBalance(apiKey, apiSecret, passphrase);
  }
  return service.getBalance(apiKey, apiSecret);
}

export async function getTrades(exchange, apiKey, apiSecret, passphrase = null) {
  const service = getService(exchange);
  const ex = exchange.toLowerCase();

  if (ex === 'binance') {
    const spot = await service.getAllSpotTrades(apiKey, apiSecret).catch((e) => {
      console.error('Binance spot error:', e.message);
      return [];
    });
    const futures = await service.getFuturesTrades(apiKey, apiSecret).catch(() => []);
    return [...spot, ...futures];
  }
  if (ex === 'bybit') {
    return service.getClosedPnl(apiKey, apiSecret).catch(() => []);
  }
  if (ex === 'mexc') {
    return service.getAllSpotTrades(apiKey, apiSecret);
  }
  if (ex === 'blofin') {
    return service.getTrades(apiKey, apiSecret, passphrase);
  }
  if (ex === 'okx') {
    return service.getTrades(apiKey, apiSecret, passphrase);
  }
  return [];
}

export async function getPositions(exchange, apiKey, apiSecret, passphrase = null) {
  const service = getService(exchange);
  const ex = exchange.toLowerCase();

  if (ex === 'binance') return service.getFuturesPositions(apiKey, apiSecret).catch(() => []);
  if (ex === 'bybit') return service.getPositions(apiKey, apiSecret).catch(() => []);
  if (ex === 'blofin' || ex === 'okx') return service.getPositions(apiKey, apiSecret, passphrase).catch(() => []);
  return [];
}

export async function getCandles(exchange, symbol, interval, limit, startTime, endTime) {
  const service = getService(exchange);
  return service.getCandles(symbol, interval, limit, startTime, endTime);
}

export default { SUPPORTED_EXCHANGES, EXCHANGES_NEEDING_PASSPHRASE, getService, testConnection, getBalance, getTrades, getPositions, getCandles };

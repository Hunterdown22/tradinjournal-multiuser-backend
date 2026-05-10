import express from 'express';
import { getCandles } from '../services/exchangeManager.js';

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const { exchange = 'binance', symbol, interval = '15m', limit = 500 } = req.query;
    if (!symbol) return res.status(400).json({ error: 'MISSING_SYMBOL' });
    const candles = await getCandles(exchange, symbol.toUpperCase(), interval, parseInt(limit));
    res.json({ exchange, symbol: symbol.toUpperCase(), interval, candles });
  } catch (err) { next(err); }
});

export default router;

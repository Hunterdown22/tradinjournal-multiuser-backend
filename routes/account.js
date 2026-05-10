import express from 'express';
import { getBalance, getPositions } from '../services/exchangeManager.js';
import { getCredentials, getAllCredentials } from './connect.js';

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const { exchange } = req.query;
    if (!exchange) return res.status(400).json({ error: 'MISSING_EXCHANGE' });
    const creds = await getCredentials(req.userId, exchange);
    const balance = await getBalance(exchange, creds.apiKey, creds.apiSecret, creds.passphrase);
    res.json({ ...balance, connection_id: creds.id });
  } catch (err) { next(err); }
});

router.get('/all', async (req, res, next) => {
  try {
    const credentials = await getAllCredentials(req.userId);
    const results = [];
    let totalBalance = 0;

    for (const cred of credentials) {
      try {
        const balance = await getBalance(cred.exchange, cred.apiKey, cred.apiSecret, cred.passphrase);
        results.push({ ...balance, connection_id: cred.id, label: cred.label });
        totalBalance += balance.totalBalanceUsdt || 0;
      } catch (err) {
        console.error(`Balance error for ${cred.exchange}:`, err.message);
        results.push({
          exchange: cred.exchange,
          connection_id: cred.id,
          label: cred.label,
          error: err.message,
          balances: [],
          totalBalanceUsdt: 0
        });
      }
    }

    res.json({ accounts: results, totalBalanceUsdt: totalBalance });
  } catch (err) { next(err); }
});

router.get('/positions', async (req, res, next) => {
  try {
    const { exchange } = req.query;
    if (!exchange) return res.status(400).json({ error: 'MISSING_EXCHANGE' });
    const creds = await getCredentials(req.userId, exchange);
    const positions = await getPositions(exchange, creds.apiKey, creds.apiSecret, creds.passphrase);
    res.json({ exchange, positions });
  } catch (err) { next(err); }
});

router.get('/positions/all', async (req, res, next) => {
  try {
    const credentials = await getAllCredentials(req.userId);
    const all = [];
    for (const cred of credentials) {
      try {
        const pos = await getPositions(cred.exchange, cred.apiKey, cred.apiSecret, cred.passphrase);
        pos.forEach(p => all.push({ ...p, exchange: cred.exchange }));
      } catch {}
    }
    res.json({ positions: all });
  } catch (err) { next(err); }
});

export default router;

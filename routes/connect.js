import express from 'express';
import { supabase } from '../config/supabase.js';
import { encrypt, decrypt } from '../utils/encryption.js';
import { testConnection, SUPPORTED_EXCHANGES, EXCHANGES_NEEDING_PASSPHRASE } from '../services/exchangeManager.js';

const router = express.Router();

router.post('/', async (req, res, next) => {
  try {
    const { exchange, apiKey, apiSecret, passphrase, label } = req.body;
    if (!exchange || !apiKey || !apiSecret) {
      return res.status(400).json({ error: 'MISSING_FIELDS', message: 'exchange, apiKey, apiSecret required' });
    }
    const ex = exchange.toLowerCase();
    if (!SUPPORTED_EXCHANGES.includes(ex)) {
      return res.status(400).json({ error: 'UNSUPPORTED', message: `Use: ${SUPPORTED_EXCHANGES.join(', ')}` });
    }
    if (EXCHANGES_NEEDING_PASSPHRASE.includes(ex) && !passphrase) {
      return res.status(400).json({ error: 'MISSING_PASSPHRASE', message: `${exchange} requires passphrase` });
    }

    await testConnection(ex, apiKey, apiSecret, passphrase);

    const { data, error } = await supabase
      .from('exchange_connections')
      .insert({
        user_id: req.userId,
        exchange: ex,
        api_key_encrypted: encrypt(apiKey),
        api_secret_encrypted: encrypt(apiSecret),
        passphrase_encrypted: passphrase ? encrypt(passphrase) : null,
        label: label || `${exchange} Account`,
        is_active: true
      })
      .select()
      .single();

    if (error) throw error;

    res.json({
      success: true,
      message: `${exchange} connected successfully`,
      connection: { id: data.id, exchange: data.exchange, label: data.label, created_at: data.created_at }
    });
  } catch (err) { next(err); }
});

router.get('/', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('exchange_connections')
      .select('id, exchange, label, is_active, last_synced_at, created_at')
      .eq('user_id', req.userId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ connections: data || [] });
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase
      .from('exchange_connections')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.userId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) { next(err); }
});

// Helper functions accept userId as parameter (no req access in services)
export async function getCredentials(userId, exchange) {
  const { data, error } = await supabase
    .from('exchange_connections')
    .select('*')
    .eq('user_id', userId)
    .eq('exchange', exchange.toLowerCase())
    .eq('is_active', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .single();
  if (error || !data) throw new Error(`No active ${exchange} connection`);
  return {
    id: data.id,
    apiKey: decrypt(data.api_key_encrypted),
    apiSecret: decrypt(data.api_secret_encrypted),
    passphrase: data.passphrase_encrypted ? decrypt(data.passphrase_encrypted) : null
  };
}

export async function getAllCredentials(userId) {
  const { data } = await supabase
    .from('exchange_connections')
    .select('*')
    .eq('user_id', userId)
    .eq('is_active', true);
  return (data || []).map(c => ({
    id: c.id,
    exchange: c.exchange,
    label: c.label,
    apiKey: decrypt(c.api_key_encrypted),
    apiSecret: decrypt(c.api_secret_encrypted),
    passphrase: c.passphrase_encrypted ? decrypt(c.passphrase_encrypted) : null
  }));
}

export default router;

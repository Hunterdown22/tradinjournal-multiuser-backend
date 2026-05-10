import express from 'express';
import multer from 'multer';
import { supabase } from '../config/supabase.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only images allowed'));
  }
});

router.get('/', async (req, res, next) => {
  try {
    const { trade_id, limit = 50, offset = 0 } = req.query;
    let query = supabase
      .from('journal')
      .select('*, trades(symbol, side, pnl, exchange, closed_at)', { count: 'exact' })
      .eq('user_id', req.userId)
      .order('created_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);
    if (trade_id) query = query.eq('trade_id', trade_id);
    const { data, error, count } = await query;
    if (error) throw error;
    res.json({ entries: data || [], total: count });
  } catch (err) { next(err); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('journal')
      .select('*, trades(*)')
      .eq('id', req.params.id)
      .eq('user_id', req.userId)
      .single();
    if (error) throw error;
    res.json(data);
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const body = req.body;
    let existing = null;
    if (body.trade_id) {
      const { data } = await supabase
        .from('journal')
        .select('id')
        .eq('trade_id', body.trade_id)
        .eq('user_id', req.userId)
        .maybeSingle();
      existing = data;
    }

    const payload = {
      user_id: req.userId,
      trade_id: body.trade_id || null,
      pre_trade_thought: body.pre_trade_thought || null,
      during_trade_thought: body.during_trade_thought || null,
      post_trade_thought: body.post_trade_thought || null,
      emotion: body.emotion || null,
      mistake: body.mistake || null,
      confidence: body.confidence ? parseInt(body.confidence) : null,
      notes: body.notes || null,
      image_url: body.image_url || null,
      chart_link: body.chart_link || null,
      tags: body.tags || [],
      updated_at: new Date().toISOString()
    };

    let result;
    if (existing) {
      const { data, error } = await supabase
        .from('journal').update(payload).eq('id', existing.id).eq('user_id', req.userId).select().single();
      if (error) throw error;
      result = data;
    } else {
      const { data, error } = await supabase
        .from('journal').insert(payload).select().single();
      if (error) throw error;
      result = data;
    }
    res.json({ success: true, entry: result });
  } catch (err) { next(err); }
});

router.put('/:id', async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('journal')
      .update({ ...req.body, updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', req.userId)
      .select()
      .single();
    if (error) throw error;
    res.json({ success: true, entry: data });
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { error } = await supabase
      .from('journal')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.userId);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) { next(err); }
});

router.post('/upload', upload.single('image'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'NO_FILE' });
    const ext = req.file.originalname.split('.').pop() || 'png';
    const filename = `${req.userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { error } = await supabase.storage
      .from('chart-images')
      .upload(filename, req.file.buffer, {
        contentType: req.file.mimetype,
        cacheControl: '3600',
        upsert: false
      });
    if (error) throw error;
    const { data: urlData } = supabase.storage.from('chart-images').getPublicUrl(filename);
    res.json({ success: true, url: urlData.publicUrl, path: filename });
  } catch (err) { next(err); }
});

export default router;

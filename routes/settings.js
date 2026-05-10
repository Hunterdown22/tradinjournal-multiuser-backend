import express from 'express';
import { supabase } from '../config/supabase.js';

const router = express.Router();

const DEFAULT_PRESETS = {
  strategies: ['Breakout', 'Reversal', 'Trend Following', 'Scalping', 'Swing', 'News', 'FOMO', 'Setup A+'],
  emotions: ['Calm', 'Confident', 'Anxious', 'Greedy', 'Fearful', 'FOMO', 'Revenge', 'Patient'],
  mistakes: ['None', 'Early entry', 'Late entry', 'Early exit', 'Late exit', 'No stop loss', 'Position too big', 'Revenge trade', 'FOMO entry', 'Ignored plan'],
  goals: { daily: '', weekly: '', monthly: '', winRate: '' }
};

// Get all settings (presets + goals)
router.get('/', async (req, res, next) => {
  try {
    const { data: user } = await supabase
      .from('users').select('settings').eq('id', req.userId).maybeSingle();
    const stored = user?.settings || {};
    res.json({
      strategies: stored.strategies || DEFAULT_PRESETS.strategies,
      emotions: stored.emotions || DEFAULT_PRESETS.emotions,
      mistakes: stored.mistakes || DEFAULT_PRESETS.mistakes,
      goals: stored.goals || DEFAULT_PRESETS.goals
    });
  } catch (err) {
    // Fallback if 'settings' column doesn't exist
    res.json(DEFAULT_PRESETS);
  }
});

// Update settings (merge with existing)
router.put('/', async (req, res, next) => {
  try {
    const updates = req.body || {};
    const { data: user } = await supabase
      .from('users').select('settings').eq('id', req.userId).maybeSingle();
    const current = user?.settings || {};
    const merged = { ...current, ...updates };

    const { error } = await supabase
      .from('users').update({ settings: merged }).eq('id', req.userId);

    if (error) {
      console.error('Settings save error (settings column may not exist):', error.message);
      // Return what would have been saved — frontend can fall back to localStorage
      return res.json({ success: false, fallback: true, settings: merged, message: 'DB column missing, use localStorage' });
    }
    res.json({ success: true, settings: merged });
  } catch (err) { next(err); }
});

export default router;

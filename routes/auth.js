import express from 'express';
import bcrypt from 'bcryptjs';
import { supabase } from '../config/supabase.js';
import { generateToken, requireAuth } from '../middleware/auth.js';

const router = express.Router();

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'MISSING_FIELDS', message: 'Username and password required' });
    }

    const cleanUsername = username.trim().toLowerCase();
    const { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('username', cleanUsername)
      .maybeSingle();

    if (error) {
      console.error('Login DB error:', error);
      return res.status(500).json({ error: 'DB_ERROR', message: 'Database error' });
    }
    if (!user) {
      return res.status(401).json({ error: 'INVALID_CREDS', message: 'Invalid username or password' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'INVALID_CREDS', message: 'Invalid username or password' });
    }

    // Update last_login_at
    await supabase
      .from('users')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', user.id);

    const token = generateToken(user);
    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        display_name: user.display_name,
        must_change_password: user.must_change_password,
        is_admin: user.is_admin
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// POST /api/auth/change-password
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword, newUsername } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'MISSING_FIELDS', message: 'Current and new password required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'WEAK_PASSWORD', message: 'New password must be at least 6 characters' });
    }

    // Verify current password
    const { data: user } = await supabase
      .from('users')
      .select('*')
      .eq('id', req.userId)
      .single();

    const valid = await bcrypt.compare(currentPassword, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'WRONG_PASSWORD', message: 'Current password is incorrect' });
    }

    // Optional username change
    let newUsernameClean;
    if (newUsername && newUsername.trim()) {
      newUsernameClean = newUsername.trim().toLowerCase();
      // Validate username format
      if (!/^[a-z0-9_]{3,20}$/.test(newUsernameClean)) {
        return res.status(400).json({
          error: 'INVALID_USERNAME',
          message: 'Username must be 3-20 chars, letters/numbers/underscore only'
        });
      }
      // Check uniqueness (excluding self)
      const { data: existing } = await supabase
        .from('users')
        .select('id')
        .eq('username', newUsernameClean)
        .neq('id', req.userId)
        .maybeSingle();
      if (existing) {
        return res.status(409).json({ error: 'USERNAME_TAKEN', message: 'Username is already taken' });
      }
    }

    // Hash new password
    const newHash = await bcrypt.hash(newPassword, 10);

    const updates = {
      password_hash: newHash,
      must_change_password: false
    };
    if (newUsernameClean) updates.username = newUsernameClean;

    const { data: updated, error: updateErr } = await supabase
      .from('users')
      .update(updates)
      .eq('id', req.userId)
      .select()
      .single();

    if (updateErr) {
      return res.status(500).json({ error: 'UPDATE_FAILED', message: updateErr.message });
    }

    // Generate new token (in case username changed)
    const token = generateToken(updated);

    res.json({
      success: true,
      token,
      user: {
        id: updated.id,
        username: updated.username,
        display_name: updated.display_name,
        must_change_password: false,
        is_admin: updated.is_admin
      }
    });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// POST /api/auth/update-display-name
router.post('/update-display-name', requireAuth, async (req, res) => {
  try {
    const { displayName } = req.body;
    if (!displayName || displayName.trim().length < 1) {
      return res.status(400).json({ error: 'INVALID_NAME', message: 'Display name required' });
    }
    const { data, error } = await supabase
      .from('users')
      .update({ display_name: displayName.trim().slice(0, 50) })
      .eq('id', req.userId)
      .select()
      .single();
    if (error) throw error;
    res.json({ success: true, user: data });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

export default router;

import jwt from 'jsonwebtoken';
import { supabase } from '../config/supabase.js';

const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_ME_IN_ENV_8a7s9d8a7s9d8a7';

export function generateToken(user) {
  return jwt.sign(
    {
      uid: user.id,
      username: user.username,
      isAdmin: user.is_admin || false
    },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

export function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return null;
  }
}

// Middleware: requires valid token, sets req.userId
export async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'NO_TOKEN', message: 'Authentication required' });
    }
    const token = authHeader.slice(7);
    const decoded = verifyToken(token);
    if (!decoded) {
      return res.status(401).json({ error: 'INVALID_TOKEN', message: 'Invalid or expired token' });
    }
    // Fetch fresh user data (in case must_change_password was just updated)
    const { data: user, error } = await supabase
      .from('users')
      .select('id, username, display_name, must_change_password, is_admin, ai_enabled')
      .eq('id', decoded.uid)
      .single();
    if (error || !user) {
      return res.status(401).json({ error: 'USER_NOT_FOUND', message: 'User no longer exists' });
    }
    req.userId = user.id;
    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({ error: 'AUTH_ERROR', message: err.message });
  }
}

// Middleware: requires user to NOT be in must_change_password state
export function requirePasswordChanged(req, res, next) {
  if (req.user?.must_change_password) {
    return res.status(403).json({
      error: 'MUST_CHANGE_PASSWORD',
      message: 'You must change your password before accessing the app'
    });
  }
  next();
}

// Middleware: admin only
export function requireAdmin(req, res, next) {
  if (!req.user?.is_admin) {
    return res.status(403).json({ error: 'ADMIN_ONLY', message: 'Admin access required' });
  }
  next();
}

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requireAuth, requirePasswordChanged } from './middleware/auth.js';

import authRoutes from './routes/auth.js';
import connectRoutes from './routes/connect.js';
import accountRoutes from './routes/account.js';
import tradesRoutes from './routes/trades.js';
import journalRoutes from './routes/journal.js';
import candlesRoutes from './routes/candles.js';
import aiRoutes from './routes/ai.js';
import diagnosticRoutes from './routes/diagnostic.js';
import settingsRoutes from './routes/settings.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));

const allowedOrigins = [
  process.env.FRONTEND_URL,
  'http://localhost:5173',
  'http://localhost:3000'
].filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    if (origin.endsWith('.vercel.app')) return callback(null, true);
    callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false
});
app.use('/api/', limiter);

app.get('/', (req, res) => {
  res.json({
    name: 'Trading Journal API (Multi-User)',
    status: 'running',
    version: '5.0.0',
    timestamp: new Date().toISOString()
  });
});

app.get('/keepalive', (req, res) => {
  res.json({ alive: true, ts: Date.now() });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', uptime: process.uptime() });
});

// Public auth routes (login)
app.use('/api/auth', authRoutes);

// All API routes below require auth
app.use('/api/connect', requireAuth, requirePasswordChanged, connectRoutes);
app.use('/api/account', requireAuth, requirePasswordChanged, accountRoutes);
app.use('/api/trades', requireAuth, requirePasswordChanged, tradesRoutes);
app.use('/api/journal', requireAuth, requirePasswordChanged, journalRoutes);
app.use('/api/candles', requireAuth, requirePasswordChanged, candlesRoutes);
app.use('/api/ai', requireAuth, requirePasswordChanged, aiRoutes);
app.use('/api/diagnostic', requireAuth, requirePasswordChanged, diagnosticRoutes);
app.use('/api/settings', requireAuth, requirePasswordChanged, settingsRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

app.listen(PORT, () => {
  console.log(`🚀 Trading Journal Backend v5.0 (Multi-User) running on port ${PORT}`);
});

export default app;

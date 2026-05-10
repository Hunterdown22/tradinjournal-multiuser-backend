# Trading Journal Backend v3

AI-powered multi-exchange trading journal backend. Node.js + Express + Supabase + Gemini AI.

## What's New in v3

- ✅ Manual trade entry (POST/PUT/DELETE /api/trades)
- ✅ Calendar analytics (`/api/trades/stats/calendar`)
- ✅ Monthly P&L breakdown (`/api/trades/stats/monthly`)
- ✅ Day-of-week analysis (`/api/trades/stats/day-of-week`)
- ✅ Hour-of-day analysis (`/api/trades/stats/hourly`)
- ✅ Personal leaderboard (`/api/trades/stats/leaderboard?type=best|worst`)
- ✅ By-symbol breakdown (`/api/trades/stats/by-symbol`)
- ✅ Equity curve data (`/api/trades/stats/equity-curve`)
- ✅ Avg trade duration in stats
- ✅ Best day / Worst day
- ✅ Auto-PnL calc on manual entry

## Setup

```bash
npm install
cp .env.example .env  # edit values
npm start
```

## Environment Variables

```
SUPABASE_URL=https://xxx.supabase.co
SUPABASE_SERVICE_KEY=eyJ...
DEFAULT_USER_ID=2429062a-2c80-45eb-8fa0-4ccf545640d8
GEMINI_API_KEY=your_gemini_key
ENCRYPTION_SECRET=64_char_hex
FRONTEND_URL=https://your-frontend.vercel.app
PORT=3000
```

## Endpoints

- `GET /` health check
- `GET/POST/PUT/DELETE /api/trades` CRUD
- `POST /api/trades/sync` sync from exchanges
- `GET /api/trades/stats/*` analytics
- `GET/POST/PUT/DELETE /api/journal` journal entries
- `POST /api/ai/chat` AI chat with Gemini
- `POST /api/ai/analyze` AI trade analysis
- `GET /api/account/all` all balances
- `GET /api/account/positions/all` open positions
- `GET /api/connect` exchange connections
- `GET /api/candles` historical candles

## Deployment

Render free tier ready. Push to GitHub → connect Render → set env vars.

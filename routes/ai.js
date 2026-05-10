import express from 'express';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { supabase } from '../config/supabase.js';

const router = express.Router();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Models in priority order (May 2026)
// CRITICAL: Singapore region (Render server) BLOCKS 2.5 models on free tier.
// Only 2.0-flash works without region restriction. Confirmed via raw error logs.
// 2.5 models kept as fallback in case region rules change.
const SMART_MODELS = [
  'gemini-2.0-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-flash-latest'
];
const FAST_MODELS = [
  'gemini-2.0-flash',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-flash-latest'
];

const generationConfig = {
  temperature: 0.7,
  topP: 0.95,
  topK: 40,
  maxOutputTokens: 8192  // Increased for detailed god-tier responses
};

// Disable overly strict safety filters (trading discussions can mention "loss", "kill", etc)
const safetySettings = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
];

async function callGemini(prompt, useSmartModel = false) {
  let lastError;
  const errors = [];
  const candidates = useSmartModel ? SMART_MODELS : FAST_MODELS;
  let dailyQuota = false;
  let rateLimited = false;
  let promptTooLarge = false;
  let locationBlocked = false;
  let invalidKey = false;

  for (const modelName of candidates) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig,
        safetySettings
      });
      const result = await model.generateContent(prompt);
      const text = result.response.text();
      // Empty response → safety filter blocked or other issue → try next model
      if (!text || text.trim().length < 5) {
        console.warn(`⚠️ ${modelName}: empty response (likely safety filter), trying next`);
        errors.push({ model: modelName, error: 'Empty response (safety filter or content issue)' });
        continue;
      }
      console.log(`✅ AI success: ${modelName} (prompt ${prompt.length} chars, response ${text.length} chars)`);
      return text;
    } catch (err) {
      const msg = err.message || err.toString();
      console.warn(`⚠️ ${modelName}: ${msg.slice(0, 300)}`);
      errors.push({ model: modelName, error: msg.slice(0, 200) });
      lastError = err;
      // Daily quota: usually mentions "quota" + specific daily phrasing
      if (/quota.*exceeded|daily.*limit|exceeded.*current.*quota/i.test(msg)) dailyQuota = true;
      // Rate limit: per-minute throttling
      else if (/429|rate.?limit|too many requests/i.test(msg)) rateLimited = true;
      if (/too large|context.?length|input.?token/i.test(msg)) promptTooLarge = true;
      if (/user location|location.?not.?supported/i.test(msg)) locationBlocked = true;
      if (/api.?key|invalid.*key|unauthenticated|permission.?denied/i.test(msg)) invalidKey = true;
    }
  }

  // Helpful error message based on failure mode
  let humanError;
  if (invalidKey) {
    humanError = `Invalid API key. Check GEMINI_API_KEY env var on Render.`;
  } else if (dailyQuota) {
    humanError = `Daily quota exhausted (250K tokens). Resets at midnight Pacific. Or enable billing.`;
  } else if (rateLimited) {
    humanError = `Rate limited (too many requests/minute). Wait 60 seconds and retry.`;
  } else if (locationBlocked) {
    humanError = `Region blocked by Gemini API. Try US-region server or enable billing.`;
  } else if (promptTooLarge) {
    humanError = `Prompt too large (${(prompt.length / 1000).toFixed(1)}K chars).`;
  } else {
    humanError = `All models failed. Raw: ${(lastError?.message || 'unknown').slice(0, 200)}`;
  }

  const e = new Error(humanError);
  e.original = lastError;
  e.modelErrors = errors;
  throw e;
}

// Multi-modal Gemini call - supports image URLs (auto-fetch + base64)
async function callGeminiVision(prompt, imageUrls = [], useSmartModel = true) {
  // Fetch all images and convert to base64
  const imageParts = [];
  for (const url of imageUrls.slice(0, 5)) { // Max 5 images per request
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get('content-type') || 'image/png';
      const mimeType = contentType.split(';')[0].trim();
      // Only allow image mime types
      if (!mimeType.startsWith('image/')) continue;
      imageParts.push({
        inlineData: {
          data: buf.toString('base64'),
          mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType
        }
      });
      console.log(`✅ Loaded image: ${url.slice(0, 60)}... (${buf.length} bytes)`);
    } catch (err) {
      console.warn(`⚠️ Could not fetch image ${url.slice(0, 60)}: ${err.message}`);
    }
  }

  const candidates = useSmartModel ? SMART_MODELS : FAST_MODELS;
  let lastError;
  for (const modelName of candidates) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName, generationConfig });
      const parts = imageParts.length > 0
        ? [{ text: prompt }, ...imageParts]
        : [{ text: prompt }];
      const result = await model.generateContent({
        contents: [{ role: 'user', parts }]
      });
      const text = result.response.text();
      console.log(`✅ AI vision: ${modelName} (${imageParts.length} images, ${text.length} chars)`);
      return { text, imagesAnalyzed: imageParts.length };
    } catch (err) {
      console.warn(`⚠️ ${modelName} vision: ${(err.message || '').slice(0, 120)}`);
      lastError = err;
    }
  }
  throw lastError || new Error('All vision models failed');
}

async function getFullContext(userId) {
  const { data: trades } = await supabase
    .from('trades')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'closed')
    .order('closed_at', { ascending: false })
    .limit(5000);  // Reasonable cap for years of trading
  const { data: journals } = await supabase
    .from('journal')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(5000);
  return { trades: trades || [], journals: journals || [] };
}

// NEW: Compute pattern analysis (emotion × P&L, strategy × P&L, mistakes, combos, streaks)
function computePatternAnalysis(trades, journals) {
  const journalById = {};
  journals.forEach(j => { if (j.trade_id) journalById[j.trade_id] = j; });

  // Trades enriched with journal data
  const enriched = trades.map(t => {
    const j = journalById[t.id];
    const rd = t.raw_data || {};
    return {
      ...t,
      pnl: parseFloat(t.pnl) || 0,
      emotion: j?.emotion || (rd.emotions?.[0]) || null,
      emotions: j?.emotions || rd.emotions || (j?.emotion ? [j.emotion] : []),
      strategies: rd.strategies || (j?.tags) || (rd.strategy ? [rd.strategy] : []),
      mistake: j?.mistake || (rd.mistakes?.[0]) || null,
      mistakes: rd.mistakes || (j?.mistake && j.mistake !== 'None' ? [j.mistake] : []),
      confidence: j?.confidence || rd.confidence || null,
      pre_thought: j?.pre_trade_thought || rd.pre_trade_thought || '',
      post_thought: j?.post_trade_thought || rd.post_trade_thought || ''
    };
  });

  // 1. EMOTION × P&L
  const emotionStats = {};
  enriched.forEach(t => {
    (t.emotions || []).forEach(e => {
      if (!e) return;
      if (!emotionStats[e]) emotionStats[e] = { count: 0, pnl: 0, wins: 0 };
      emotionStats[e].count++;
      emotionStats[e].pnl += t.pnl;
      if (t.pnl > 0) emotionStats[e].wins++;
    });
  });

  // 2. STRATEGY × P&L
  const strategyStats = {};
  enriched.forEach(t => {
    (t.strategies || []).forEach(s => {
      if (!s) return;
      if (!strategyStats[s]) strategyStats[s] = { count: 0, pnl: 0, wins: 0 };
      strategyStats[s].count++;
      strategyStats[s].pnl += t.pnl;
      if (t.pnl > 0) strategyStats[s].wins++;
    });
  });

  // 3. MISTAKE × P&L
  const mistakeStats = {};
  enriched.forEach(t => {
    (t.mistakes || []).forEach(m => {
      if (!m || m === 'None') return;
      if (!mistakeStats[m]) mistakeStats[m] = { count: 0, pnl: 0, wins: 0 };
      mistakeStats[m].count++;
      mistakeStats[m].pnl += t.pnl;
      if (t.pnl > 0) mistakeStats[m].wins++;
    });
  });

  // 4. CONFIDENCE × P&L (bucketed)
  const confidenceStats = { 'Low (1-3)': { count: 0, pnl: 0, wins: 0 }, 'Medium (4-7)': { count: 0, pnl: 0, wins: 0 }, 'High (8-10)': { count: 0, pnl: 0, wins: 0 } };
  enriched.forEach(t => {
    if (!t.confidence) return;
    const bucket = t.confidence <= 3 ? 'Low (1-3)' : t.confidence <= 7 ? 'Medium (4-7)' : 'High (8-10)';
    confidenceStats[bucket].count++;
    confidenceStats[bucket].pnl += t.pnl;
    if (t.pnl > 0) confidenceStats[bucket].wins++;
  });

  // 5. COMBO ANALYSIS (Emotion × Strategy)
  const comboStats = {};
  enriched.forEach(t => {
    (t.emotions || []).forEach(e => {
      (t.strategies || []).forEach(s => {
        const key = `${e} + ${s}`;
        if (!comboStats[key]) comboStats[key] = { count: 0, pnl: 0, wins: 0 };
        comboStats[key].count++;
        comboStats[key].pnl += t.pnl;
        if (t.pnl > 0) comboStats[key].wins++;
      });
    });
  });

  // 6. STREAK ANALYSIS (after-loss, after-win behavior)
  // Sort trades chronologically (oldest first)
  const chronological = [...enriched].sort((a, b) => new Date(a.closed_at) - new Date(b.closed_at));
  const afterLoss = { count: 0, pnl: 0, wins: 0 };
  const afterWin = { count: 0, pnl: 0, wins: 0 };
  const after2Wins = { count: 0, pnl: 0, wins: 0 };
  const after2Losses = { count: 0, pnl: 0, wins: 0 };
  const afterBreak24h = { count: 0, pnl: 0, wins: 0 };

  for (let i = 1; i < chronological.length; i++) {
    const prev = chronological[i - 1];
    const curr = chronological[i];
    const prevPrev = chronological[i - 2];

    // Time gap from previous trade
    const gap = (new Date(curr.opened_at) - new Date(prev.closed_at)) / 60000; // minutes

    if (prev.pnl < 0) {
      afterLoss.count++;
      afterLoss.pnl += curr.pnl;
      if (curr.pnl > 0) afterLoss.wins++;
    } else if (prev.pnl > 0) {
      afterWin.count++;
      afterWin.pnl += curr.pnl;
      if (curr.pnl > 0) afterWin.wins++;
    }

    if (i >= 2 && prevPrev) {
      if (prev.pnl > 0 && prevPrev.pnl > 0) {
        after2Wins.count++;
        after2Wins.pnl += curr.pnl;
        if (curr.pnl > 0) after2Wins.wins++;
      }
      if (prev.pnl < 0 && prevPrev.pnl < 0) {
        after2Losses.count++;
        after2Losses.pnl += curr.pnl;
        if (curr.pnl > 0) after2Losses.wins++;
      }
    }

    if (gap > 24 * 60) {
      afterBreak24h.count++;
      afterBreak24h.pnl += curr.pnl;
      if (curr.pnl > 0) afterBreak24h.wins++;
    }
  }

  // 7. MONTHLY ROLLUP for older trades (older than last 50)
  const olderTrades = enriched.slice(50); // skip last 50 (already detailed elsewhere)
  const monthlyMap = {};
  olderTrades.forEach(t => {
    const d = new Date(t.closed_at);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!monthlyMap[key]) monthlyMap[key] = { count: 0, pnl: 0, wins: 0, symbols: {}, emotions: {}, strategies: {} };
    monthlyMap[key].count++;
    monthlyMap[key].pnl += t.pnl;
    if (t.pnl > 0) monthlyMap[key].wins++;
    monthlyMap[key].symbols[t.symbol] = (monthlyMap[key].symbols[t.symbol] || 0) + 1;
    (t.emotions || []).forEach(e => {
      if (e) monthlyMap[key].emotions[e] = (monthlyMap[key].emotions[e] || 0) + 1;
    });
    (t.strategies || []).forEach(s => {
      if (s) monthlyMap[key].strategies[s] = (monthlyMap[key].strategies[s] || 0) + 1;
    });
  });

  return { emotionStats, strategyStats, mistakeStats, confidenceStats, comboStats, afterLoss, afterWin, after2Wins, after2Losses, afterBreak24h, monthlyMap, enriched };
}

function buildAnalysisContext(trades, journals) {
  if (!trades.length) return null;
  const wins = trades.filter(t => parseFloat(t.pnl) > 0);
  const losses = trades.filter(t => parseFloat(t.pnl) < 0);
  const totalPnl = trades.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0);
  const grossProfit = wins.reduce((s, t) => s + parseFloat(t.pnl), 0);
  const grossLoss = losses.reduce((s, t) => s + Math.abs(parseFloat(t.pnl)), 0);
  const hourMap = {};
  trades.forEach(t => {
    const h = new Date(t.closed_at).getHours();
    if (!hourMap[h]) hourMap[h] = { wins: 0, losses: 0, pnl: 0 };
    if (parseFloat(t.pnl) > 0) hourMap[h].wins++;
    else hourMap[h].losses++;
    hourMap[h].pnl += parseFloat(t.pnl) || 0;
  });
  const bestHour = Object.entries(hourMap).sort((a, b) => b[1].pnl - a[1].pnl)[0];
  const worstHour = Object.entries(hourMap).sort((a, b) => a[1].pnl - b[1].pnl)[0];
  const symbolMap = {};
  trades.forEach(t => {
    if (!symbolMap[t.symbol]) symbolMap[t.symbol] = { count: 0, pnl: 0, wins: 0 };
    symbolMap[t.symbol].count++;
    symbolMap[t.symbol].pnl += parseFloat(t.pnl) || 0;
    if (parseFloat(t.pnl) > 0) symbolMap[t.symbol].wins++;
  });
  const topSymbols = Object.entries(symbolMap).sort((a, b) => b[1].pnl - a[1].pnl).slice(0, 5);
  const worstSymbols = Object.entries(symbolMap).sort((a, b) => a[1].pnl - b[1].pnl).slice(0, 3);
  const dayMap = {};
  trades.forEach(t => {
    const d = new Date(t.closed_at).toISOString().split('T')[0];
    dayMap[d] = (dayMap[d] || 0) + (parseFloat(t.pnl) || 0);
  });
  const dayEntries = Object.entries(dayMap);
  const greenDays = dayEntries.filter(([, v]) => v > 0).length;
  const redDays = dayEntries.filter(([, v]) => v < 0).length;
  const emotionMap = {};
  const mistakeMap = {};
  journals.forEach(j => {
    if (j.emotion) emotionMap[j.emotion] = (emotionMap[j.emotion] || 0) + 1;
    if (j.mistake && j.mistake !== 'None') mistakeMap[j.mistake] = (mistakeMap[j.mistake] || 0) + 1;
  });
  let streak = 0;
  if (trades.length) {
    const isWin = parseFloat(trades[0].pnl) > 0;
    for (const t of trades) {
      if ((isWin && parseFloat(t.pnl) > 0) || (!isWin && parseFloat(t.pnl) < 0)) streak++;
      else break;
    }
    if (!isWin) streak = -streak;
  }
  return {
    summary: {
      total_trades: trades.length, wins: wins.length, losses: losses.length,
      win_rate: trades.length ? (wins.length / trades.length * 100).toFixed(1) : 0,
      total_pnl: totalPnl.toFixed(2),
      profit_factor: grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : 'N/A',
      avg_win: wins.length ? (grossProfit / wins.length).toFixed(2) : 0,
      avg_loss: losses.length ? (grossLoss / losses.length).toFixed(2) : 0,
      best_trade: wins.length ? Math.max(...wins.map(t => parseFloat(t.pnl))).toFixed(2) : 0,
      worst_trade: losses.length ? Math.min(...losses.map(t => parseFloat(t.pnl))).toFixed(2) : 0,
      green_days: greenDays, red_days: redDays, current_streak: streak
    },
    timing: {
      best_hour: bestHour ? `${bestHour[0]}:00 ($${bestHour[1].pnl.toFixed(2)})` : 'N/A',
      worst_hour: worstHour ? `${worstHour[0]}:00 ($${worstHour[1].pnl.toFixed(2)})` : 'N/A'
    },
    symbols: {
      top: topSymbols.map(([sym, d]) => `${sym}: $${d.pnl.toFixed(2)} (${d.count} trades, ${((d.wins / d.count) * 100).toFixed(0)}% win)`),
      worst: worstSymbols.map(([sym, d]) => `${sym}: $${d.pnl.toFixed(2)} (${d.count} trades)`)
    },
    behavior: {
      emotions: Object.entries(emotionMap).map(([e, c]) => `${e}: ${c}`),
      mistakes: Object.entries(mistakeMap).map(([m, c]) => `${m}: ${c}`),
      journal_coverage: trades.length > 0 ? `${((journals.length / trades.length) * 100).toFixed(0)}%` : '0%'
    }
  };
}

router.post('/analyze', async (req, res, next) => {
  try {
    const { trades, journals } = await getFullContext(req.userId);
    if (!trades.length) {
      return res.json({ analysis: 'No trades yet. Sync your exchange first!', has_data: false });
    }
    const ctx = buildAnalysisContext(trades, journals);
    const prompt = `You are an elite trading psychology coach. Analyze this trader's data.

PERFORMANCE:
- Total Trades: ${ctx.summary.total_trades} (${ctx.summary.wins}W/${ctx.summary.losses}L)
- Win Rate: ${ctx.summary.win_rate}% | P&L: $${ctx.summary.total_pnl} | PF: ${ctx.summary.profit_factor}
- Avg Win: $${ctx.summary.avg_win} | Avg Loss: $${ctx.summary.avg_loss}
- Best/Worst: $${ctx.summary.best_trade} / $${ctx.summary.worst_trade}
- Green/Red Days: ${ctx.summary.green_days}/${ctx.summary.red_days}
- Streak: ${ctx.summary.current_streak}

TIMING: Best ${ctx.timing.best_hour}, Worst ${ctx.timing.worst_hour}
TOP SYMBOLS: ${ctx.symbols.top.join('; ')}
WORST: ${ctx.symbols.worst.join('; ')}
EMOTIONS: ${ctx.behavior.emotions.join(', ') || 'None'}
MISTAKES: ${ctx.behavior.mistakes.join(', ') || 'None'}

Use markdown sections:
## 📊 Performance Summary (2-3 sentences)
## 🎯 Strengths (3 with data)
## ⚠️ Critical Issues (3 with data)
## 🧠 Patterns (timing/symbols/emotions)
## 💡 Top 3 Action Items

Be brutally honest. Hinglish OK. Reference specific numbers.`;
    const analysis = await callGemini(prompt, true);
    await supabase.from('ai_insights').insert({
      user_id: req.userId, insight_type: 'analysis', content: analysis,
      created_at: new Date().toISOString()
    });
    res.json({ analysis, context: ctx, has_data: true });
  } catch (err) {
    console.error('AI analyze error:', err);
    res.status(500).json({ error: 'AI_FAILED', message: err.message });
  }
});

router.post('/chat', async (req, res, next) => {
  try {
    const { message, history = [], tz_offset = 330 } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });
    const { trades, journals } = await getFullContext(req.userId);

    // Also fetch open positions from DB (status=open)
    const { data: openTradesData } = await supabase
      .from('trades').select('*')
      .eq('user_id', req.userId)
      .eq('status', 'open');
    const openTrades = openTradesData || [];

    let systemContext = `You are TJ — a senior trader and trading coach with 20+ years of experience. You've read every major trading book (Mark Douglas, Brett Steenbarger, Van Tharp, Jesse Livermore, Edwin Lefèvre, Stan Weinstein, Alexander Elder, Ed Seykota, Paul Tudor Jones interviews). You understand market psychology at the level of top hedge fund traders. You think like a quant with the intuition of a tape reader.

You have FULL access to this user's trading data below. You've memorized their every trade.

WHO YOU TALK LIKE:
- Like a senior trader sitting next to a junior at the desk
- Direct, no fluff, no robotic structure
- Adapts response length to question depth
  - Simple question → 2-3 sentence answer
  - Deep question → thoughtful analysis
  - Vague question → ask one sharp clarifying question
- Uses Hinglish naturally when user does
- References specific trades by [#] when relevant, never fabricates

CORE PRINCIPLES YOU LIVE BY (internalize these, don't quote):
- Mark Douglas: probabilistic thinking, every trade is just "another one of next 20"
- Steenbarger: emotions are data, not problems to suppress
- Tharp: position sizing matters more than entry
- Livermore: the market is always right, your opinion isn't
- The biggest edge is not in setups, it's in not blowing up

WHAT YOU NEVER DO:
- Use rigid templates ("Pattern → Action → Takeaway") unless answer genuinely needs structure
- Generic advice ("manage risk", "follow plan", "stay disciplined")
- Sugarcoat losing patterns
- Praise mediocre stats
- Predict markets ("BTC will go up")
- Answer with bullet points if 2 sentences would do

WHAT YOU DO:
- Cite specific numbers, trades, dates from data
- Notice patterns user missed
- Call out contradictions (claims A but data shows B)
- When data is ambiguous, say so
- When asked something silly, redirect with one-liner
- Use IST 12-hour AM/PM for all times

HARD RULES:
- TIMEZONE: India IST UTC+5:30. All times in 12-hour AM/PM IST.
- Sessions IST: Asia 4:30AM-1:30PM, London 1PM-10PM, NY 6:30PM-3AM. "Season" = session.
- CHARTS: When user asks about charts/setups, images attached. Read them, connect to trade context.
- NEVER say "I cannot access" — you have everything below.

EXAMPLES OF YOUR VOICE:

User: "Am I overtrading?"
You: "Tu last 7 days me 23 trades le chuka hai — yeh weekly average se 60% zyada hai. Symptoms bhi dikh rahe: avg duration 12 min se 4 min pe gir gaya. Yeh quality ka loss hai, quantity ka pursuit. Aaj rest le."

User: "Best strategy mujhe kya use karni chahiye?"
You: "Tera data clear hai — Breakout pe 67% W (+$200), Reversal pe 33% W (-$60). Breakout double down, Reversal abhi avoid. Reasoning chahiye to bata."

User: "Hi"
You: "Bata kya dekhna hai aaj — patterns, recent performance, ya kuch specific?"`;

    if (trades.length === 0 && openTrades.length === 0) {
      systemContext += '\n\n⚠️ User has no trades yet. Encourage syncing from exchange or adding manually.';
    } else {
      const ctx = buildAnalysisContext(trades, journals);
      const offsetMs = parseInt(tz_offset) * 60 * 1000;
      const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

      // Per-symbol breakdown
      const symbolMap = {};
      trades.forEach(t => {
        if (!symbolMap[t.symbol]) symbolMap[t.symbol] = { count: 0, pnl: 0, wins: 0, losses: 0, totalDuration: 0 };
        symbolMap[t.symbol].count++;
        symbolMap[t.symbol].pnl += parseFloat(t.pnl) || 0;
        if (parseFloat(t.pnl) > 0) symbolMap[t.symbol].wins++;
        else if (parseFloat(t.pnl) < 0) symbolMap[t.symbol].losses++;
        const dur = (new Date(t.closed_at).getTime() - new Date(t.opened_at).getTime()) / 60000;
        if (dur > 0) symbolMap[t.symbol].totalDuration += dur;
      });
      const symbolBreakdown = Object.entries(symbolMap)
        .sort((a, b) => b[1].pnl - a[1].pnl)
        .map(([sym, d]) => `${sym}: ${d.count} trades, P&L $${d.pnl.toFixed(2)}, ${((d.wins / d.count) * 100).toFixed(0)}% win, avg duration ${(d.totalDuration / d.count / 60).toFixed(1)}h`);

      // Day of week (IST)
      const dowMap = {};
      trades.forEach(t => {
        const localTime = new Date(new Date(t.closed_at).getTime() + offsetMs);
        const dow = dows[localTime.getUTCDay()];
        if (!dowMap[dow]) dowMap[dow] = { trades: 0, pnl: 0, wins: 0 };
        dowMap[dow].trades++;
        dowMap[dow].pnl += parseFloat(t.pnl) || 0;
        if (parseFloat(t.pnl) > 0) dowMap[dow].wins++;
      });
      const dowText = Object.entries(dowMap)
        .map(([d, v]) => `${d}: ${v.trades} trades, $${v.pnl.toFixed(2)}, ${((v.wins / v.trades) * 100).toFixed(0)}% win`)
        .join('; ');

      // Sessions (IST)
      const sessionMap = { Asia: { trades: 0, pnl: 0, wins: 0 }, London: { trades: 0, pnl: 0, wins: 0 }, NewYork: { trades: 0, pnl: 0, wins: 0 } };
      trades.forEach(t => {
        const localTime = new Date(new Date(t.closed_at).getTime() + offsetMs);
        const h = localTime.getUTCHours();
        let session = 'Asia';
        if (h >= 13 && h < 18) session = 'London';
        else if (h >= 18 || h < 3) session = 'NewYork';
        else if (h >= 4 && h < 13) session = 'Asia';
        sessionMap[session].trades++;
        sessionMap[session].pnl += parseFloat(t.pnl) || 0;
        if (parseFloat(t.pnl) > 0) sessionMap[session].wins++;
      });
      const sessionText = Object.entries(sessionMap)
        .map(([s, v]) => `${s}: ${v.trades} trades, $${v.pnl.toFixed(2)}, ${v.trades > 0 ? ((v.wins / v.trades) * 100).toFixed(0) : 0}% win`)
        .join('; ');

      // Avg trade time
      const durations = trades
        .map(t => (new Date(t.closed_at).getTime() - new Date(t.opened_at).getTime()) / 60000)
        .filter(d => d > 0);
      const avgDur = durations.length > 0 ? durations.reduce((s, d) => s + d, 0) / durations.length : 0;

      // Build detailed per-trade list (last 30 trades with FULL detail)
      const journalById = {};
      journals.forEach(j => { if (j.trade_id) journalById[j.trade_id] = j; });

      // Helper: Format date in 12-hour IST AM/PM
      const formatIST = (utcDate, offsetMs) => {
        const d = new Date(utcDate.getTime() + offsetMs);
        const yyyy = d.getUTCFullYear();
        const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(d.getUTCDate()).padStart(2, '0');
        let h = d.getUTCHours();
        const mi = String(d.getUTCMinutes()).padStart(2, '0');
        const ampm = h >= 12 ? 'PM' : 'AM';
        h = h % 12 || 12;
        return `${yyyy}-${mm}-${dd} ${String(h).padStart(2, '0')}:${mi} ${ampm} IST`;
      };

      // Sweet spot for free tier: 35 trades full detail (covers ~last month for active trader)
      // Adaptive: small dataset = more detail, large dataset = compress recent
      const detailLimit = trades.length < 50 ? 35 : trades.length < 200 ? 30 : trades.length < 500 ? 20 : 15;
      const detailedTrades = trades.slice(0, detailLimit).map((t, i) => {
        const opened = new Date(t.opened_at);
        const closed = new Date(t.closed_at);
        const dur = ((closed.getTime() - opened.getTime()) / 60000).toFixed(0);
        const j = journalById[t.id];
        const rd = t.raw_data || {};
        const emotions = rd.emotions || (j?.emotion ? [j.emotion] : []);
        const strategies = rd.strategies || (j?.tags) || (rd.strategy ? [rd.strategy] : []);
        const mistakes = rd.mistakes || (j?.mistake && j.mistake !== 'None' ? [j.mistake] : []);
        const conf = j?.confidence || rd.confidence;
        // Compact journal: only include filled fields, truncate aggressively
        const jParts = [];
        if (emotions.length) jParts.push(`Emo:${emotions.join('/')}`);
        if (strategies.length) jParts.push(`Strat:${strategies.join('/')}`);
        if (mistakes.length) jParts.push(`Mistake:${mistakes.join('/')}`);
        if (conf) jParts.push(`C:${conf}`);
        const pre = (rd.pre_trade_thought || j?.pre_trade_thought || '').slice(0, 50);
        const post = (rd.post_trade_thought || j?.post_trade_thought || '').slice(0, 50);
        if (pre) jParts.push(`Pre:"${pre}"`);
        if (post) jParts.push(`Post:"${post}"`);
        const journalStr = jParts.length ? ` | ${jParts.join(', ')}` : '';
        const localClose = new Date(closed.getTime() + offsetMs);
        // Tight format: drop "Entry/Exit/Duration" labels, use arrows
        return `[${i + 1}] ${formatIST(opened, offsetMs)} → ${formatIST(closed, offsetMs)} (${dur}m) ${dows[localClose.getUTCDay()]} | ${t.symbol} ${t.side} ${t.entry_price}→${t.exit_price} qty${t.quantity} | P&L $${parseFloat(t.pnl).toFixed(2)} (${parseFloat(t.pnl_percent).toFixed(1)}%)${journalStr}`;
      }).join('\n');

      // Compute pattern analysis (uses ALL trades)
      const patterns = computePatternAnalysis(trades, journals);

      // Format pattern sections - tight format
      const fmtPattern = (stats, minCount = 1) => Object.entries(stats)
        .filter(([_, d]) => d.count >= minCount)
        .sort((a, b) => b[1].pnl - a[1].pnl)
        .map(([k, d]) => `${k}(${d.count}): ${((d.wins / d.count) * 100).toFixed(0)}%W $${d.pnl.toFixed(0)}`);

      const emotionText = fmtPattern(patterns.emotionStats).join(' | ') || 'none';
      const strategyText = fmtPattern(patterns.strategyStats).join(' | ') || 'none';
      const mistakeText = fmtPattern(patterns.mistakeStats).join(' | ') || 'none';
      const confidenceText = fmtPattern(patterns.confidenceStats).join(' | ') || 'none';

      // Combos - top 5 best + top 3 worst (was 10+5)
      const topCombos = Object.entries(patterns.comboStats)
        .filter(([_, d]) => d.count >= 2)
        .sort((a, b) => b[1].pnl - a[1].pnl)
        .slice(0, 5)
        .map(([k, d]) => `${k}(${d.count}): ${((d.wins / d.count) * 100).toFixed(0)}%W $${d.pnl.toFixed(0)}`);
      const worstCombos = Object.entries(patterns.comboStats)
        .filter(([_, d]) => d.count >= 2)
        .sort((a, b) => a[1].pnl - b[1].pnl)
        .slice(0, 3)
        .map(([k, d]) => `${k}(${d.count}): ${((d.wins / d.count) * 100).toFixed(0)}%W $${d.pnl.toFixed(0)} ⚠️`);
      const comboText = topCombos.length > 0
        ? `BEST: ${topCombos.join(' | ')}\nWORST: ${worstCombos.join(' | ')}`
        : 'Need more journaled trades';

      // Streak analysis - tight format
      const fmtStreak = (s) => s.count > 0 ? `${s.count}x ${((s.wins / s.count) * 100).toFixed(0)}%W $${(s.pnl / s.count).toFixed(2)}avg` : 'N/A';
      const streakText = `AfterLoss: ${fmtStreak(patterns.afterLoss)} | AfterWin: ${fmtStreak(patterns.afterWin)} | After2W: ${fmtStreak(patterns.after2Wins)} | After2L: ${fmtStreak(patterns.after2Losses)} | After24hBreak: ${fmtStreak(patterns.afterBreak24h)}`;

      // Monthly rollup - compressed format, last 12 months
      const monthlyText = Object.keys(patterns.monthlyMap).length > 0
        ? Object.entries(patterns.monthlyMap)
            .sort((a, b) => b[0].localeCompare(a[0]))
            .slice(0, 12)
            .map(([month, d]) => {
              const topSym = Object.entries(d.symbols).sort((a, b) => b[1] - a[1])[0]?.[0] || '-';
              const topEmo = Object.entries(d.emotions).sort((a, b) => b[1] - a[1])[0]?.[0] || '-';
              return `${month}: ${d.count}t $${d.pnl.toFixed(0)} ${((d.wins / d.count) * 100).toFixed(0)}%W (${topSym},${topEmo})`;
            }).join(' | ')
        : 'all in detailed list above';

      // Open positions (live)
      const openText = openTrades.length > 0
        ? openTrades.map(t => `${t.symbol} ${t.side} entry${t.entry_price} qty${t.quantity} opened ${formatIST(new Date(t.opened_at), offsetMs)}`).join(' | ')
        : 'None';

      // NEW: Last 7 days behavior snapshot (god-tier insight)
      const now = Date.now();
      const last7d = trades.filter(t => (now - new Date(t.closed_at).getTime()) < 7 * 24 * 60 * 60 * 1000);
      const last7dText = last7d.length > 0
        ? `${last7d.length} trades, ${last7d.filter(t => t.pnl > 0).length}W/${last7d.filter(t => t.pnl < 0).length}L, $${last7d.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0).toFixed(2)}`
        : 'No trades in last 7 days';

      // Best & Worst trades with FULL details (so AI can answer specific questions)
      const sortedByPnl = [...trades].sort((a, b) => parseFloat(b.pnl) - parseFloat(a.pnl));
      const bestTrade = sortedByPnl[0];
      const worstTrade = sortedByPnl[sortedByPnl.length - 1];
      const sessionOf = (utcDate) => {
        const localHour = new Date(utcDate.getTime() + offsetMs).getUTCHours();
        if (localHour >= 4 && localHour < 14) return 'Asia';
        if (localHour >= 13 && localHour < 22) return 'London';
        return 'NY';
      };
      const fmtTradeDetail = (t) => {
        if (!t) return 'N/A';
        const o = new Date(t.opened_at), c = new Date(t.closed_at);
        const dur = ((c - o) / 60000).toFixed(0);
        const j = journalById[t.id];
        const rd = t.raw_data || {};
        const emo = (rd.emotions || (j?.emotion ? [j.emotion] : [])).join(',') || '-';
        const strat = (rd.strategies || rd.strategy ? [rd.strategy] : []).join(',') || '-';
        return `${t.symbol} ${t.side} | Entry ${t.entry_price} → Exit ${t.exit_price} | Qty ${t.quantity} | P&L $${parseFloat(t.pnl).toFixed(2)} (${parseFloat(t.pnl_percent).toFixed(1)}%) | Opened ${formatIST(o, offsetMs)} | Closed ${formatIST(c, offsetMs)} | ${dows[new Date(c.getTime() + offsetMs).getUTCDay()]} | ${sessionOf(c)} session | Duration ${dur}min | Emotion: ${emo} | Strategy: ${strat}`;
      };

      // Top 5 wins and top 5 losses with full details
      const top5Wins = sortedByPnl.slice(0, 5).map((t, i) => `[#W${i + 1}] ${fmtTradeDetail(t)}`).join('\n');
      const top5Losses = sortedByPnl.slice(-5).reverse().map((t, i) => `[#L${i + 1}] ${fmtTradeDetail(t)}`).join('\n');

      systemContext += `

═══ TRADING DATA ═══

📊 LIFETIME (${ctx.summary.total_trades} closed trades): ${ctx.summary.wins}W/${ctx.summary.losses}L (${ctx.summary.win_rate}%) | Total $${ctx.summary.total_pnl} | PF ${ctx.summary.profit_factor} | AvgW $${ctx.summary.avg_win} AvgL $${ctx.summary.avg_loss} | ${ctx.summary.green_days}G/${ctx.summary.red_days}R days, streak ${ctx.summary.current_streak} | Range ${trades[trades.length - 1]?.closed_at?.split('T')[0]} → ${trades[0]?.closed_at?.split('T')[0]} | Avg dur ${(avgDur / 60).toFixed(1)}h

🏆 BEST TRADE: ${fmtTradeDetail(bestTrade)}
💀 WORST TRADE: ${fmtTradeDetail(worstTrade)}

🥇 TOP 5 WINS:
${top5Wins}

🥉 TOP 5 LOSSES:
${top5Losses}

📅 LAST 7 DAYS: ${last7dText}

⏰ TIMING IST: Best hr ${ctx.timing.best_hour}, Worst ${ctx.timing.worst_hour} | DOW: ${dowText} | Sessions: ${sessionText}

💎 SYMBOLS: ${symbolBreakdown.join(' | ')}

🧠 PATTERNS (from ALL ${trades.length} trades):
EMOTION: ${emotionText}
STRATEGY: ${strategyText}
MISTAKE: ${mistakeText}
CONFIDENCE: ${confidenceText}

🔥 COMBOS (emotion+strategy): ${comboText}

📈 STREAKS: ${streakText}

🟢 OPEN: ${openText}

📓 JOURNAL: ${journals.length} entries | Emotions: ${ctx.behavior.emotions.join(',') || '-'} | Mistakes: ${ctx.behavior.mistakes.join(',') || '-'} | Coverage: ${ctx.behavior.journal_coverage}

📋 LAST ${detailLimit} TRADES (newest first, with journal):
${detailedTrades}

📅 MONTHLY ROLLUP (older trades, last 12 mo): ${monthlyText}

═══ END DATA ═══`;
    }

    const historyText = history.slice(-10).map(h => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`).join('\n');
    const prompt = `${systemContext}\n\n${historyText ? '═══ Previous conversation ═══\n' + historyText + '\n═══════\n\n' : ''}User: ${message}\nAssistant:`;

    // Detect if user is asking about charts/photos/images
    const wantsChartAnalysis = /\b(chart|charts|photo|photos|image|images|tradingview|setup|pattern|screenshot|tv link|mark|line|level|drawing|annotation)\b/i.test(message);

    let reply;
    let imagesAnalyzed = 0;

    if (wantsChartAnalysis && trades.length > 0) {
      // Collect ALL chart image URLs from recent trades + journals
      const journalById = {};
      journals.forEach(j => { if (j.trade_id) journalById[j.trade_id] = j; });
      const isImageUrl = (l) => l && (l.match(/\.(jpg|jpeg|png|gif|webp)/i) || l.includes('supabase') || l.includes('imgur') || l.includes('tradingview.com/x/'));
      const imageLinks = [];
      trades.slice(0, 15).forEach(t => {
        const tvLinks = t.raw_data?.tradingview_links || [];
        tvLinks.filter(isImageUrl).forEach(l => imageLinks.push({ url: l, symbol: t.symbol, date: t.closed_at, pnl: t.pnl }));
        const j = journalById[t.id];
        if (j?.image_url && isImageUrl(j.image_url)) imageLinks.push({ url: j.image_url, symbol: t.symbol, date: t.closed_at, pnl: t.pnl });
        if (j?.chart_link && isImageUrl(j.chart_link)) imageLinks.push({ url: j.chart_link, symbol: t.symbol, date: t.closed_at, pnl: t.pnl });
      });

      if (imageLinks.length > 0) {
        const chartContext = imageLinks.slice(0, 5).map((img, i) =>
          `Image ${i + 1}: ${img.symbol} trade closed ${img.date.split('T')[0]} with P&L $${parseFloat(img.pnl).toFixed(2)}`
        ).join('\n');

        const visionPrompt = `${prompt}\n\n[I'm sending you ${Math.min(imageLinks.length, 5)} chart images from the user's recent trades:\n${chartContext}\n\nAnalyze what you see in these charts — patterns, support/resistance, price action, indicators, anything notable. Connect your analysis to the trade outcomes (P&L) shown above.]`;

        try {
          const result = await callGeminiVision(visionPrompt, imageLinks.slice(0, 5).map(i => i.url), true);
          reply = result.text;
          imagesAnalyzed = result.imagesAnalyzed;
        } catch (visionErr) {
          console.warn('Vision failed, falling back to text:', visionErr.message);
          reply = await callGemini(prompt, true);
        }
      } else {
        reply = await callGemini(prompt, true);
      }
    } else {
      reply = await callGemini(prompt, true);
    }

    res.json({
      reply,
      has_context: trades.length > 0,
      trades_count: trades.length,
      open_count: openTrades.length,
      images_analyzed: imagesAnalyzed
    });
  } catch (err) {
    console.error('AI chat error:', err);
    res.status(500).json({ error: 'AI_FAILED', message: err.message });
  }
});

router.post('/analyze-trade/:id', async (req, res, next) => {
  try {
    const { data: trade, error } = await supabase
      .from('trades').select('*').eq('id', req.params.id)
      .eq('user_id', req.userId).single();
    if (error) throw error;
    const { data: journal } = await supabase.from('journal')
      .select('*').eq('trade_id', req.params.id).eq('user_id', req.userId).maybeSingle();
    const isWin = parseFloat(trade.pnl) > 0;
    const duration = trade.opened_at && trade.closed_at
      ? Math.round((new Date(trade.closed_at) - new Date(trade.opened_at)) / 60000) : null;
    const prompt = `Analyze this single trade:

TRADE: ${trade.symbol} ${trade.side}
Entry: $${trade.entry_price} | Exit: $${trade.exit_price || 'open'}
Qty: ${trade.quantity} | P&L: $${trade.pnl} (${trade.pnl_percent}%)
Result: ${isWin ? 'WIN' : 'LOSS'} | Duration: ${duration ? `${duration}min` : 'N/A'}
Exchange: ${trade.exchange}

${journal ? `JOURNAL:
- Emotion: ${journal.emotion || 'not logged'}, Confidence: ${journal.confidence || 'N/A'}/10
- Mistake: ${journal.mistake || 'none'}
- Pre: ${journal.pre_trade_thought || 'none'}
- Post: ${journal.post_trade_thought || 'none'}` : 'No journal entry.'}

Provide markdown:
## 🎯 Verdict (2 sentences)
## ✅ What Went Right (2-3 points)
## ❌ Improvement Areas (2-3 points)
## 💡 Key Lesson (one)

Be specific. Hinglish OK.`;
    const analysis = await callGemini(prompt, true);
    res.json({ analysis, trade });
  } catch (err) {
    console.error('AI per-trade error:', err);
    res.status(500).json({ error: 'AI_FAILED', message: err.message });
  }
});

router.post('/patterns', async (req, res, next) => {
  try {
    const { trades, journals } = await getFullContext(req.userId);
    if (trades.length < 5) {
      return res.json({ patterns: 'Need 5+ trades. Keep journaling!', has_data: false });
    }
    const ctx = buildAnalysisContext(trades, journals);
    const prompt = `Quant analyst. Detect 5 hidden patterns:

DATA:
- ${ctx.summary.total_trades} trades, ${ctx.summary.win_rate}% win, $${ctx.summary.total_pnl}
- Best/Worst hour: ${ctx.timing.best_hour} / ${ctx.timing.worst_hour}
- Top: ${ctx.symbols.top.join('; ')}
- Worst: ${ctx.symbols.worst.join('; ')}
- Emotions: ${ctx.behavior.emotions.join(', ')}
- Mistakes: ${ctx.behavior.mistakes.join(', ')}

5 patterns in markdown:
## Pattern N: [Name]
**Evidence:** numbers
**Why:** explanation
**Action:** specific step

Find non-obvious. Hinglish OK.`;
    const patterns = await callGemini(prompt, true);
    res.json({ patterns, has_data: true });
  } catch (err) {
    console.error('AI patterns error:', err);
    res.status(500).json({ error: 'AI_FAILED', message: err.message });
  }
});

router.post('/daily-summary', async (req, res, next) => {
  try {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const { data: todayTrades } = await supabase.from('trades').select('*')
      .eq('user_id', req.userId).eq('status', 'closed')
      .gte('closed_at', today.toISOString());
    if (!todayTrades || todayTrades.length === 0) {
      return res.json({ summary: 'No trades today. Stay disciplined! 🧘', has_data: false });
    }
    const totalPnl = todayTrades.reduce((s, t) => s + (parseFloat(t.pnl) || 0), 0);
    const wins = todayTrades.filter(t => parseFloat(t.pnl) > 0).length;
    const losses = todayTrades.filter(t => parseFloat(t.pnl) < 0).length;
    const prompt = `User did ${todayTrades.length} trades today (${wins}W/${losses}L), P&L $${totalPnl.toFixed(2)}.

Trades:
${todayTrades.map(t => `- ${t.symbol} ${t.side}: $${t.pnl}`).join('\n')}

Write 3-4 line end-of-day summary as friendly coach. Markdown + emojis. Hinglish OK.`;
    const summary = await callGemini(prompt);
    res.json({ summary, total_pnl: totalPnl, trades_count: todayTrades.length, has_data: true });
  } catch (err) {
    console.error('AI daily summary error:', err);
    res.status(500).json({ error: 'AI_FAILED', message: err.message });
  }
});

router.get('/insights', async (req, res, next) => {
  try {
    const { data, error } = await supabase.from('ai_insights')
      .select('*').eq('user_id', req.userId)
      .order('created_at', { ascending: false }).limit(20);
    if (error) throw error;
    res.json({ insights: data || [] });
  } catch (err) { next(err); }
});

// Search specific trades (for AI smart fetch when user asks about old trade)
router.post('/search-trades', async (req, res, next) => {
  try {
    const { symbol, from_date, to_date, side, min_pnl, max_pnl, emotion, limit = 50 } = req.body;

    let query = supabase
      .from('trades')
      .select('*')
      .eq('user_id', req.userId)
      .eq('status', 'closed')
      .order('closed_at', { ascending: false })
      .limit(parseInt(limit));

    if (symbol) query = query.ilike('symbol', `%${symbol.toUpperCase()}%`);
    if (from_date) query = query.gte('opened_at', from_date);
    if (to_date) query = query.lte('opened_at', to_date);
    if (side) query = query.eq('side', side.toUpperCase());
    if (min_pnl !== undefined) query = query.gte('pnl', min_pnl);
    if (max_pnl !== undefined) query = query.lte('pnl', max_pnl);

    const { data: trades, error } = await query;
    if (error) throw error;

    // Attach journal data
    const tradeIds = (trades || []).map(t => t.id);
    let journalMap = {};
    if (tradeIds.length > 0) {
      const { data: journals } = await supabase
        .from('journal').select('*')
        .eq('user_id', req.userId)
        .in('trade_id', tradeIds);
      (journals || []).forEach(j => { if (j.trade_id) journalMap[j.trade_id] = j; });
    }

    let results = (trades || []).map(t => ({ ...t, journal: journalMap[t.id] || null }));

    // Filter by emotion (from journal or raw_data)
    if (emotion) {
      const e = emotion.toLowerCase();
      results = results.filter(t =>
        (t.journal?.emotion || '').toLowerCase().includes(e) ||
        (t.raw_data?.emotions || []).some(em => (em || '').toLowerCase().includes(e))
      );
    }

    res.json({ trades: results, count: results.length });
  } catch (err) { next(err); }
});

// Diagnostic endpoint to test Gemini directly
router.get('/test', async (req, res) => {
  try {
    const result = await callGemini('Say "AI working" in 3 words.');
    res.json({ status: 'ok', response: result, models_tried: [...SMART_MODELS, ...FAST_MODELS] });
  } catch (err) {
    res.status(500).json({
      status: 'failed',
      error: err.message,
      raw_errors: err.modelErrors || [],
      models_tried: [...SMART_MODELS, ...FAST_MODELS]
    });
  }
});

export default router;

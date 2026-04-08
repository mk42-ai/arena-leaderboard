const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

const ARENA_URL = 'https://arena.ai/leaderboard';

// In-memory cache (5 min TTL)
let cache = { data: null, ts: 0 };
const CACHE_TTL = 5 * 60 * 1000;

// Fetch + parse the lmarena.ai leaderboard
async function fetchLeaderboard() {
  if (cache.data && Date.now() - cache.ts < CACHE_TTL) {
    return cache.data;
  }

  const res = await fetch(ARENA_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml',
    },
  });
  if (!res.ok) throw new Error(`Failed to fetch arena.ai: ${res.status}`);

  const html = await res.text();

  // Extract the SSR Next.js push payloads
  const pushRegex = /self\.__next_f\.push\(\[1,(.*?)\]\)<\/script>/gs;
  const pushes = [];
  let match;
  while ((match = pushRegex.exec(html)) !== null) {
    pushes.push(match[1]);
  }

  // Find the push containing initialModels
  let modelsArr = null;
  for (const p of pushes) {
    if (!p.includes('initialModels')) continue;
    try {
      const decoded = JSON.parse(p);
      const start = decoded.indexOf('"initialModels":[');
      if (start < 0) continue;

      const bracketStart = start + '"initialModels":['.length;
      let depth = 1;
      let i = bracketStart;
      while (i < decoded.length && depth > 0) {
        if (decoded[i] === '[') depth++;
        else if (decoded[i] === ']') depth--;
        i++;
      }
      const arrStr = decoded.substring(bracketStart, i - 1);
      modelsArr = JSON.parse('[' + arrStr + ']');
      break;
    } catch (e) { /* try next push */ }
  }

  if (!modelsArr) throw new Error('Could not extract models from arena.ai HTML');

  // Strategy: collect all TEXT-OUTPUT models (filter out image/video/audio outputs)
  // Sort by overall arena rank, then renumber 1-N for clean display.
  // This ensures we always get the actual top models on arena.ai regardless of how
  // they're tagged in the rankByModality field (which is incomplete in the SSR data).
  const MAX_RANK = 9007199254740990;
  const collected = [];
  const seen = new Set();

  for (const m of modelsArr) {
    const outputs = (m.capabilities || {}).outputCapabilities || {};
    // Skip pure media models
    if (outputs.image || outputs.video || outputs.audio) continue;
    // Must produce text output
    if (!outputs.text) continue;

    const overallRank = m.rank;
    if (!overallRank || overallRank >= MAX_RANK) continue;

    const key = m.publicName || m.name;
    if (seen.has(key)) continue;
    seen.add(key);

    const rbm = m.rankByModality || {};
    collected.push({
      overallRank,
      chatRank: rbm.chat || null,
      webdevRank: rbm.webdev || null,
      searchRank: rbm.search || null,
      name: m.publicName || m.displayName || m.name,
      organization: m.organization || null,
      provider: m.provider || null,
      hasWebSearch: !!outputs.web,
      hasFileInput: !!((m.capabilities || {}).inputCapabilities || {}).file,
      hasImageInput: !!((m.capabilities || {}).inputCapabilities || {}).image,
    });
  }

  // Sort by overall arena rank (true rank from arena.ai)
  collected.sort((a, b) => a.overallRank - b.overallRank);

  // Renumber 1-N for clean display
  const chatModels = collected.map((m, i) => ({
    rank: i + 1,
    arenaRank: m.overallRank,
    name: m.name,
    organization: m.organization,
    provider: m.provider,
    capabilities: { text: true, web: m.hasWebSearch },
    input: { text: true, image: m.hasImageInput, file: m.hasFileInput },
    chatRank: m.chatRank,
    webdevRank: m.webdevRank,
    searchRank: m.searchRank,
  }));

  // Also get rankings for other modalities (image, webdev, etc.)
  const byModality = {};
  for (const m of modelsArr) {
    const rbm = m.rankByModality || {};
    for (const [modality, rank] of Object.entries(rbm)) {
      if (!rank || rank >= MAX_RANK) continue;
      if (!byModality[modality]) byModality[modality] = [];
      byModality[modality].push({
        rank,
        name: m.publicName || m.displayName,
        organization: m.organization,
      });
    }
  }
  for (const k of Object.keys(byModality)) {
    byModality[k].sort((a, b) => a.rank - b.rank);
    // Dedupe
    const seenK = new Set();
    byModality[k] = byModality[k].filter(x => {
      if (seenK.has(x.name)) return false;
      seenK.add(x.name);
      return true;
    }).slice(0, 20);
  }

  const data = {
    fetched_at: new Date().toISOString(),
    source: 'arena.ai/leaderboard',
    total_models: chatModels.length,
    chat: chatModels,
    by_modality: byModality,
  };

  cache = { data, ts: Date.now() };
  return data;
}

// ============================================================
// ENDPOINTS
// ============================================================

// GET /arena/leaderboard — full chat leaderboard
app.get('/arena/leaderboard', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const data = await fetchLeaderboard();
    res.json({
      ok: true,
      fetched_at: data.fetched_at,
      source: data.source,
      count: Math.min(limit, data.chat.length),
      data: data.chat.slice(0, limit),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /arena/top — top N models (default 8)
app.get('/arena/top', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 8;
    const data = await fetchLeaderboard();
    res.json({
      ok: true,
      fetched_at: data.fetched_at,
      source: data.source,
      count: Math.min(limit, data.chat.length),
      data: data.chat.slice(0, limit),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /arena/modality/:type — leaderboard for specific modality (chat, webdev, image, video, search)
app.get('/arena/modality/:type', async (req, res) => {
  try {
    const { type } = req.params;
    const limit = parseInt(req.query.limit) || 20;
    const data = await fetchLeaderboard();
    const models = data.by_modality[type];
    if (!models) {
      return res.status(404).json({
        ok: false,
        error: `Unknown modality: ${type}. Available: ${Object.keys(data.by_modality).join(', ')}`,
      });
    }
    res.json({
      ok: true,
      fetched_at: data.fetched_at,
      modality: type,
      count: Math.min(limit, models.length),
      data: models.slice(0, limit),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /arena/modalities — list all available modalities
app.get('/arena/modalities', async (req, res) => {
  try {
    const data = await fetchLeaderboard();
    res.json({
      ok: true,
      fetched_at: data.fetched_at,
      modalities: Object.keys(data.by_modality).map(k => ({
        name: k,
        count: data.by_modality[k].length,
      })),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /arena/health
app.get('/arena/health', (req, res) => {
  res.json({
    ok: true,
    service: 'arena-leaderboard-scraper',
    uptime: process.uptime(),
    cached: cache.data !== null,
    cache_age_seconds: cache.data ? Math.round((Date.now() - cache.ts) / 1000) : null,
  });
});

// Only start server when run directly (not when imported by Vercel)
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Arena Leaderboard Scraper running on port ${PORT}`);
  });
}

module.exports = app;

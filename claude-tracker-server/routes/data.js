'use strict';

const express = require('express');
const path = require('path');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// Lazy-load scanner from client lib (same machine — reads ~/.claude/projects)
function getScanner() {
  return require(path.join(__dirname, '..', '..', 'lib', 'scanner'));
}

function getRateLimitsLib() {
  return require(path.join(__dirname, '..', '..', 'lib', 'rate-limits'));
}

let cachedData = null;
let cacheTime = 0;
const CACHE_TTL = 30 * 1000;

// Live rate limits cache — 30s to avoid hammering Anthropic's API
let rlCached = undefined; // undefined = never fetched
let rlCacheTime = 0;
const RL_CACHE_TTL = 30 * 1000;

router.get('/data', requireAuth, (req, res) => {
  const now = Date.now();
  if (!cachedData || now - cacheTime > CACHE_TTL) {
    try {
      cachedData = getScanner().scanFull();
      cacheTime = now;
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
  res.json(cachedData);
});

router.post('/rescan', requireAuth, (req, res) => {
  try {
    cachedData = getScanner().scanFull();
    cacheTime = Date.now();
    res.json({ ok: true, sessions: cachedData.sessions_all.length, models: cachedData.all_models.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/usage/rate-limits — fetch live rate limits from Anthropic using server machine credentials
router.get('/rate-limits', requireAuth, async (req, res) => {
  const now = Date.now();
  // bypass=1 forces a fresh fetch (used by Refresh button)
  if (req.query.bypass !== '1' && rlCached !== undefined && now - rlCacheTime < RL_CACHE_TTL) {
    return res.json({ ok: true, rate_limits: rlCached, cached: true });
  }
  try {
    rlCached = await getRateLimitsLib().fetchRateLimits();
    rlCacheTime = now;
    res.json({ ok: true, rate_limits: rlCached, cached: false });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;

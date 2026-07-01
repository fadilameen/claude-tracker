'use strict';

const express = require('express');
const path = require('path');
const { requireAuth } = require('../middleware/auth');
const { getDb } = require('../db/database');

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
let rlAccountUuid = null; // server account identity for live rate-limits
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

// GET /api/usage/my-data — current user's data from SQLite (synced from their devices)
router.get('/my-data', requireAuth, (req, res) => {
  const db = getDb();
  const userId = req.user.id;

  const deviceIds = db.prepare('SELECT id FROM devices WHERE user_id = ? AND is_active = 1').all(userId).map(d => d.id);

  if (!deviceIds.length) {
    return res.json({ all_models: [], daily_by_model: [], hourly_by_model: [], sessions_all: [], generated_at: new Date().toISOString() });
  }

  const ph = deviceIds.map(() => '?').join(',');

  const all_models = db.prepare(`
    SELECT DISTINCT model FROM usage_reports WHERE device_id IN (${ph})
    UNION SELECT DISTINCT model FROM hourly_reports WHERE device_id IN (${ph})
    ORDER BY model
  `).all(...deviceIds, ...deviceIds).map(r => r.model).filter(m => m !== '<synthetic>');

  const daily_by_model = db.prepare(`
    SELECT date AS day, model,
      SUM(input_tokens) AS input, SUM(output_tokens) AS output,
      SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation,
      SUM(cache_creation_1h_tokens) AS cache_creation_1h, SUM(api_calls) AS turns
    FROM usage_reports WHERE device_id IN (${ph})
    GROUP BY date, model ORDER BY date ASC, model
  `).all(...deviceIds);

  const hourly_by_model = db.prepare(`
    SELECT substr(hour_slot, 1, 10) AS day,
      CAST(substr(hour_slot, 12, 2) AS INTEGER) AS hour,
      model,
      SUM(input_tokens) AS input, SUM(output_tokens) AS output,
      SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation,
      SUM(cache_creation_1h_tokens) AS cache_creation_1h, SUM(api_calls) AS turns
    FROM hourly_reports WHERE device_id IN (${ph})
    GROUP BY hour_slot, model ORDER BY hour_slot ASC
  `).all(...deviceIds);

  const sessions_all = db.prepare(`
    SELECT s.session_id, COALESCE(NULLIF(s.project,''), d.device_name) AS project,
      s.branch, s.model, s.first, s.last,
      substr(s.last, 1, 10) AS last_date,
      s.duration_min, s.turns,
      s.input_tokens AS input, s.output_tokens AS output,
      s.cache_read_tokens AS cache_read, s.cache_creation_tokens AS cache_creation,
      s.cache_creation_1h_tokens AS cache_creation_1h
    FROM sessions s JOIN devices d ON s.device_id = d.id
    WHERE s.device_id IN (${ph}) ORDER BY s.last DESC
  `).all(...deviceIds);

  res.json({ all_models, daily_by_model, hourly_by_model, sessions_all, generated_at: new Date().toISOString() });
});

// GET /api/usage/rate-limits — fetch live rate limits from Anthropic using server machine credentials
router.get('/rate-limits', requireAuth, async (req, res) => {
  const now = Date.now();
  // bypass=1 forces a fresh fetch (used by Refresh button)
  if (req.query.bypass !== '1' && rlCached !== undefined && now - rlCacheTime < RL_CACHE_TTL) {
    return res.json({ ok: true, rate_limits: rlCached, account_uuid: rlAccountUuid, cached: true });
  }
  try {
    rlCached = await getRateLimitsLib().fetchRateLimits();
    rlCacheTime = now;
    if (rlAccountUuid === null) {
      try { const p = await getRateLimitsLib().fetchProfile(); rlAccountUuid = (p && p.account_uuid) || null; } catch (_) {}
    }
    res.json({ ok: true, rate_limits: rlCached, account_uuid: rlAccountUuid, cached: false });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;

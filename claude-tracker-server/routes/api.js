'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

// GET /api/stats/summary — all users, total tokens (admin only)
router.get('/summary', requireAdmin, (req, res) => {
  const db = getDb();

  const users = db.prepare('SELECT id, email, name, avatar FROM users ORDER BY email').all();
  const result = users.map(user => {
    const devices = db.prepare(
      'SELECT id, device_name, hostname, platform, last_seen FROM devices WHERE user_id = ? AND is_active = 1'
    ).all(user.id);

    const totals = db.prepare(`
      SELECT
        SUM(input_tokens) as input_tokens,
        SUM(output_tokens) as output_tokens,
        SUM(cache_creation_tokens) as cache_creation_tokens,
        SUM(cache_read_tokens) as cache_read_tokens,
        SUM(total_tokens) as total_tokens,
        SUM(api_calls) as api_calls
      FROM usage_reports ur
      JOIN devices d ON ur.device_id = d.id
      WHERE d.user_id = ? AND d.is_active = 1
    `).get(user.id);

    const todayTotals = db.prepare(`
      SELECT SUM(total_tokens) as total_tokens, SUM(api_calls) as api_calls
      FROM usage_reports ur
      JOIN devices d ON ur.device_id = d.id
      WHERE d.user_id = ? AND d.is_active = 1 AND ur.date = date('now')
    `).get(user.id);

    const weekTotals = db.prepare(`
      SELECT SUM(total_tokens) as total_tokens, SUM(api_calls) as api_calls
      FROM usage_reports ur
      JOIN devices d ON ur.device_id = d.id
      WHERE d.user_id = ? AND d.is_active = 1 AND ur.date >= date('now', '-7 days')
    `).get(user.id);

    return {
      ...user,
      devices,
      totals_alltime: totals,
      totals_today: todayTotals,
      totals_week: weekTotals,
    };
  });

  res.json(result);
});

// GET /api/stats/daily — daily totals across all users
router.get('/daily', requireAdmin, (req, res) => {
  const db = getDb();
  const { days = 30 } = req.query;
  const rows = db.prepare(`
    SELECT
      ur.date,
      SUM(ur.input_tokens) as input_tokens,
      SUM(ur.output_tokens) as output_tokens,
      SUM(ur.cache_creation_tokens) as cache_creation_tokens,
      SUM(ur.cache_read_tokens) as cache_read_tokens,
      SUM(ur.total_tokens) as total_tokens,
      SUM(ur.api_calls) as api_calls
    FROM usage_reports ur
    WHERE ur.date >= date('now', ? || ' days')
    GROUP BY ur.date
    ORDER BY ur.date ASC
  `).all(`-${parseInt(days, 10)}`);
  res.json(rows);
});

// GET /api/stats/models — per-model breakdown
router.get('/models', requireAdmin, (req, res) => {
  const db = getDb();
  const { days = 30 } = req.query;
  const rows = db.prepare(`
    SELECT
      ur.model,
      SUM(ur.input_tokens) as input_tokens,
      SUM(ur.output_tokens) as output_tokens,
      SUM(ur.cache_creation_tokens) as cache_creation_tokens,
      SUM(ur.cache_creation_1h_tokens) as cache_creation_1h_tokens,
      SUM(ur.cache_read_tokens) as cache_read_tokens,
      SUM(ur.total_tokens) as total_tokens,
      SUM(ur.api_calls) as api_calls
    FROM usage_reports ur
    WHERE ur.date >= date('now', ? || ' days')
    GROUP BY ur.model
    ORDER BY total_tokens DESC
  `).all(`-${parseInt(days, 10)}`);
  res.json(rows);
});

// GET /api/stats/user/:id — per-user daily breakdown (admin or self)
router.get('/user/:id', requireAuth, (req, res) => {
  const db = getDb();
  const targetId = parseInt(req.params.id, 10);
  if (req.user.id !== targetId && !req.user.is_admin) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const { days = 30 } = req.query;
  const rows = db.prepare(`
    SELECT
      ur.date,
      ur.model,
      d.device_name,
      ur.input_tokens,
      ur.output_tokens,
      ur.cache_creation_tokens,
      ur.cache_read_tokens,
      ur.total_tokens,
      ur.api_calls
    FROM usage_reports ur
    JOIN devices d ON ur.device_id = d.id
    WHERE d.user_id = ? AND d.is_active = 1 AND ur.date >= date('now', ? || ' days')
    ORDER BY ur.date DESC, ur.total_tokens DESC
  `).all(targetId, `-${parseInt(days, 10)}`);
  res.json(rows);
});

// GET /api/stats/leaderboard — per-user, per-model token totals (any authed user)
router.get('/leaderboard', requireAuth, (req, res) => {
  const db = getDb();
  const { days = 7 } = req.query;
  const dayFilter = days === 'all' ? '' : `AND ur.date >= date('now', '-${parseInt(days, 10) || 7} days')`;
  const rows = db.prepare(`
    SELECT
      u.id as user_id, u.name, u.email, u.avatar,
      ur.model,
      SUM(ur.input_tokens) as input_tokens,
      SUM(ur.output_tokens) as output_tokens,
      SUM(ur.cache_creation_tokens) as cache_creation_tokens,
      SUM(ur.cache_creation_1h_tokens) as cache_creation_1h_tokens,
      SUM(ur.cache_read_tokens) as cache_read_tokens,
      SUM(ur.total_tokens) as total_tokens,
      SUM(ur.api_calls) as api_calls
    FROM usage_reports ur
    JOIN devices d ON ur.device_id = d.id
    JOIN users u ON d.user_id = u.id
    WHERE d.is_active = 1 ${dayFilter}
    GROUP BY u.id, ur.model
  `).all();
  res.json({ me: req.user.id, rows });
});



const _MODEL_PRICES = {
  'claude-opus-5-5':           { inp: 4,  out: 20,  cw: 5.00,  cw1h: 8.00,  cr: 0.20 }, // cache read 0.05x on Opus 5.5
  'claude-sonnet-5-5':         { inp: 2,  out: 10,  cw: 2.50,  cw1h: 4.00,  cr: 0.10 }, // cache read 0.05x on Sonnet 5.5
  'claude-haiku-5-5':          { inp: 0.10,out: 0.50,cw: 0.125,cw1h: 0.20, cr: 0.01 }, // ≤100K-prompt tier; >100K is 5x
  'claude-opus-5':             { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-sonnet-5':           { inp: 2,  out: 10,  cw: 2.50,  cw1h: 4.00,  cr: 0.20 },
  'claude-fable-5-2':          { inp: 8,  out: 40,  cw: 10.00, cw1h: 16.00, cr: 0.20 }, // cache read 0.025x on Fable 5.2
  'claude-mythos-5-2':         { inp: 8,  out: 40,  cw: 10.00, cw1h: 16.00, cr: 0.20 },
  'claude-fable-5-1':          { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 0.25 }, // cache read 0.025x on Fable 5.1
  'claude-mythos-5-1':         { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 0.25 },
  'claude-fable-5':            { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 1.00 },
  'claude-mythos-5':           { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 1.00 },
  'claude-opus-4-8':           { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-7':           { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-6':           { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-5':           { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-1':           { inp: 15, out: 75,  cw: 18.75, cw1h: 30.00, cr: 1.50 },
  'claude-opus-4':             { inp: 15, out: 75,  cw: 18.75, cw1h: 30.00, cr: 1.50 },
  'claude-3-opus':             { inp: 15, out: 75,  cw: 18.75, cw1h: 30.00, cr: 1.50 },
  'claude-sonnet-4-6':         { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-sonnet-4-5':         { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-sonnet-4':           { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-3-7-sonnet':        { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-3-5-sonnet':        { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-haiku-4-5-20251001': { inp: 1,  out: 5,   cw: 1.25,  cw1h: 2.00,  cr: 0.10 },
  'claude-haiku-4-5':          { inp: 1,  out: 5,   cw: 1.25,  cw1h: 2.00,  cr: 0.10 },
  'claude-3-5-haiku':          { inp: 0.8,out: 4,   cw: 1.00,  cw1h: 1.60,  cr: 0.08 },
  'claude-3-haiku':            { inp: 0.25,out: 1.25,cw: 0.30, cw1h: 0.50,  cr: 0.03 },
  '<synthetic>':               { inp: 0,  out: 0,   cw: 0,     cw1h: 0,     cr: 0    },
};
const _FAMILY_PRICES = [
  ['fable',  _MODEL_PRICES['claude-fable-5-2']],
  ['mythos', _MODEL_PRICES['claude-mythos-5-2']],
  ['opus',   _MODEL_PRICES['claude-opus-5-5']],
  ['haiku',  _MODEL_PRICES['claude-haiku-5-5']],
  ['sonnet', _MODEL_PRICES['claude-sonnet-5-5']],
];
const _DEFAULT_PRICES = { inp: 3, out: 15, cw: 3.75, cw1h: 6.00, cr: 0.30 };
const _MODEL_PRICES_KEYS = Object.keys(_MODEL_PRICES).sort((a, b) => b.length - a.length);
function _getModelPrices(model) {
  if (!model) return _DEFAULT_PRICES;
  if (_MODEL_PRICES[model]) return _MODEL_PRICES[model];
  const base = model.replace(/-fast$/, '');
  if (_MODEL_PRICES[base]) return _MODEL_PRICES[base];
  const pk = _MODEL_PRICES_KEYS.find(k => base.startsWith(k));
  if (pk) return _MODEL_PRICES[pk];
  for (const [fam, p] of _FAMILY_PRICES) { if (base.includes(fam)) return p; }
  return _DEFAULT_PRICES;
}
function _aggregateCosts(rows) {
  const map = {};
  for (const row of rows) {
    if (!map[row.user_id]) {
      map[row.user_id] = {
        user_id: row.user_id, name: row.name, email: row.email, avatar: row.avatar,
        total_cost: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0,
        cache_creation_tokens: 0, cache_creation_1h_tokens: 0, cache_read_tokens: 0, api_calls: 0,
      };
    }
    const u = map[row.user_id];
    const p = _getModelPrices(row.model);
    const M = 1_000_000;
    u.total_cost += (row.input_tokens||0)*p.inp/M + (row.output_tokens||0)*p.out/M
      + (row.cache_creation_tokens||0)*p.cw/M + (row.cache_creation_1h_tokens||0)*p.cw1h/M
      + (row.cache_read_tokens||0)*p.cr/M;
    u.total_tokens += (row.total_tokens||0);
    u.input_tokens += (row.input_tokens||0);
    u.output_tokens += (row.output_tokens||0);
    u.cache_creation_tokens += (row.cache_creation_tokens||0);
    u.cache_creation_1h_tokens += (row.cache_creation_1h_tokens||0);
    u.cache_read_tokens += (row.cache_read_tokens||0);
    u.api_calls += (row.api_calls||0);
  }
  return Object.values(map).sort((a, b) => b.total_cost - a.total_cost);
}

// Per-device coalesce with per-model breakdown — for cost calculation in leaderboard-windows.
function coalesceGlobalModelRows(db, start, end, slotStart) {
  slotStart = slotStart || start.slice(0, 13) + ':00';
  const endClause   = end ? 'AND mr.minute_slot < ?' : '';
  const hrEndClause = end ? 'AND hr.hour_slot < ?'   : '';
  const checkArgs = [start, ...(end ? [end] : [])];
  const minuteDevices = db.prepare(`
    SELECT DISTINCT mr.device_id FROM minute_reports mr
    JOIN devices d ON mr.device_id = d.id
    WHERE d.is_active = 1 AND mr.minute_slot >= ? ${endClause}
  `).all(...checkArgs).map(r => r.device_id);

  if (minuteDevices.length === 0) {
    const args = [slotStart, ...(end ? [end] : [])];
    return db.prepare(`
      SELECT u.id as user_id, u.name, u.email, u.avatar, hr.model,
        SUM(hr.total_tokens) as total_tokens, SUM(hr.input_tokens) as input_tokens,
        SUM(hr.output_tokens) as output_tokens,
        SUM(hr.cache_creation_tokens) as cache_creation_tokens,
        SUM(hr.cache_creation_1h_tokens) as cache_creation_1h_tokens,
        SUM(hr.cache_read_tokens) as cache_read_tokens, SUM(hr.api_calls) as api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      JOIN users u ON d.user_id = u.id
      WHERE d.is_active = 1 AND hr.hour_slot >= ? ${hrEndClause}
      GROUP BY u.id, hr.model ORDER BY total_tokens DESC
    `).all(...args);
  }

  const ph = minuteDevices.map(() => '?').join(',');
  const args = [
    ...minuteDevices, start, ...(end ? [end] : []),
    ...minuteDevices, slotStart, ...(end ? [end] : []),
  ];
  return db.prepare(`
    SELECT u.id as user_id, u.name, u.email, u.avatar, src.model,
      SUM(src.total_tokens) as total_tokens, SUM(src.input_tokens) as input_tokens,
      SUM(src.output_tokens) as output_tokens,
      SUM(src.cache_creation_tokens) as cache_creation_tokens,
      SUM(src.cache_creation_1h_tokens) as cache_creation_1h_tokens,
      SUM(src.cache_read_tokens) as cache_read_tokens, SUM(src.api_calls) as api_calls
    FROM (
      SELECT mr.device_id, mr.model, mr.total_tokens, mr.input_tokens, mr.output_tokens,
        mr.cache_creation_tokens, mr.cache_creation_1h_tokens, mr.cache_read_tokens, mr.api_calls
      FROM minute_reports mr
      WHERE mr.device_id IN (${ph}) AND mr.minute_slot >= ? ${endClause}
      UNION ALL
      SELECT hr.device_id, hr.model, hr.total_tokens, hr.input_tokens, hr.output_tokens,
        hr.cache_creation_tokens, hr.cache_creation_1h_tokens, hr.cache_read_tokens, hr.api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      WHERE d.is_active = 1 AND hr.device_id NOT IN (${ph})
        AND hr.hour_slot >= ? ${hrEndClause}
    ) src
    JOIN devices d ON src.device_id = d.id
    JOIN users u ON d.user_id = u.id
    GROUP BY u.id, src.model ORDER BY SUM(src.total_tokens) DESC
  `).all(...args);
}

// Per-device coalesce for global (cross-team) endpoints: minute for v1.2.0+ devices, hourly fallback.
function coalesceGlobalRows(db, start, slotStart) {
  slotStart = slotStart || start.slice(0, 13) + ':00';
  const minuteDevices = db.prepare(`
    SELECT DISTINCT mr.device_id FROM minute_reports mr
    JOIN devices d ON mr.device_id = d.id
    WHERE d.is_active = 1 AND mr.minute_slot >= ?
  `).all(start).map(r => r.device_id);

  if (minuteDevices.length === 0) {
    return db.prepare(`
      SELECT u.id as user_id, u.name, u.email, u.avatar,
        SUM(hr.total_tokens) as total_tokens, SUM(hr.input_tokens) as input_tokens,
        SUM(hr.output_tokens) as output_tokens,
        SUM(hr.cache_creation_tokens) as cache_creation_tokens,
        SUM(hr.cache_creation_1h_tokens) as cache_creation_1h_tokens,
        SUM(hr.cache_read_tokens) as cache_read_tokens, SUM(hr.api_calls) as api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      JOIN users u ON d.user_id = u.id
      WHERE d.is_active = 1 AND hr.hour_slot >= ?
      GROUP BY u.id ORDER BY total_tokens DESC
    `).all(slotStart);
  }

  const ph = minuteDevices.map(() => '?').join(',');
  return db.prepare(`
    SELECT u.id as user_id, u.name, u.email, u.avatar,
      SUM(src.total_tokens) as total_tokens, SUM(src.input_tokens) as input_tokens,
      SUM(src.output_tokens) as output_tokens,
      SUM(src.cache_creation_tokens) as cache_creation_tokens,
      SUM(src.cache_creation_1h_tokens) as cache_creation_1h_tokens,
      SUM(src.cache_read_tokens) as cache_read_tokens, SUM(src.api_calls) as api_calls
    FROM (
      SELECT mr.device_id, mr.total_tokens, mr.input_tokens, mr.output_tokens,
        mr.cache_creation_tokens, mr.cache_creation_1h_tokens, mr.cache_read_tokens, mr.api_calls
      FROM minute_reports mr
      WHERE mr.device_id IN (${ph}) AND mr.minute_slot >= ?
      UNION ALL
      SELECT hr.device_id, hr.total_tokens, hr.input_tokens, hr.output_tokens,
        hr.cache_creation_tokens, hr.cache_creation_1h_tokens, hr.cache_read_tokens, hr.api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      WHERE d.is_active = 1 AND hr.device_id NOT IN (${ph}) AND hr.hour_slot >= ?
    ) src
    JOIN devices d ON src.device_id = d.id
    JOIN users u ON d.user_id = u.id
    GROUP BY u.id ORDER BY total_tokens DESC
  `).all(...minuteDevices, start, ...minuteDevices, slotStart);
}

// GET /api/stats/window?hours=5 — per-user token totals in last N hours (any auth user)
router.get('/window', requireAuth, (req, res) => {
  const db = getDb();
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 5, 1), 720);
  const cutoff = new Date(Date.now() - hours * 3600000).toISOString().replace('T', ' ').slice(0, 16);
  const rows = coalesceGlobalRows(db, cutoff);
  const windowTotal = rows.reduce((s, r) => s + (r.total_tokens || 0), 0);
  res.json({ hours, window_total: windowTotal, users: rows });
});


// GET /api/stats/leaderboard-windows — rolling 5h leaderboard + weekly leaderboard from rate limit windows
router.get('/leaderboard-windows', requireAuth, (req, res) => {
  const db = getDb();

  // Rolling last-5-hours window, same clock for every viewer — not tied to any one
  // device's rate-limit session boundary (that was global across all users and only
  // reflected whichever device happened to fetch rate limits most recently).
  const now = new Date();
  const sessionStart = new Date(now.getTime() - 5 * 60 * 60 * 1000).toISOString();
  const sStart = sessionStart.replace('T', ' ').slice(0, 16);
  const sSlot = sStart.slice(0, 13) + ':00';
  const sessionUsers = _aggregateCosts(coalesceGlobalModelRows(db, sStart, null, sSlot));

  const latestRL = db.prepare(`
    SELECT weekly_resets_at, fetched_at
    FROM rate_limit_snapshots ORDER BY fetched_at DESC LIMIT 1
  `).get();

  let weeklyUsers = [], weeklyStart = null;
  if (latestRL && latestRL.weekly_resets_at) {
    weeklyStart = new Date(new Date(latestRL.weekly_resets_at).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const wStart = weeklyStart.replace('T', ' ').slice(0, 16);
    const wSlot = wStart.slice(0, 13) + ':00';
    weeklyUsers = _aggregateCosts(coalesceGlobalModelRows(db, wStart, null, wSlot));
  }

  res.json({
    me: req.user.id,
    period: { start: sessionStart, end: now.toISOString(), hours: 5, users: sessionUsers },
    weekly: { start: weeklyStart, resets_at: latestRL ? latestRL.weekly_resets_at : null, users: weeklyUsers },
    fetched_at: latestRL ? latestRL.fetched_at : null,
  });
});

// GET /api/me — current user info + their devices (self-service)
router.get('/me', requireAuth, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id, email, name, avatar, is_admin FROM users WHERE id = ?').get(req.user.id);
  const devices = db.prepare(
    'SELECT id, device_name, hostname, platform, last_seen, is_active, created_at FROM devices WHERE user_id = ? ORDER BY created_at DESC'
  ).all(req.user.id);
  res.json({ ...user, devices });
});

module.exports = router;

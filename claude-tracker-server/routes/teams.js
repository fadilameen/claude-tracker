'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireAuth, requireTeamMember, requireTeamAdmin, requireAdmin } = require('../middleware/auth');
// const { isValidVersion } = require('../lib/semver'); // DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues).

const router = express.Router();

// ── Account attribution ─────────────────────────────────────────────────────
// Membership says who can SEE a team; device_account_periods says which usage
// BELONGS to it. A usage row counts for a team only if, at the row's time, its
// device was on the team's Claude account. Every query using these binds the
// named param @acct = teams.claude_account_uuid (NULL → membership-only, legacy).
// Devices with no period rows at all (old clients that never send a profile)
// also fall back to membership-only so nothing regresses for them.
//
// devExpr: SQL for the device id. tsExpr: SQL yielding 'YYYY-MM-DD HH:MM' UTC.
function inTeamAccount(devExpr, tsExpr) {
  return `(@acct IS NULL
    OR NOT EXISTS (SELECT 1 FROM device_account_periods p0 WHERE p0.device_id = ${devExpr})
    OR EXISTS (SELECT 1 FROM device_account_periods p WHERE p.device_id = ${devExpr}
      AND p.account_uuid = @acct AND p.started_at <= ${tsExpr}
      AND (p.ended_at IS NULL OR ${tsExpr} < p.ended_at)))`;
}
// Device is on the team's account right now (open period) — for live-state data
// like rate-limit snapshots that have no usage timestamp of their own.
function currentlyOnTeamAccount(devExpr) {
  return `(@acct IS NULL
    OR NOT EXISTS (SELECT 1 FROM device_account_periods p0 WHERE p0.device_id = ${devExpr})
    OR EXISTS (SELECT 1 FROM device_account_periods p WHERE p.device_id = ${devExpr}
      AND p.ended_at IS NULL AND p.account_uuid = @acct))`;
}
// Device spent some of its history on another account. Daily rows can't be split
// at a switch, so these devices read hourly rows instead; everyone else keeps the
// daily source and their numbers stay exactly as before.
function hasOtherAccount(devExpr) {
  return `(@acct IS NOT NULL AND EXISTS (SELECT 1 FROM device_account_periods px
    WHERE px.device_id = ${devExpr} AND px.account_uuid != @acct))`;
}
// ISO timestamp ('2026-09-30T11:50:00.000Z') → 'YYYY-MM-DD HH:MM'
const isoSlot = col => `replace(substr(${col}, 1, 16), 'T', ' ')`;
function teamAcct(db, teamId) {
  const t = db.prepare('SELECT claude_account_uuid FROM teams WHERE id = ?').get(teamId);
  return { acct: (t && t.claude_account_uuid) || null };
}

// GET /api/teams — list teams the user belongs to (super admin sees all)
router.get('/', requireAuth, (req, res) => {
  const db = getDb();
  let rows;
  if (req.user.is_admin) {
    rows = db.prepare(`
      SELECT t.id, t.name, t.created_at, t.claude_account_uuid,
        (SELECT COUNT(*) FROM team_members tm WHERE tm.team_id = t.id) AS member_count,
        u.name AS created_by_name, u.email AS created_by_email,
        CASE WHEN EXISTS(SELECT 1 FROM team_members tm2 WHERE tm2.team_id = t.id AND tm2.user_id = ?) THEN 0 ELSE 1 END AS _sort
      FROM teams t
      LEFT JOIN users u ON t.created_by = u.id
      ORDER BY _sort ASC, t.created_at ASC
    `).all(req.user.id);
  } else {
    rows = db.prepare(`
      SELECT t.id, t.name, t.created_at, t.claude_account_uuid, tm.role,
        (SELECT COUNT(*) FROM team_members tm2 WHERE tm2.team_id = t.id) AS member_count,
        u.name AS created_by_name, u.email AS created_by_email
      FROM teams t
      JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = ?
      LEFT JOIN users u ON t.created_by = u.id
      ORDER BY t.created_at ASC
    `).all(req.user.id);
  }
  res.json(rows);
});

// POST /api/teams — create team (super admin only)
router.post('/', requireAdmin, (req, res) => {
  const { name, org_uuid } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name required' });
  const db = getDb();
  const team = db.prepare('INSERT INTO teams (name, created_by, claude_org_uuid) VALUES (?, ?, ?)').run(name.trim(), req.user.id, org_uuid || null);
  res.json({ id: team.lastInsertRowid, name: name.trim(), org_uuid: org_uuid || null });
});

// GET /api/teams/:id — team detail with members
router.get('/:id', requireTeamMember, (req, res) => {
  const db = getDb();
  const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Not found' });
  const members = db.prepare(`
    SELECT u.id, u.name, u.email, u.avatar, tm.role, tm.added_at,
      u.claude_account_name, u.claude_account_email, u.claude_org_name
    FROM team_members tm
    JOIN users u ON tm.user_id = u.id
    WHERE tm.team_id = ?
    ORDER BY tm.role ASC, u.name ASC
  `).all(req.params.id);
  const myRole = req.user.is_admin ? 'admin' : (members.find(m => m.id === req.user.id) || {}).role;
  res.json({ ...team, members, my_role: myRole });
});

// GET /api/teams/:id/devices — per-device fetch activity for this team's members
router.get('/:id/devices', requireTeamMember, (req, res) => {
  const db = getDb();
  const team = db.prepare('SELECT id, name FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Not found' });
  const acct = teamAcct(db, req.params.id);
  const rows = db.prepare(`
    SELECT
      d.id, d.device_name, d.hostname, d.platform, d.client_version,
      d.last_seen, d.created_at,
      u.id AS user_id, u.name, u.email, u.avatar,
      (SELECT MAX(ur.date) FROM usage_reports ur WHERE ur.device_id = d.id) AS last_usage_date,
      (SELECT MAX(ur.reported_at) FROM usage_reports ur WHERE ur.device_id = d.id) AS last_report_at,
      (SELECT MAX(s.last) FROM sessions s WHERE s.device_id = d.id) AS last_session_at,
      (SELECT COUNT(*) FROM sessions s WHERE s.device_id = d.id) AS session_count,
      CASE WHEN ${hasOtherAccount('d.id')}
        THEN (SELECT IFNULL(SUM(hr.total_tokens), 0) FROM hourly_reports hr
              WHERE hr.device_id = d.id AND ${inTeamAccount('d.id', 'hr.hour_slot')})
        ELSE (SELECT IFNULL(SUM(ur.total_tokens), 0) FROM usage_reports ur WHERE ur.device_id = d.id)
      END AS total_tokens,
      cur.account_uuid AS current_account_uuid, cur.account_name AS current_account_name,
      CASE WHEN ${currentlyOnTeamAccount('d.id')} THEN 1 ELSE 0 END AS on_team_account,
      rls.fetched_at AS rl_fetched_at,
      rls.session_utilization, rls.session_resets_at,
      rls.weekly_utilization, rls.weekly_resets_at
    FROM devices d
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    LEFT JOIN rate_limit_snapshots rls ON rls.device_id = d.id
    LEFT JOIN device_account_periods cur ON cur.device_id = d.id AND cur.ended_at IS NULL
    WHERE d.is_active = 1
    ORDER BY d.last_seen IS NULL, d.last_seen DESC
  `).all(req.params.id, acct);
  for (const d of rows) d.on_team_account = !!d.on_team_account;

  // Recent (14d) per-model token breakdown per device, for cost monitoring
  const modelRows = db.prepare(`
    SELECT ur.device_id, ur.model, SUM(ur.total_tokens) AS tokens
    FROM usage_reports ur
    JOIN devices d ON ur.device_id = d.id
    JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
    WHERE d.is_active = 1 AND ur.date >= date('now', '-14 days') AND NOT ${hasOtherAccount('d.id')}
    GROUP BY ur.device_id, ur.model
    UNION ALL
    SELECT hr.device_id, hr.model, SUM(hr.total_tokens) AS tokens
    FROM hourly_reports hr
    JOIN devices d ON hr.device_id = d.id
    JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
    WHERE d.is_active = 1 AND hr.hour_slot >= date('now', '-14 days') AND ${hasOtherAccount('d.id')}
      AND ${inTeamAccount('d.id', 'hr.hour_slot')}
    GROUP BY hr.device_id, hr.model
  `).all(req.params.id, req.params.id, acct);
  const byDevice = {};
  for (const r of modelRows) {
    if (!byDevice[r.device_id]) byDevice[r.device_id] = [];
    byDevice[r.device_id].push({ model: r.model, tokens: r.tokens || 0 });
  }
  for (const d of rows) {
    d.models = (byDevice[d.id] || []).sort((a, b) => b.tokens - a.tokens);
  }

  // Latest model per device (by most-recent minute_slot) — "what they were last on".
  // No fixed now-window: the frontend grades freshness from recent_model_at so a brief
  // pause between prompts doesn't blink the chip out. Bounded to a few hours (older = idle).
  // minute_reports = exact per-minute usage (v1.2.0+); sessions = pre-v1.2.0 fallback.
  const RECENT_LOOKBACK_HOURS = 6;
  let recentRows = db.prepare(`
    SELECT mr.device_id, mr.model, mr.minute_slot AS last_at, mr.total_tokens AS tokens
    FROM minute_reports mr
    JOIN devices d ON mr.device_id = d.id
    JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
    WHERE d.is_active = 1 AND mr.model NOT LIKE '%synthetic%'
      AND mr.minute_slot >= strftime('%Y-%m-%d %H:%M', 'now', '-${RECENT_LOOKBACK_HOURS} hours')
      AND ${inTeamAccount('d.id', 'mr.minute_slot')}
  `).all(req.params.id, acct);
  if (!recentRows.length) {
    // Fallback: sessions (pre-v1.2.0 clients) — chat-lifetime totals, latest activity.
    recentRows = db.prepare(`
      SELECT s.device_id, s.model, s.last AS last_at,
        (s.input_tokens + s.output_tokens + s.cache_read_tokens + s.cache_creation_tokens + s.cache_creation_1h_tokens) AS tokens
      FROM sessions s
      JOIN devices d ON s.device_id = d.id
      JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
      WHERE d.is_active = 1 AND s.model NOT LIKE '%synthetic%'
        AND s.last >= strftime('%Y-%m-%d %H:%M', 'now', '-${RECENT_LOOKBACK_HOURS} hours')
        AND ${inTeamAccount('d.id', isoSlot('s.last'))}
    `).all(req.params.id, acct);
  }
  const recentByDevice = {};
  for (const r of recentRows) {
    const cur = recentByDevice[r.device_id];
    // Keep the row at the most-recent slot; tie-break on tokens.
    if (!cur || String(r.last_at) > String(cur.last_at) ||
        (String(r.last_at) === String(cur.last_at) && (r.tokens || 0) > (cur.tokens || 0)))
      recentByDevice[r.device_id] = { model: r.model, tokens: r.tokens || 0, last_at: r.last_at };
  }
  for (const d of rows) {
    const rm = recentByDevice[d.id];
    d.recent_model = rm ? rm.model : null;
    d.recent_model_at = rm ? rm.last_at : null;
    d.recent_model_tokens = rm ? rm.tokens : 0;
  }

  let latestClientVersion = null;
  try { latestClientVersion = require('../../package.json').version; } catch (_) {}
  res.json({ team, devices: rows, latest_client_version: latestClientVersion });
});

// GET /api/teams/:id/hourly — today's per-user token usage, minute resolution when available
router.get('/:id/hourly', requireTeamMember, (req, res) => {
  const db = getDb();
  const team = db.prepare('SELECT id, name FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Not found' });

  // Use minute_reports when available (client v1.2.0+) for intra-hour accuracy
  const dateParam = req.query.date;
  const targetDate = (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) ? dateParam : new Date().toISOString().slice(0, 10);
  const rangeStart = targetDate + ' 00:00';
  // 30-hour window covers any timezone offset (UTC-12 to UTC+14)
  const rangeEnd = new Date(new Date(targetDate + 'T00:00:00Z').getTime() + 30 * 3600000).toISOString().replace('T', ' ').slice(0, 16);
  const acct = teamAcct(db, req.params.id);

  // Per-user resolution: minute_reports (v1.2.0+) where available, hourly for the rest
  const minRows = db.prepare(`
    SELECT d.user_id, u.name, u.email, u.avatar, mr.minute_slot AS slot,
      SUM(mr.total_tokens) AS tokens
    FROM minute_reports mr
    JOIN devices d ON mr.device_id = d.id
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    WHERE d.is_active = 1 AND mr.minute_slot >= ? AND mr.minute_slot < ?
      AND ${inTeamAccount('d.id', 'mr.minute_slot')}
    GROUP BY d.user_id, mr.minute_slot
    ORDER BY mr.minute_slot
  `).all(req.params.id, rangeStart, rangeEnd, acct);

  if (minRows.length > 0) {
    // Fetch hourly data for users that have NO minute_reports (legacy clients on same team)
    const hrRows = db.prepare(`
      SELECT d.user_id, u.name, u.email, u.avatar, hr.hour_slot AS slot,
        SUM(hr.total_tokens) AS tokens
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      JOIN users u ON d.user_id = u.id
      JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
      WHERE d.is_active = 1 AND hr.hour_slot >= ? AND hr.hour_slot < ?
        AND ${inTeamAccount('d.id', 'hr.hour_slot')}
        AND d.user_id NOT IN (
          SELECT DISTINCT d2.user_id FROM minute_reports mr2
          JOIN devices d2 ON mr2.device_id = d2.id
          JOIN team_members tm2 ON tm2.user_id = d2.user_id AND tm2.team_id = ?
          WHERE d2.is_active = 1 AND mr2.minute_slot >= ? AND mr2.minute_slot < ?
            AND ${inTeamAccount('d2.id', 'mr2.minute_slot')}
        )
      GROUP BY d.user_id, hr.hour_slot
      ORDER BY hr.hour_slot
    `).all(req.params.id, rangeStart, rangeEnd, req.params.id, rangeStart, rangeEnd, acct);
    const rows = [...minRows, ...hrRows].sort((a, b) => a.slot < b.slot ? -1 : 1);
    return res.json({ team, rows, resolution: 'minute', date: targetDate });
  }

  // Fallback: hourly_reports (pre-v1.2.0 clients)
  const rows = db.prepare(`
    SELECT d.user_id, u.name, u.email, u.avatar, hr.hour_slot AS slot,
      SUM(hr.total_tokens) AS tokens
    FROM hourly_reports hr
    JOIN devices d ON hr.device_id = d.id
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    WHERE d.is_active = 1 AND hr.hour_slot >= ? AND hr.hour_slot < ?
      AND ${inTeamAccount('d.id', 'hr.hour_slot')}
    GROUP BY d.user_id, hr.hour_slot
    ORDER BY hr.hour_slot
  `).all(req.params.id, rangeStart, rangeEnd, acct);
  res.json({ team, rows, resolution: 'hour', date: targetDate });
});

// PUT /api/teams/:id — rename team
router.put('/:id', requireTeamAdmin, (req, res) => {
  const { name, claude_org_uuid } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name required' });
  const db = getDb();
  db.prepare('UPDATE teams SET name = ?, claude_org_uuid = ? WHERE id = ?')
    .run(name.trim(), claude_org_uuid || null, req.params.id);
  res.json({ ok: true });
});

// DELETE /api/teams/:id — delete team
router.delete('/:id', requireTeamAdmin, (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM teams WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// POST /api/teams/:id/members — add member by email
router.post('/:id/members', requireTeamAdmin, (req, res) => {
  const { email, role = 'member' } = req.body;
  if (!email) return res.status(400).json({ error: 'Email required' });
  if (!['admin', 'member'].includes(role)) return res.status(400).json({ error: 'Role must be admin or member' });
  const db = getDb();
  const user = db.prepare('SELECT id, name, email, avatar FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found — they must sign in first' });
  try {
    db.prepare('INSERT INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)').run(req.params.id, user.id, role);
  } catch (_) {
    return res.status(409).json({ error: 'Already a member' });
  }
  res.json({ ...user, role });
});

// PATCH /api/teams/:id/members/:userId — change role
router.patch('/:id/members/:userId', requireTeamAdmin, (req, res) => {
  const { role } = req.body;
  if (!['admin', 'member'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
  const db = getDb();
  db.prepare('UPDATE team_members SET role = ? WHERE team_id = ? AND user_id = ?').run(role, req.params.id, req.params.userId);
  res.json({ ok: true });
});

// DELETE /api/teams/:id/members/:userId — remove member
router.delete('/:id/members/:userId', requireTeamAdmin, (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(req.params.id, req.params.userId);
  res.json({ ok: true });
});

// PUT /api/teams/:id/limits — set session/weekly token limits (team admin)
router.put('/:id/limits', requireTeamAdmin, (req, res) => {
  const { session_limit_tokens = 0, weekly_limit_tokens = 0 } = req.body;
  const db = getDb();
  db.prepare('UPDATE teams SET session_limit_tokens = ?, weekly_limit_tokens = ? WHERE id = ?')
    .run(Math.max(0, parseInt(session_limit_tokens, 10) || 0), Math.max(0, parseInt(weekly_limit_tokens, 10) || 0), req.params.id);
  res.json({ ok: true });
});

// GET /api/teams/:id/window?hours=5 — window usage via hourly_reports (rolling window)
router.get('/:id/window', requireTeamMember, (req, res) => {
  const db = getDb();
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 5, 1), 720);
  const team = db.prepare('SELECT id, name, session_limit_tokens, weekly_limit_tokens FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Not found' });

  // Per-device coalesce: minute for v1.2.0+ devices, hourly for legacy
  const cutoff = new Date(Date.now() - hours * 3600000).toISOString().replace('T', ' ').slice(0, 16);
  const winSlotStart = cutoff.slice(0, 13) + ':00';
  const rows = coalesceWindowTotals(db, req.params.id, cutoff, winSlotStart);

  const windowTotal = rows.reduce((s, r) => s + (r.total_tokens || 0), 0);
  res.json({ hours, team, window_total: windowTotal, users: rows });
});


const MODEL_PRICES = {
  'claude-opus-5-5':          { inp: 4,  out: 20,  cw: 5.00,  cw1h: 8.00,  cr: 0.20 }, // cache read 0.05x on Opus 5.5
  'claude-sonnet-5-5':        { inp: 2,  out: 10,  cw: 2.50,  cw1h: 4.00,  cr: 0.10 }, // cache read 0.05x on Sonnet 5.5
  'claude-haiku-5-5':         { inp: 0.10,out: 0.50,cw: 0.125,cw1h: 0.20, cr: 0.01 }, // ≤100K-prompt tier; >100K is 5x
  'claude-opus-5':            { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-sonnet-5':          { inp: 2,  out: 10,  cw: 2.50,  cw1h: 4.00,  cr: 0.20 },
  'claude-fable-5-2':         { inp: 8,  out: 40,  cw: 10.00, cw1h: 16.00, cr: 0.20 }, // cache read 0.025x on Fable 5.2
  'claude-mythos-5-2':        { inp: 8,  out: 40,  cw: 10.00, cw1h: 16.00, cr: 0.20 },
  'claude-fable-5-1':         { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 0.25 }, // cache read 0.025x on Fable 5.1
  'claude-mythos-5-1':        { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 0.25 },
  'claude-fable-5':           { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 1.00 },
  'claude-mythos-5':          { inp: 10, out: 50,  cw: 12.50, cw1h: 20.00, cr: 1.00 },
  'claude-opus-4-8':          { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-7':          { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-6':          { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-5':          { inp: 5,  out: 25,  cw: 6.25,  cw1h: 10.00, cr: 0.50 },
  'claude-opus-4-1':          { inp: 15, out: 75,  cw: 18.75, cw1h: 30.00, cr: 1.50 },
  'claude-opus-4':            { inp: 15, out: 75,  cw: 18.75, cw1h: 30.00, cr: 1.50 },
  'claude-3-opus':            { inp: 15, out: 75,  cw: 18.75, cw1h: 30.00, cr: 1.50 },
  'claude-sonnet-4-6':        { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-sonnet-4-5':        { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-sonnet-4':          { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-3-7-sonnet':        { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-3-5-sonnet':        { inp: 3,  out: 15,  cw: 3.75,  cw1h: 6.00,  cr: 0.30 },
  'claude-haiku-4-5-20251001':{ inp: 1,  out: 5,   cw: 1.25,  cw1h: 2.00,  cr: 0.10 },
  'claude-haiku-4-5':         { inp: 1,  out: 5,   cw: 1.25,  cw1h: 2.00,  cr: 0.10 },
  'claude-3-5-haiku':         { inp: 0.8,out: 4,   cw: 1.00,  cw1h: 1.60,  cr: 0.08 },
  'claude-3-haiku':           { inp: 0.25,out: 1.25,cw: 0.30, cw1h: 0.50,  cr: 0.03 },
  '<synthetic>':              { inp: 0,  out: 0,   cw: 0,     cw1h: 0,     cr: 0    },
};
// Family-tier fallbacks — covers future model IDs (opus-6, sonnet-5-1, haiku-4-7...); points at latest known gen
const FAMILY_PRICES = [
  ['fable',  MODEL_PRICES['claude-fable-5-2']],
  ['mythos', MODEL_PRICES['claude-mythos-5-2']],
  ['opus',   MODEL_PRICES['claude-opus-5-5']],
  ['haiku',  MODEL_PRICES['claude-haiku-5-5']],
  ['sonnet', MODEL_PRICES['claude-sonnet-5-5']],
];
const DEFAULT_MODEL_PRICES = { inp: 3, out: 15, cw: 3.75, cw1h: 6.00, cr: 0.30 };
const MODEL_PRICES_KEYS = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length);
function getModelPrices(model) {
  if (!model) return DEFAULT_MODEL_PRICES;
  if (MODEL_PRICES[model]) return MODEL_PRICES[model];
  const base = model.replace(/-fast$/, '');
  if (MODEL_PRICES[base]) return MODEL_PRICES[base];
  const pk = MODEL_PRICES_KEYS.find(k => base.startsWith(k));
  if (pk) return MODEL_PRICES[pk];
  for (const [fam, p] of FAMILY_PRICES) { if (base.includes(fam)) return p; }
  return DEFAULT_MODEL_PRICES;
}

function aggregateCosts(rows) {
  const map = {};
  for (const row of rows) {
    if (!map[row.user_id]) {
      map[row.user_id] = {
        user_id: row.user_id, name: row.name, email: row.email, avatar: row.avatar,
        total_cost: 0, input_cost: 0, output_cost: 0, cache_write_cost: 0, cache_read_cost: 0,
        total_tokens: 0, input_tokens: 0, output_tokens: 0,
        cache_creation_tokens: 0, cache_creation_1h_tokens: 0, cache_read_tokens: 0, api_calls: 0,
      };
    }
    const u = map[row.user_id];
    const p = getModelPrices(row.model);
    const M = 1_000_000;
    const ic = (row.input_tokens || 0) * p.inp / M;
    const oc = (row.output_tokens || 0) * p.out / M;
    const cwc = (row.cache_creation_tokens || 0) * p.cw / M;
    const cw1hc = (row.cache_creation_1h_tokens || 0) * (p.cw1h || p.cw * 1.6) / M;
    const crc = (row.cache_read_tokens || 0) * p.cr / M;
    u.input_cost += ic; u.output_cost += oc; u.cache_write_cost += cwc + cw1hc; u.cache_read_cost += crc;
    u.total_cost += ic + oc + cwc + cw1hc + crc;
    u.total_tokens += (row.total_tokens || 0);
    u.input_tokens += (row.input_tokens || 0);
    u.output_tokens += (row.output_tokens || 0);
    u.cache_creation_tokens += (row.cache_creation_tokens || 0);
    u.cache_creation_1h_tokens += (row.cache_creation_1h_tokens || 0);
    u.cache_read_tokens += (row.cache_read_tokens || 0);
    u.api_calls += (row.api_calls || 0);
  }
  return Object.values(map).sort((a, b) => b.total_cost - a.total_cost);
}


// Per-device coalesce: minute_reports (v1.2.0+) for updated devices, hourly_reports for legacy.
// Prevents legacy-client devices from vanishing when only some team devices have upgraded.
// minuteEnd/slotEnd: null means open-ended (no upper bound).
function coalesceUsageRows(db, teamId, minuteStart, minuteEnd, slotStart, slotEnd) {
  const acct = teamAcct(db, teamId);
  const minEndClause = minuteEnd ? 'AND mr.minute_slot < ?' : '';
  const hrEndClause  = slotEnd   ? 'AND hr.hour_slot < ?'  : '';
  const checkArgs = [teamId, minuteStart, ...(minuteEnd ? [minuteEnd] : []), acct];
  const minuteDevices = db.prepare(`
    SELECT DISTINCT mr.device_id FROM minute_reports mr
    JOIN devices d ON mr.device_id = d.id
    JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
    WHERE d.is_active = 1 AND mr.minute_slot >= ? ${minEndClause}
      AND ${inTeamAccount('d.id', 'mr.minute_slot')}
  `).all(...checkArgs).map(r => r.device_id);

  if (minuteDevices.length === 0) {
    const args = [teamId, slotStart, ...(slotEnd ? [slotEnd] : []), acct];
    return db.prepare(`
      SELECT u.id as user_id, u.name, u.email, u.avatar, hr.model,
        SUM(hr.input_tokens) as input_tokens, SUM(hr.output_tokens) as output_tokens,
        SUM(hr.cache_creation_tokens) as cache_creation_tokens,
        SUM(hr.cache_creation_1h_tokens) as cache_creation_1h_tokens,
        SUM(hr.cache_read_tokens) as cache_read_tokens,
        SUM(hr.total_tokens) as total_tokens, SUM(hr.api_calls) as api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      JOIN users u ON d.user_id = u.id
      JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
      WHERE d.is_active = 1 AND hr.hour_slot >= ? ${hrEndClause}
        AND ${inTeamAccount('d.id', 'hr.hour_slot')}
      GROUP BY u.id, hr.model ORDER BY total_tokens DESC
    `).all(...args);
  }

  const ph = minuteDevices.map(() => '?').join(',');
  const args = [
    ...minuteDevices, minuteStart, ...(minuteEnd ? [minuteEnd] : []),
    teamId, ...minuteDevices, slotStart, ...(slotEnd ? [slotEnd] : []), acct,
  ];
  return db.prepare(`
    SELECT u.id as user_id, u.name, u.email, u.avatar, src.model,
      SUM(src.input_tokens) as input_tokens, SUM(src.output_tokens) as output_tokens,
      SUM(src.cache_creation_tokens) as cache_creation_tokens,
      SUM(src.cache_creation_1h_tokens) as cache_creation_1h_tokens,
      SUM(src.cache_read_tokens) as cache_read_tokens,
      SUM(src.total_tokens) as total_tokens, SUM(src.api_calls) as api_calls
    FROM (
      SELECT mr.device_id, mr.model,
        mr.input_tokens, mr.output_tokens, mr.cache_creation_tokens,
        mr.cache_creation_1h_tokens, mr.cache_read_tokens, mr.total_tokens, mr.api_calls
      FROM minute_reports mr
      WHERE mr.device_id IN (${ph}) AND mr.minute_slot >= ? ${minEndClause}
        AND ${inTeamAccount('mr.device_id', 'mr.minute_slot')}
      UNION ALL
      SELECT hr.device_id, hr.model,
        hr.input_tokens, hr.output_tokens, hr.cache_creation_tokens,
        hr.cache_creation_1h_tokens, hr.cache_read_tokens, hr.total_tokens, hr.api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
      WHERE d.is_active = 1 AND hr.device_id NOT IN (${ph})
        AND hr.hour_slot >= ? ${hrEndClause}
        AND ${inTeamAccount('d.id', 'hr.hour_slot')}
    ) src
    JOIN devices d ON src.device_id = d.id
    JOIN users u ON d.user_id = u.id
    GROUP BY u.id, src.model ORDER BY SUM(src.total_tokens) DESC
  `).all(...args);
}

// Like coalesceUsageRows but returns per-user totals (no model column) for window endpoints.
function coalesceWindowTotals(db, teamId, start, slotStart) {
  const acct = teamAcct(db, teamId);
  const minuteDevices = db.prepare(`
    SELECT DISTINCT mr.device_id FROM minute_reports mr
    JOIN devices d ON mr.device_id = d.id
    JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
    WHERE d.is_active = 1 AND mr.minute_slot >= ?
      AND ${inTeamAccount('d.id', 'mr.minute_slot')}
  `).all(teamId, start, acct).map(r => r.device_id);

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
      JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
      WHERE d.is_active = 1 AND hr.hour_slot >= ?
        AND ${inTeamAccount('d.id', 'hr.hour_slot')}
      GROUP BY u.id ORDER BY total_tokens DESC
    `).all(teamId, slotStart, acct);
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
        AND ${inTeamAccount('mr.device_id', 'mr.minute_slot')}
      UNION ALL
      SELECT hr.device_id, hr.total_tokens, hr.input_tokens, hr.output_tokens,
        hr.cache_creation_tokens, hr.cache_creation_1h_tokens, hr.cache_read_tokens, hr.api_calls
      FROM hourly_reports hr
      JOIN devices d ON hr.device_id = d.id
      JOIN team_members tm ON tm.user_id = d.user_id AND tm.team_id = ?
      WHERE d.is_active = 1 AND hr.device_id NOT IN (${ph}) AND hr.hour_slot >= ?
        AND ${inTeamAccount('d.id', 'hr.hour_slot')}
    ) src
    JOIN devices d ON src.device_id = d.id
    JOIN users u ON d.user_id = u.id
    GROUP BY u.id ORDER BY total_tokens DESC
  `).all(...minuteDevices, start, teamId, ...minuteDevices, slotStart, acct);
}

// GET /api/teams/:id/limits-usage — rate limit snapshot + per-user leaderboard for current session & week
router.get('/:id/limits-usage', requireTeamMember, (req, res) => {
  const db = getDb();
  const team = db.prepare('SELECT id, name, session_limit_tokens, weekly_limit_tokens FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Not found' });

  // Latest rate limit snapshot from any team member's device
  const rateLimits = db.prepare(`
    SELECT rls.session_resets_at, rls.session_utilization, rls.weekly_resets_at, rls.weekly_utilization, rls.fetched_at
    FROM rate_limit_snapshots rls
    JOIN devices d ON rls.device_id = d.id
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    WHERE d.is_active = 1 AND ${currentlyOnTeamAccount('d.id')}
    ORDER BY rls.fetched_at DESC
    LIMIT 1
  `).get(req.params.id, teamAcct(db, req.params.id));

  const sessionOffset = Math.max(0, parseInt(req.query.session_offset, 10) || 0);
  const weeklyOffset  = Math.max(0, parseInt(req.query.weekly_offset,  10) || 0);
  let sessionUsers = [], weeklyUsers = [], sessionStart = null, weeklyStart = null, periodEnd = null, weeklyEnd = null;

  if (rateLimits && rateLimits.session_resets_at) {
    const baseReset    = new Date(rateLimits.session_resets_at);
    const sessionEndDt = new Date(baseReset.getTime() - 5 * 60 * 60 * 1000 * sessionOffset);
    periodEnd    = sessionEndDt.toISOString();
    sessionStart = new Date(sessionEndDt.getTime() - 5 * 60 * 60 * 1000).toISOString();
    const sessionStartFmt = sessionStart.replace('T', ' ').slice(0, 16);
    const sessionEndFmt   = periodEnd.replace('T', ' ').slice(0, 16);
    const slotStart = sessionStart.slice(0, 13).replace('T', ' ') + ':00';
    sessionUsers = aggregateCosts(
      coalesceUsageRows(db, req.params.id, sessionStartFmt, sessionEndFmt, slotStart, sessionEndFmt)
    );
  }

  if (rateLimits && rateLimits.weekly_resets_at) {
    const baseWeekly  = new Date(rateLimits.weekly_resets_at);
    const weeklyEndDt = weeklyOffset > 0 ? new Date(baseWeekly.getTime() - 7 * 24 * 60 * 60 * 1000 * weeklyOffset) : null;
    weeklyEnd    = weeklyEndDt ? weeklyEndDt.toISOString() : null;
    weeklyStart  = new Date(baseWeekly.getTime() - 7 * 24 * 60 * 60 * 1000 * (weeklyOffset + 1)).toISOString();
    const weeklyStartFmt = weeklyStart.replace('T', ' ').slice(0, 16);
    const weeklyEndFmt   = weeklyEnd ? weeklyEnd.replace('T', ' ').slice(0, 16) : null;
    const weeklySlotStart = weeklyStartFmt.slice(0, 13) + ':00';
    const weeklySlotEnd   = weeklyEndFmt ? weeklyEndFmt.slice(0, 13) + ':00' : null;
    weeklyUsers = aggregateCosts(
      coalesceUsageRows(db, req.params.id, weeklyStartFmt, weeklyEndFmt, weeklySlotStart, weeklySlotEnd)
    );
  }

  res.json({ team, rate_limits: rateLimits || null, period_users: sessionUsers, weekly_users: weeklyUsers, period_start: sessionStart, weekly_start: weeklyStart, period_end: periodEnd, weekly_end: weeklyEnd });
});

// GET /api/teams/:id/sessions — list detected 5-hour session windows for this team
// Merges all members' usage_periods, detects shared account windows by finding
// overlapping/consecutive windows and re-detecting boundaries server-side
router.get('/:id/sessions', requireTeamMember, (req, res) => {
  const db = getDb();
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
  const team = db.prepare('SELECT id, name, session_limit_tokens, weekly_limit_tokens FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Not found' });

  // Get all per-user window data for this team's members
  const rawWindows = db.prepare(`
    SELECT
      sw.window_start, sw.window_end,
      u.id as user_id, u.name, u.email, u.avatar,
      SUM(sw.total_tokens) as total_tokens,
      SUM(sw.input_tokens) as input_tokens,
      SUM(sw.output_tokens) as output_tokens,
      SUM(sw.cache_creation_tokens) as cache_creation_tokens,
      SUM(sw.cache_creation_1h_tokens) as cache_creation_1h_tokens,
      SUM(sw.cache_read_tokens) as cache_read_tokens,
      SUM(sw.api_calls) as api_calls
    FROM usage_periods sw
    JOIN devices d ON sw.device_id = d.id
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    WHERE d.is_active = 1 AND ${inTeamAccount('d.id', isoSlot('sw.window_start'))}
    GROUP BY sw.window_start, u.id
    ORDER BY sw.window_start DESC
  `).all(req.params.id, teamAcct(db, req.params.id));

  // Merge individual device windows into shared account session windows:
  // Two windows overlap (are in the same shared session) when one window_start
  // falls before another's window_end. We group by window_start proximity.
  const WINDOW_MS = 5 * 60 * 60 * 1000;
  const sharedPeriods = [];
  const sorted = rawWindows.slice().sort((a, b) => a.window_start.localeCompare(b.window_start));

  let periodStart = null, periodEndMs = 0, currentPeriod = null;
  for (const row of sorted) {
    const startMs = new Date(row.window_start).getTime();
    if (!currentPeriod || startMs >= periodEndMs) {
      // New shared usage period
      periodStart = row.window_start;
      periodEndMs = startMs + WINDOW_MS;
      currentPeriod = {
        period_start: periodStart,
        period_end: new Date(periodEndMs).toISOString(),
        total_tokens: 0, api_calls: 0,
        users: {},
      };
      sharedPeriods.push(currentPeriod);
    } else {
      // Extend period end if this user's window reaches further
      const rowEndMs = new Date(row.window_end).getTime();
      if (rowEndMs > periodEndMs) {
        periodEndMs = rowEndMs;
        currentPeriod.period_end = row.window_end;
      }
    }
    currentPeriod.total_tokens += row.total_tokens || 0;
    currentPeriod.api_calls += row.api_calls || 0;
    const uid = row.user_id;
    if (!currentPeriod.users[uid]) {
      currentPeriod.users[uid] = { user_id: uid, name: row.name, email: row.email, avatar: row.avatar, total_tokens: 0, api_calls: 0 };
    }
    currentPeriod.users[uid].total_tokens += row.total_tokens || 0;
    currentPeriod.users[uid].api_calls += row.api_calls || 0;
  }

  // Format and slice
  const periods = sharedPeriods.reverse().slice(0, limit).map(s => ({
    ...s,
    users: Object.values(s.users).sort((a, b) => b.total_tokens - a.total_tokens),
  }));

  res.json({ team, periods });
});

// POST /api/teams/:id/sync — trigger rescan on all active team member devices
router.post('/:id/sync', requireTeamMember, (req, res) => {
  const { notifyDevice } = require('./commands');
  const db = getDb();
  const member = db.prepare('SELECT id FROM team_members WHERE team_id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!member && !req.user.is_admin) return res.status(403).json({ error: 'Forbidden' });

  const devices = db.prepare(`
    SELECT d.id FROM devices d
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    WHERE d.is_active = 1
  `).all(req.params.id);

  const insert = db.prepare('INSERT INTO commands (device_id, type) VALUES (?, ?)');
  db.transaction((devs) => { for (const d of devs) insert.run(d.id, 'rescan'); })(devices);
  for (const d of devices) notifyDevice(d.id);
  res.json({ ok: true, queued: devices.length });
});

// POST /api/teams/:id/notify — super admin only
router.post('/:id/notify', requireAdmin, (req, res) => {
  const { title, body } = req.body;
  if (!title || !body) return res.status(400).json({ error: 'title and body required' });

  const db = getDb();
  const devices = db.prepare(`
    SELECT d.id FROM devices d
    JOIN users u ON d.user_id = u.id
    JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
    WHERE d.is_active = 1
  `).all(req.params.id);

  const insert = db.prepare('INSERT INTO commands (device_id, type, payload) VALUES (?, ?, ?)');
  const payload = JSON.stringify({ title, body, sender: req.user.name || req.user.email });
  db.transaction((devs) => {
    for (const d of devs) insert.run(d.id, 'notification', payload);
  })(devices);

  res.json({ ok: true, sent: devices.length });
});

/* DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues).
// POST /api/teams/:id/update-clients — queue client update for all team devices not on target version
router.post('/:id/update-clients', requireTeamAdmin, (req, res) => {
  const { notifyDevice } = require('./commands');
  const db = getDb();
  const { version } = req.body || {};
  if (version != null && !isValidVersion(version)) return res.status(400).json({ error: 'Invalid version' });
  const devices = version
    ? db.prepare(`
        SELECT d.id FROM devices d
        JOIN users u ON d.user_id = u.id
        JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
        WHERE d.is_active = 1 AND (d.client_version IS NULL OR d.client_version != ?)
      `).all(req.params.id, version)
    : db.prepare(`
        SELECT d.id FROM devices d
        JOIN users u ON d.user_id = u.id
        JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = ?
        WHERE d.is_active = 1
      `).all(req.params.id);
  const payload = version ? JSON.stringify({ version }) : null;
  const insert = db.prepare('INSERT INTO commands (device_id, type, payload) VALUES (?, ?, ?)');
  db.transaction((devs) => { for (const d of devs) insert.run(d.id, 'update_client', payload); })(devices);
  for (const d of devices) notifyDevice(d.id);
  res.json({ ok: true, queued: devices.length });
});
*/

module.exports = router;

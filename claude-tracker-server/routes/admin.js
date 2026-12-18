'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireSuperAdmin, requireAuth } = require('../middleware/auth');
const { notifyDevice } = require('./commands');

const router = express.Router();

// GET /api/admin/users — rich per-user overview (super admin only)
router.get('/users', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const users = db.prepare(`
    SELECT u.id, u.email, u.name, u.avatar, u.is_admin, u.created_at,
      u.claude_org_name, u.claude_org_uuid, u.claude_account_uuid,
      u.claude_account_name, u.claude_account_email,
      (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.is_active = 1) AS device_count,
      (SELECT MAX(d.last_seen) FROM devices d WHERE d.user_id = u.id AND d.is_active = 1) AS last_seen,
      (SELECT COUNT(*) FROM team_members tm WHERE tm.user_id = u.id) AS team_count,
      (SELECT IFNULL(SUM(ur.total_tokens), 0) FROM usage_reports ur JOIN devices d ON ur.device_id = d.id WHERE d.user_id = u.id AND d.is_active = 1) AS total_tokens,
      (SELECT COUNT(*) FROM sessions s JOIN devices d ON s.device_id = d.id WHERE d.user_id = u.id AND d.is_active = 1) AS session_count
    FROM users u
    ORDER BY last_seen IS NULL, last_seen DESC
  `).all();

  // Teams per user
  const teamRows = db.prepare(`
    SELECT tm.user_id, t.id, t.name, tm.role
    FROM team_members tm JOIN teams t ON t.id = tm.team_id
  `).all();
  const teamsByUser = {};
  for (const r of teamRows) {
    if (!teamsByUser[r.user_id]) teamsByUser[r.user_id] = [];
    teamsByUser[r.user_id].push({ id: r.id, name: r.name, role: r.role });
  }

  // Platform / client version from each user's most-recently-seen device
  const devMeta = db.prepare(`
    SELECT id, user_id, platform, client_version, hostname, last_seen
    FROM devices WHERE is_active = 1
  `).all();
  const platByUser = {};
  for (const d of devMeta) {
    const cur = platByUser[d.user_id];
    if (!cur || (d.last_seen || '') > (cur.last_seen || '')) platByUser[d.user_id] = d;
  }

  // Outcome of the most recent update_client command per device (last attempt only)
  const updateRows = db.prepare(`
    SELECT device_id, result, result_message, result_at, created_at
    FROM commands
    WHERE type = 'update_client'
    ORDER BY created_at DESC
  `).all();
  const updateByDevice = {};
  for (const r of updateRows) {
    if (!updateByDevice[r.device_id]) updateByDevice[r.device_id] = r;
  }

  for (const u of users) {
    u.teams = teamsByUser[u.id] || [];
    const pm = platByUser[u.id];
    u.platform = pm ? pm.platform : null;
    u.client_version = pm ? pm.client_version : null;
    u.hostname = pm ? pm.hostname : null;
    const upd = pm ? updateByDevice[pm.id] : null;
    u.last_update = upd ? {
      result: upd.result || 'pending', // pending = command delivered but no ack yet (still running, or process died mid-update)
      message: upd.result_message,
      at: upd.result_at,
      requested_at: upd.created_at,
    } : null;
  }
  res.json(users);
});

// GET /api/admin/devices — per-device fetch activity across all users (super admin only)
router.get('/devices', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      d.id, d.device_name, d.hostname, d.platform, d.client_version,
      d.machine_id, d.last_seen, d.created_at, d.is_active,
      u.id AS user_id, u.name, u.email, u.avatar,
      (SELECT MAX(ur.date) FROM usage_reports ur WHERE ur.device_id = d.id) AS last_usage_date,
      (SELECT MAX(ur.reported_at) FROM usage_reports ur WHERE ur.device_id = d.id) AS last_report_at,
      (SELECT MAX(s.last) FROM sessions s WHERE s.device_id = d.id) AS last_session_at,
      (SELECT COUNT(*) FROM sessions s WHERE s.device_id = d.id) AS session_count,
      (SELECT IFNULL(SUM(ur.total_tokens), 0) FROM usage_reports ur WHERE ur.device_id = d.id) AS total_tokens,
      rls.fetched_at AS rl_fetched_at,
      rls.session_utilization, rls.session_resets_at,
      rls.weekly_utilization, rls.weekly_resets_at
    FROM devices d
    JOIN users u ON d.user_id = u.id
    LEFT JOIN rate_limit_snapshots rls ON rls.device_id = d.id
    WHERE d.is_active = 1
    ORDER BY d.last_seen IS NULL, d.last_seen DESC
  `).all();

  let latestClientVersion = null;
  try { latestClientVersion = require('../../package.json').version; } catch (_) {}

  const updateRows = db.prepare(`
    SELECT device_id, result, result_message, result_at, created_at
    FROM commands WHERE type = 'update_client'
    ORDER BY created_at DESC
  `).all();
  const updateByDevice = {};
  for (const r of updateRows) {
    if (!updateByDevice[r.device_id]) updateByDevice[r.device_id] = r;
  }
  for (const d of rows) {
    const upd = updateByDevice[d.id];
    d.last_update = upd ? {
      result: upd.result || 'pending',
      message: upd.result_message,
      at: upd.result_at,
      requested_at: upd.created_at,
    } : null;
  }

  res.json({ devices: rows, latest_client_version: latestClientVersion });
});

/* DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues).
// POST /api/admin/update-clients — queue update_client for every active device not
// already on the latest published version (super admin only). Body: {} for all
// outdated devices, or { device_ids: [...] } to target specific ones regardless
// of their current version (re-push after a failure).
router.post('/update-clients', requireSuperAdmin, (req, res) => {
  const db = getDb();
  let latestClientVersion = null;
  try { latestClientVersion = require('../../package.json').version; } catch (_) {}

  const { device_ids } = req.body || {};
  let targets;
  if (Array.isArray(device_ids) && device_ids.length) {
    const placeholders = device_ids.map(() => '?').join(',');
    targets = db.prepare(`SELECT id FROM devices WHERE id IN (${placeholders}) AND is_active = 1`).all(...device_ids);
  } else {
    targets = db.prepare(
      `SELECT id FROM devices WHERE is_active = 1 AND (client_version IS NULL OR client_version != ?)`
    ).all(latestClientVersion);
  }

  const insert = db.prepare(`INSERT INTO commands (device_id, type) VALUES (?, 'update_client')`);
  db.transaction(devs => { for (const d of devs) insert.run(d.id); })(targets);
  for (const d of targets) notifyDevice(d.id);
  res.json({ ok: true, queued: targets.length, target_version: latestClientVersion });
});

// GET /api/admin/update-history — full log of update_client commands with device/user context
router.get('/update-history', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
  const rows = db.prepare(`
    SELECT c.id, c.device_id, c.result, c.result_message, c.result_at, c.created_at, c.delivered_at,
      d.hostname, d.platform, d.client_version,
      u.email, u.name
    FROM commands c
    JOIN devices d ON d.id = c.device_id
    JOIN users u ON u.id = d.user_id
    WHERE c.type = 'update_client'
    ORDER BY c.created_at DESC
    LIMIT ?
  `).all(limit);
  res.json(rows);
});
*/

// GET /api/admin/users/search?q= — find users by email/name (for adding to teams)
router.get('/users/search', requireAuth, (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json([]);
  const db = getDb();
  const users = db.prepare(`
    SELECT id, name, email, avatar
    FROM users
    WHERE lower(email) LIKE ? OR lower(name) LIKE ?
    LIMIT 10
  `).all(`%${q}%`, `%${q}%`);
  res.json(users);
});

// POST /api/admin/notify-users — send desktop notification to specific users' devices (super admin)
router.post('/notify-users', requireSuperAdmin, (req, res) => {
  const { user_ids, title, body } = req.body;
  if (!Array.isArray(user_ids) || !user_ids.length) return res.status(400).json({ error: 'user_ids required' });
  if (!title || !body) return res.status(400).json({ error: 'title and body required' });
  const db = getDb();
  const placeholders = user_ids.map(() => '?').join(',');
  const devices = db.prepare(
    `SELECT id FROM devices WHERE user_id IN (${placeholders}) AND is_active = 1`
  ).all(...user_ids);
  const insert = db.prepare('INSERT INTO commands (device_id, type, payload) VALUES (?, ?, ?)');
  const payload = JSON.stringify({ title, body, sender: req.user.name || req.user.email });
  db.transaction(devs => { for (const d of devs) insert.run(d.id, 'notification', payload); })(devices);
  for (const d of devices) notifyDevice(d.id);
  res.json({ ok: true, sent: devices.length });
});

// ── Account periods (which Claude account each device was on, and when) ─────
// Team usage is attributed by these periods (see routes/teams.js inTeamAccount),
// so these endpoints let a super admin correct history after an account switch.
const SLOT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

// GET /api/admin/account-periods — users with periods; people in 2+ account teams first
// GET /api/admin/account-periods?user_id=N — that user's devices, periods, team joins
router.get('/account-periods', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const accounts = db.prepare(`
    SELECT claude_account_uuid AS account_uuid, claude_account_name AS account_name, name AS team_name
    FROM teams WHERE claude_account_uuid IS NOT NULL ORDER BY name
  `).all();
  const userId = parseInt(req.query.user_id, 10);
  if (!userId) {
    const users = db.prepare(`
      SELECT u.id, u.name, u.email, u.avatar, u.claude_account_name,
        (SELECT COUNT(*) FROM team_members tm JOIN teams t ON t.id = tm.team_id
          WHERE tm.user_id = u.id AND t.claude_account_uuid IS NOT NULL) AS account_team_count,
        (SELECT COUNT(DISTINCT p.account_uuid) FROM device_account_periods p
          JOIN devices d ON d.id = p.device_id WHERE d.user_id = u.id) AS period_account_count
      FROM users u
      WHERE EXISTS (SELECT 1 FROM devices d WHERE d.user_id = u.id)
      ORDER BY (account_team_count > 1 OR period_account_count > 1) DESC, u.name
    `).all();
    return res.json({ users, accounts });
  }
  const user = db.prepare('SELECT id, name, email, avatar, claude_account_uuid, claude_account_name FROM users WHERE id = ?').get(userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const devices = db.prepare(`
    SELECT d.id, d.device_name, d.hostname, d.is_active, d.last_seen,
      (SELECT MIN(hour_slot) FROM hourly_reports WHERE device_id = d.id) AS first_usage,
      (SELECT MAX(hour_slot) FROM hourly_reports WHERE device_id = d.id) AS last_usage
    FROM devices d WHERE d.user_id = ? ORDER BY d.is_active DESC, d.last_seen DESC
  `).all(userId);
  const periodsStmt = db.prepare(`
    SELECT id, account_uuid, account_name, started_at, ended_at, source
    FROM device_account_periods WHERE device_id = ? ORDER BY started_at, id
  `);
  for (const d of devices) d.periods = periodsStmt.all(d.id);
  const joins = db.prepare(`
    SELECT t.id AS team_id, t.name AS team_name, t.claude_account_uuid AS account_uuid, tm.added_at
    FROM team_members tm JOIN teams t ON t.id = tm.team_id
    WHERE tm.user_id = ? ORDER BY tm.added_at
  `).all(userId);
  res.json({ user, devices, joins, accounts });
});

// PUT /api/admin/devices/:id/account-periods — replace a device's whole period list.
// Body: { periods: [{ account_uuid, started_at, ended_at|null }] }, times 'YYYY-MM-DD HH:MM' UTC.
// The first period may start at '0000-01-01 00:00' (= all earlier history).
router.put('/devices/:id/account-periods', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const deviceId = parseInt(req.params.id, 10);
  if (!db.prepare('SELECT 1 FROM devices WHERE id = ?').get(deviceId)) return res.status(404).json({ error: 'Device not found' });
  const periods = req.body && req.body.periods;
  if (!Array.isArray(periods)) return res.status(400).json({ error: 'periods must be an array' });
  // No periods = membership-only counting, i.e. the over-counting this table exists to stop.
  if (!periods.length) return res.status(400).json({ error: 'Keep at least one period' });
  const names = {};
  for (const a of db.prepare('SELECT claude_account_uuid, claude_account_name FROM teams WHERE claude_account_uuid IS NOT NULL').all()) {
    names[a.claude_account_uuid] = a.claude_account_name;
  }
  const clean = [];
  for (const [i, p] of periods.entries()) {
    const n = i + 1;
    const start = String((p && p.started_at) || '').trim();
    const end = p && p.ended_at ? String(p.ended_at).trim() : null;
    if (!p || !names.hasOwnProperty(p.account_uuid)) return res.status(400).json({ error: `Row ${n}: unknown account` });
    if (!SLOT_RE.test(start)) return res.status(400).json({ error: `Row ${n}: start must be YYYY-MM-DD HH:MM` });
    if (end !== null && !SLOT_RE.test(end)) return res.status(400).json({ error: `Row ${n}: end must be YYYY-MM-DD HH:MM or empty` });
    if (end !== null && end <= start) return res.status(400).json({ error: `Row ${n}: end must be after start` });
    clean.push({ account_uuid: p.account_uuid, account_name: names[p.account_uuid], started_at: start, ended_at: end });
  }
  clean.sort((a, b) => a.started_at.localeCompare(b.started_at));
  for (let i = 0; i < clean.length; i++) {
    const p = clean[i];
    if (p.ended_at === null && i < clean.length - 1) return res.status(400).json({ error: 'Only the latest period can be open-ended' });
    if (i > 0 && clean[i - 1].ended_at > p.started_at) {
      return res.status(400).json({ error: `Periods overlap: ${clean[i - 1].account_name} ends ${clean[i - 1].ended_at}, ${p.account_name} starts ${p.started_at}` });
    }
  }
  db.transaction(() => {
    db.prepare('DELETE FROM device_account_periods WHERE device_id = ?').run(deviceId);
    const ins = db.prepare("INSERT INTO device_account_periods (device_id, account_uuid, account_name, started_at, ended_at, source) VALUES (?, ?, ?, ?, ?, 'admin')");
    for (const p of clean) ins.run(deviceId, p.account_uuid, p.account_name, p.started_at, p.ended_at);
  })();
  res.json({ ok: true, periods: db.prepare('SELECT id, account_uuid, account_name, started_at, ended_at, source FROM device_account_periods WHERE device_id = ? ORDER BY started_at').all(deviceId) });
});

module.exports = router;

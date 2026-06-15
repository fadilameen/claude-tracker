'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireSuperAdmin, requireAuth } = require('../middleware/auth');
const { notifyDevice } = require('./commands');

const router = express.Router();

// GET /api/admin/users — all users with device count + team memberships (super admin only)
router.get('/users', requireSuperAdmin, (req, res) => {
  const db = getDb();
  const users = db.prepare(`
    SELECT u.id, u.email, u.name, u.avatar, u.is_admin, u.created_at,
      (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.is_active = 1) AS device_count,
      (SELECT COUNT(*) FROM team_members tm WHERE tm.user_id = u.id) AS team_count
    FROM users u
    ORDER BY u.created_at DESC
  `).all();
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
  res.json(rows);
});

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

module.exports = router;

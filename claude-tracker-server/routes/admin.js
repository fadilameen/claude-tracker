'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireSuperAdmin, requireAuth } = require('../middleware/auth');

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

module.exports = router;

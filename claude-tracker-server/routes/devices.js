'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { getDb } = require('../db/database');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

router.get('/', requireAuth, (req, res) => {
  const db = getDb();
  const devices = db.prepare(
    'SELECT id, device_name, hostname, platform, last_seen, is_active, created_at FROM devices WHERE user_id = ? ORDER BY created_at DESC'
  ).all(req.user.id);
  res.json(devices);
});

router.post('/', requireAuth, (req, res) => {
  const db = getDb();
  const { device_name } = req.body;
  if (!device_name) return res.status(400).json({ error: 'device_name required' });

  const apiKey = 'ct_' + uuidv4().replace(/-/g, '');
  db.prepare(
    'INSERT INTO devices (user_id, device_name, api_key) VALUES (?, ?, ?)'
  ).run(req.user.id, device_name, apiKey);

  res.json({ device_name, api_key: apiKey });
});

router.delete('/:id', requireAuth, (req, res) => {
  const db = getDb();
  const result = db.prepare(
    'UPDATE devices SET is_active = 0 WHERE id = ? AND user_id = ?'
  ).run(req.params.id, req.user.id);

  if (result.changes === 0) return res.status(404).json({ error: 'Device not found' });
  res.json({ ok: true });
});

// POST /api/devices/request-setup — no auth, CLI calls this to get a setup URL
router.post('/request-setup', (req, res) => {
  const { hostname, device_name, machine_id } = req.body;
  if (!device_name) return res.status(400).json({ error: 'device_name required' });

  const db = getDb();
  const code = crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  db.prepare('INSERT INTO setup_requests (code, hostname, device_name, machine_id, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(code, hostname || '', device_name, machine_id || null, expiresAt);

  const baseUrl = process.env.BASE_URL || 'https://tracker.clawodoo.com';
  res.json({ code, url: `${baseUrl}/setup/${code}` });
});

// GET /api/devices/setup-status/:code — CLI polls this
router.get('/setup-status/:code', (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT approved_at, api_key, expires_at FROM setup_requests WHERE code = ?').get(req.params.code);
  if (!row) return res.status(404).json({ error: 'Invalid code' });
  if (new Date(row.expires_at) < new Date()) return res.status(410).json({ error: 'Expired' });
  if (row.approved_at) return res.json({ approved: true, api_key: row.api_key });
  res.json({ approved: false });
});

module.exports = router;

'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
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

module.exports = router;

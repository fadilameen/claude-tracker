'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireDeviceAuth } = require('../middleware/device-auth');

const router = express.Router();

// GET /api/commands — device polls for pending commands, marks delivered
router.get('/', requireDeviceAuth, (req, res) => {
  const db = getDb();
  const device = req.device;

  const pending = db.prepare(
    'SELECT id, type, payload FROM commands WHERE device_id = ? AND delivered_at IS NULL ORDER BY created_at ASC'
  ).all(device.id);

  if (pending.length) {
    const ids = pending.map(c => c.id);
    db.prepare(
      `UPDATE commands SET delivered_at = CURRENT_TIMESTAMP WHERE id IN (${ids.map(() => '?').join(',')})`
    ).run(...ids);
  }

  res.json(pending.map(c => ({
    type: c.type,
    payload: c.payload ? JSON.parse(c.payload) : null,
  })));
});

// POST /api/commands/sync-mine — enqueue rescan for current user's devices (any authed user)
router.post('/sync-mine', requireAuth, (req, res) => {
  const db = getDb();
  const devices = db.prepare('SELECT id FROM devices WHERE user_id = ? AND is_active = 1').all(req.user.id);
  const insert = db.prepare('INSERT INTO commands (device_id, type) VALUES (?, ?)');
  db.transaction((devs) => { for (const d of devs) insert.run(d.id, 'rescan'); })(devices);
  res.json({ ok: true, queued: devices.length });
});

// POST /api/admin/update-all — enqueue rescan for every active device
router.post('/update-all', requireAdmin, (req, res) => {
  const db = getDb();
  const devices = db.prepare('SELECT id FROM devices WHERE is_active = 1').all();

  const insert = db.prepare('INSERT INTO commands (device_id, type) VALUES (?, ?)');
  const insertAll = db.transaction((devs) => {
    for (const d of devs) insert.run(d.id, 'rescan');
  });
  insertAll(devices);

  res.json({ ok: true, sent: devices.length });
});

// POST /api/admin/broadcast — enqueue notification for every active device
router.post('/broadcast', requireAdmin, (req, res) => {
  const { title, body } = req.body;
  if (!title || !body) return res.status(400).json({ error: 'title and body required' });

  const db = getDb();
  const devices = db.prepare('SELECT id FROM devices WHERE is_active = 1').all();

  const insert = db.prepare('INSERT INTO commands (device_id, type, payload) VALUES (?, ?, ?)');
  const insertAll = db.transaction((devs) => {
    const payload = JSON.stringify({ title, body });
    for (const d of devs) insert.run(d.id, 'notification', payload);
  });
  insertAll(devices);

  res.json({ ok: true, sent: devices.length });
});

module.exports = router;

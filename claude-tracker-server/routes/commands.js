'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireDeviceAuth } = require('../middleware/device-auth');
// const { isValidVersion } = require('../lib/semver'); // DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues).

const router = express.Router();

// In-memory long-poll waiters: Map<deviceId, Set<resolve>>
const deviceWaiters = new Map();

function waitForCommand(deviceId, timeoutMs) {
  return new Promise(resolve => {
    if (!deviceWaiters.has(deviceId)) deviceWaiters.set(deviceId, new Set());
    const resolvers = deviceWaiters.get(deviceId);
    const done = () => {
      resolvers.delete(done);
      if (!resolvers.size) deviceWaiters.delete(deviceId);
      resolve();
    };
    resolvers.add(done);
    setTimeout(done, timeoutMs);
  });
}

function notifyDevice(deviceId) {
  const resolvers = deviceWaiters.get(deviceId);
  if (resolvers && resolvers.size) {
    for (const r of resolvers) r();
  }
}

let pendingStmt = null;
function getPending(db, deviceId) {
  if (!pendingStmt) {
    pendingStmt = db.prepare(
      'SELECT id, type, payload FROM commands WHERE device_id = ? AND delivered_at IS NULL ORDER BY created_at ASC'
    );
  }
  return pendingStmt.all(deviceId);
}

function markDelivered(db, pending) {
  if (!pending.length) return;
  const ids = pending.map(c => c.id);
  db.prepare(
    `UPDATE commands SET delivered_at = CURRENT_TIMESTAMP WHERE id IN (${ids.map(() => '?').join(',')})`
  ).run(...ids);
}

// GET /api/commands — long-poll: blocks up to 29s waiting for a command
router.get('/', requireDeviceAuth, async (req, res) => {
  const db = getDb();
  const deviceId = req.device.id;

  // Self-heal: if this user's Claude profile hasn't been captured yet, ask the
  // client to rescan (which re-sends the oauth profile). 30-min cooldown so it
  // can't spam, and it stops automatically once the profile is stored.
  try {
    const u = db.prepare('SELECT u.claude_account_uuid FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ?').get(deviceId);
    if (u && !u.claude_account_uuid) {
      const recent = db.prepare("SELECT 1 FROM commands WHERE device_id = ? AND type = 'rescan' AND created_at > datetime('now', '-30 minutes') LIMIT 1").get(deviceId);
      if (!recent) db.prepare("INSERT INTO commands (device_id, type) VALUES (?, 'rescan')").run(deviceId);
    }
  } catch (_) {}

  let pending = getPending(db, deviceId);

  if (!pending.length) {
    await waitForCommand(deviceId, 29000);
    pending = getPending(db, deviceId);
  }

  // DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues). Never hand a queued update_client to a device.
  pending = pending.filter(c => c.type !== 'update_client');
  markDelivered(db, pending);
  res.json(pending.map(c => ({ id: c.id, type: c.type, payload: c.payload ? JSON.parse(c.payload) : null })));
});

// POST /api/commands/:id/result — client reports back whether a command actually succeeded
router.post('/:id/result', requireDeviceAuth, (req, res) => {
  const db = getDb();
  const commandId = parseInt(req.params.id, 10);
  const { result, message } = req.body;
  if (!['success', 'error'].includes(result)) return res.status(400).json({ error: 'result must be success or error' });
  const info = db.prepare(
    'UPDATE commands SET result = ?, result_message = ?, result_at = CURRENT_TIMESTAMP WHERE id = ? AND device_id = ?'
  ).run(result, (message || '').slice(0, 2000), commandId, req.device.id);
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// POST /api/commands/sync-mine — enqueue rescan for current user's devices + wake long-poll
router.post('/sync-mine', requireAuth, (req, res) => {
  const db = getDb();
  const devices = db.prepare('SELECT id FROM devices WHERE user_id = ? AND is_active = 1').all(req.user.id);
  const insert = db.prepare('INSERT INTO commands (device_id, type) VALUES (?, ?)');
  db.transaction((devs) => { for (const d of devs) insert.run(d.id, 'rescan'); })(devices);
  for (const d of devices) notifyDevice(d.id);
  res.json({ ok: true, queued: devices.length });
});

// POST /api/admin/update-all — enqueue rescan for every active device
router.post('/update-all', requireAdmin, (req, res) => {
  const db = getDb();
  const devices = db.prepare('SELECT id FROM devices WHERE is_active = 1').all();
  const insert = db.prepare('INSERT INTO commands (device_id, type) VALUES (?, ?)');
  db.transaction((devs) => { for (const d of devs) insert.run(d.id, 'rescan'); })(devices);
  for (const d of devices) notifyDevice(d.id);
  res.json({ ok: true, sent: devices.length });
});

// POST /api/admin/broadcast — enqueue notification for every active device
router.post('/broadcast', requireAdmin, (req, res) => {
  const { title, body } = req.body;
  if (!title || !body) return res.status(400).json({ error: 'title and body required' });

  const db = getDb();
  const devices = db.prepare('SELECT id FROM devices WHERE is_active = 1').all();
  const insert = db.prepare('INSERT INTO commands (device_id, type, payload) VALUES (?, ?, ?)');
  db.transaction((devs) => {
    const payload = JSON.stringify({ title, body });
    for (const d of devs) insert.run(d.id, 'notification', payload);
  })(devices);
  for (const d of devices) notifyDevice(d.id);
  res.json({ ok: true, sent: devices.length });
});

/* DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues).
// POST /api/commands/update-client/:deviceId — queue update for one device (team admin or super admin)
router.post('/update-client/:deviceId', requireAuth, (req, res) => {
  const db = getDb();
  const deviceId = parseInt(req.params.deviceId, 10);
  if (!req.user.is_admin) {
    const allowed = db.prepare(`
      SELECT 1 FROM devices d
      JOIN team_members tm ON tm.user_id = d.user_id
      JOIN team_members tma ON tma.team_id = tm.team_id AND tma.user_id = ? AND tma.role = 'admin'
      WHERE d.id = ? AND d.is_active = 1 LIMIT 1
    `).get(req.user.id, deviceId);
    if (!allowed) return res.status(403).json({ error: 'Forbidden' });
  }
  const { version } = req.body || {};
  if (version != null && !isValidVersion(version)) return res.status(400).json({ error: 'Invalid version' });
  const payload = version ? JSON.stringify({ version }) : null;
  db.prepare('INSERT INTO commands (device_id, type, payload) VALUES (?, ?, ?)').run(deviceId, 'update_client', payload);
  notifyDevice(deviceId);
  res.json({ ok: true });
});
*/

module.exports = router;
module.exports.notifyDevice = notifyDevice;

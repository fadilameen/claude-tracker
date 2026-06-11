'use strict';

const { getDb } = require('../db/database');

function requireDeviceAuth(req, res, next) {
  const apiKey = (req.body && req.body.api_key) || req.headers['x-api-key'] || req.query.api_key;
  if (!apiKey) return res.status(401).json({ error: 'Missing api_key' });

  const db = getDb();
  const device = db.prepare(
    'SELECT d.*, u.id as user_id FROM devices d JOIN users u ON d.user_id = u.id WHERE d.api_key = ? AND d.is_active = 1'
  ).get(apiKey);

  if (!device) return res.status(401).json({ error: 'Invalid or inactive API key' });

  req.device = device;
  next();
}

module.exports = { requireDeviceAuth };

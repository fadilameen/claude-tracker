'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireDeviceAuth } = require('../middleware/device-auth');

const router = express.Router();

const upsertUsage = null; // prepared lazily

router.post('/', requireDeviceAuth, (req, res) => {
  const db = getDb();
  const device = req.device;
  const { daily_usage, hostname, platform } = req.body;

  if (!Array.isArray(daily_usage)) {
    return res.status(400).json({ error: 'daily_usage must be an array' });
  }

  const insertRow = db.prepare(`
    INSERT INTO usage_reports
      (device_id, date, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, total_tokens, api_calls)
    VALUES
      (@device_id, @date, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_read_tokens, @total_tokens, @api_calls)
    ON CONFLICT(device_id, date, model) DO UPDATE SET
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_creation_tokens = excluded.cache_creation_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      total_tokens = excluded.total_tokens,
      api_calls = excluded.api_calls,
      reported_at = CURRENT_TIMESTAMP
  `);

  const updateDevice = db.prepare(
    'UPDATE devices SET last_seen = CURRENT_TIMESTAMP, hostname = ?, platform = ? WHERE id = ?'
  );

  const runAll = db.transaction((rows) => {
    updateDevice.run(hostname || device.hostname, platform || device.platform, device.id);
    for (const row of rows) {
      insertRow.run({
        device_id: device.id,
        date: row.date,
        model: row.model,
        input_tokens: row.input_tokens || 0,
        output_tokens: row.output_tokens || 0,
        cache_creation_tokens: row.cache_creation_tokens || 0,
        cache_read_tokens: row.cache_read_tokens || 0,
        total_tokens: row.total_tokens || 0,
        api_calls: row.api_calls || 0,
      });
    }
  });

  runAll(daily_usage);

  res.json({ ok: true, rows: daily_usage.length });
});

module.exports = router;

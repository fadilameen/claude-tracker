'use strict';

const express = require('express');
const { getDb } = require('../db/database');
const { requireDeviceAuth } = require('../middleware/device-auth');
const { broadcast } = require('../lib/sse');

const router = express.Router();

const upsertUsage = null; // prepared lazily

router.post('/', requireDeviceAuth, (req, res) => {
  const db = getDb();
  const device = req.device;
  const { daily_usage, hourly_usage, session_windows, rate_limits, hostname, platform } = req.body;

  if (!Array.isArray(daily_usage)) {
    return res.status(400).json({ error: 'daily_usage must be an array' });
  }

  const deleteDaily = db.prepare('DELETE FROM usage_reports WHERE device_id = ?');
  const deleteHourly = db.prepare('DELETE FROM hourly_reports WHERE device_id = ?');
  const deleteWindows = db.prepare('DELETE FROM session_windows WHERE device_id = ?');

  const upsertRateLimits = db.prepare(`
    INSERT OR REPLACE INTO rate_limit_snapshots
      (device_id, session_resets_at, session_utilization, weekly_resets_at, weekly_utilization, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const insertDaily = db.prepare(`
    INSERT INTO usage_reports
      (device_id, date, model, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
    VALUES
      (@device_id, @date, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
  `);

  const insertHourly = db.prepare(`
    INSERT OR REPLACE INTO hourly_reports
      (device_id, hour_slot, model, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
    VALUES
      (@device_id, @hour_slot, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
  `);

  const insertWindow = db.prepare(`
    INSERT OR REPLACE INTO session_windows
      (device_id, window_start, window_end, model, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
    VALUES
      (@device_id, @window_start, @window_end, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
  `);

  const updateDevice = db.prepare(
    'UPDATE devices SET last_seen = CURRENT_TIMESTAMP, hostname = ?, platform = ? WHERE id = ?'
  );

  const runAll = db.transaction((daily, hourly, windows, rl) => {
    updateDevice.run(hostname || device.hostname, platform || device.platform, device.id);
    deleteDaily.run(device.id);
    for (const row of daily) {
      insertDaily.run({
        device_id: device.id,
        date: row.date,
        model: row.model,
        input_tokens: row.input_tokens || 0,
        output_tokens: row.output_tokens || 0,
        cache_creation_tokens: row.cache_creation_tokens || 0,
        cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
        cache_read_tokens: row.cache_read_tokens || 0,
        total_tokens: row.total_tokens || 0,
        api_calls: row.api_calls || 0,
      });
    }
    if (Array.isArray(hourly) && hourly.length) {
      deleteHourly.run(device.id);
      for (const row of hourly) {
        insertHourly.run({
          device_id: device.id,
          hour_slot: row.hour_slot,
          model: row.model,
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
          total_tokens: row.total_tokens || 0,
          api_calls: row.api_calls || 0,
        });
      }
    }
    if (Array.isArray(windows) && windows.length) {
      deleteWindows.run(device.id);
      for (const row of windows) {
        insertWindow.run({
          device_id: device.id,
          window_start: row.window_start,
          window_end: row.window_end,
          model: row.model,
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
          total_tokens: row.total_tokens || 0,
          api_calls: row.api_calls || 0,
        });
      }
    }
    if (rl && rl.fetched_at) {
      upsertRateLimits.run(
        device.id,
        rl.session_resets_at || null,
        rl.session_utilization != null ? rl.session_utilization : null,
        rl.weekly_resets_at || null,
        rl.weekly_utilization != null ? rl.weekly_utilization : null,
        rl.fetched_at
      );
    }
  });

  runAll(daily_usage, hourly_usage, session_windows, rate_limits);

  broadcast('data_updated', { device_id: device.id });
  res.json({ ok: true, rows: daily_usage.length, hourly_rows: Array.isArray(hourly_usage) ? hourly_usage.length : 0, window_rows: Array.isArray(session_windows) ? session_windows.length : 0 });
});

module.exports = router;

'use strict';

const axios = require('axios');
const { getConfig } = require('./config');
const { scanFull } = require('./scanner');
const { report } = require('./reporter');
const { fetchRateLimits } = require('./rate-limits');

async function notify(title, body) {
  try {
    const notifier = require('node-notifier');
    const iconPath = require('path').join(__dirname, '..', 'assets', 'logo.png');
    notifier.notify({ title, message: body, icon: iconPath, sound: false });
  } catch (_) {}
}

async function pollOnce() {
  const config = getConfig();
  if (!config) return;

  const res = await axios.get(`${config.server_url}/api/commands`, {
    headers: { 'X-API-Key': config.api_key },
    timeout: 35000,
  });
  const commands = res.data;

  for (const cmd of commands) {
    if (cmd.type === 'rescan') {
      try {
        const data = scanFull();
        const daily = data.daily_by_model.map(function(r) {
          return { date: r.day, model: r.model, input_tokens: r.input, output_tokens: r.output, cache_creation_tokens: r.cache_creation || 0, cache_creation_1h_tokens: r.cache_creation_1h || 0, cache_read_tokens: r.cache_read, total_tokens: r.input + r.output + r.cache_creation + (r.cache_creation_1h || 0) + r.cache_read, api_calls: r.turns };
        });
        const hourly = data.hourly_by_model.map(function(r) {
          return { hour_slot: r.day + ' ' + String(r.hour).padStart(2, '0') + ':00', model: r.model, input_tokens: r.input || 0, output_tokens: r.output || 0, cache_creation_tokens: r.cache_creation || 0, cache_creation_1h_tokens: r.cache_creation_1h || 0, cache_read_tokens: r.cache_read || 0, total_tokens: (r.input || 0) + (r.output || 0) + (r.cache_creation || 0) + (r.cache_creation_1h || 0) + (r.cache_read || 0), api_calls: r.turns || 0 };
        });
        const wins = data.session_windows || [];
        const sessionWindows = [];
        wins.forEach(function(w) {
          Object.keys(w.by_model).forEach(function(model) {
            var bm = w.by_model[model];
            sessionWindows.push({ window_start: w.window_start, window_end: w.window_end, model: model, input_tokens: bm.input || 0, output_tokens: bm.output || 0, cache_creation_tokens: bm.cache_creation || 0, cache_creation_1h_tokens: bm.cache_creation_1h || 0, cache_read_tokens: bm.cache_read || 0, total_tokens: (bm.input || 0) + (bm.output || 0) + (bm.cache_creation || 0) + (bm.cache_creation_1h || 0) + (bm.cache_read || 0), api_calls: bm.turns || 0 });
          });
        });
        const sessions = (data.sessions_all || []).map(function(s) {
          return { session_id: s.session_id, project: s.project || '', branch: s.branch || '', model: s.model, first: s.first, last: s.last, duration_min: s.duration_min || 0, turns: s.turns || 0, input_tokens: s.input || 0, output_tokens: s.output || 0, cache_creation_tokens: s.cache_creation || 0, cache_creation_1h_tokens: s.cache_creation_1h || 0, cache_read_tokens: s.cache_read || 0 };
        });
        const rateLimits = await fetchRateLimits();
        await report(daily, hourly, sessionWindows, rateLimits, sessions);
      } catch (_) {}
    } else if (cmd.type === 'notification' && cmd.payload) {
      await notify(cmd.payload.title || 'Claude Tracker', cmd.payload.body || '');
    }
  }
}

module.exports = { pollOnce };

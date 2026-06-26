'use strict';

const axios = require('axios');
const { getConfig } = require('./config');
const { buildReportData } = require('./scanner');
const { report } = require('./reporter');
const { fetchRateLimits, fetchProfile } = require('./rate-limits');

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
  if (!Array.isArray(commands)) return;

  for (const cmd of commands) {
    if (cmd.type === 'rescan') {
      try {
        const { dailyUsage, hourlyUsage, sessionWindows, sessions, minuteReports } = buildReportData();
        const [rateLimits, profile] = await Promise.all([fetchRateLimits(), fetchProfile()]);
        await report(dailyUsage, hourlyUsage, sessionWindows, rateLimits, sessions, profile, minuteReports);
      } catch (_) {}
    } else if (cmd.type === 'notification' && cmd.payload) {
      await notify(cmd.payload.title || 'Claude Tracker', cmd.payload.body || '');
    }
  }
}

module.exports = { pollOnce };

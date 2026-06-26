'use strict';

const os = require('os');
const path = require('path');
const axios = require('axios');
const { getConfig, getMachineId } = require('./config');

const CLIENT_VERSION = require(path.join(__dirname, '..', 'package.json')).version;

async function report(dailyUsage, hourlyUsage, sessionWindows, rateLimits, sessions, profile, minuteReports) {
  const config = getConfig();
  if (!config) throw new Error('Not configured. Run: claude-team-tracker setup');

  const payload = {
    api_key: config.api_key,
    device_name: config.device_name,
    hostname: os.hostname(),
    machine_id: getMachineId(),
    platform: process.platform,
    client_version: CLIENT_VERSION,
    reported_at: new Date().toISOString(),
    daily_usage: dailyUsage || [],
    hourly_usage: hourlyUsage || [],
    usage_periods: sessionWindows || [],
    minute_reports: minuteReports || [],
    sessions: sessions || [],
    rate_limits: rateLimits || null,
    profile: profile || null,
  };

  const res = await axios.post(`${config.server_url}/api/report`, payload, {
    timeout: 30000,
    headers: { 'Content-Type': 'application/json' },
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Server returned ${res.status}: ${JSON.stringify(res.data)}`);
  }

  return res.data;
}

module.exports = { report };

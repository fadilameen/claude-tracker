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
    } else if (cmd.type === 'update_client') {
      const targetVer = cmd.payload && cmd.payload.version;
      const pkg = targetVer ? `claude-tracker-client@${targetVer}` : 'claude-tracker-client@latest';
      try {
        const path = require('path');
        const fs = require('fs');
        const { execSync } = require('child_process');
        const npmBin = path.join(path.dirname(process.execPath), 'npm');
        const npmCmd = fs.existsSync(npmBin) ? `"${npmBin}"` : 'npm';
        execSync(`${npmCmd} install -g ${pkg}`, { stdio: 'ignore', timeout: 120000 });
        await notify('Claude Tracker Updated', `Updated to ${pkg.split('@').pop()}. Restarting…`);
        const { spawn } = require('child_process');
        const child = spawn(process.execPath, process.argv.slice(1), {
          detached: true, stdio: 'ignore', env: process.env,
        });
        child.unref();
        setTimeout(() => process.exit(0), 1000);
      } catch (_) {
        await notify('Claude Tracker Update Failed', `Run: npm install -g ${pkg}`);
      }
    }
  }
}

module.exports = { pollOnce };

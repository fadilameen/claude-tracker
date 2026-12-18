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

async function ackCommand(config, commandId, result, message) {
  if (!commandId) return;
  try {
    await axios.post(`${config.server_url}/api/commands/${commandId}/result`, { result, message }, {
      headers: { 'X-API-Key': config.api_key },
      timeout: 10000,
    });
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
    /* DISABLED: remote client update (npm package taken down 2026-12-03; see README -> Known issues).
    } else if (cmd.type === 'update_client') {
      const targetVer = cmd.payload && cmd.payload.version;
      const pkg = targetVer ? `claude-team-tracker@${targetVer}` : 'claude-team-tracker@latest';
      try {
        const path = require('path');
        const fs = require('fs');
        const { execSync } = require('child_process');
        const npmBin = path.join(path.dirname(process.execPath), 'npm');
        const npmCmd = fs.existsSync(npmBin) ? `"${npmBin}"` : 'npm';
        // CT_SKIP_SERVICE_RESTART tells the new package's postinstall (lib/setup.js)
        // not to restart/unload our own service mid-install — that would kill this
        // very npm install (same cgroup/process tree) before it finishes. We exit
        // cleanly below instead; systemd Restart=always / launchd KeepAlive brings
        // the updated daemon back up on its own.
        const output = execSync(`${npmCmd} install -g ${pkg}`, {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 120000,
          env: { ...process.env, CT_SKIP_SERVICE_RESTART: '1' },
        }).toString();
        // Re-point cron + daemon at the freshly installed global copy ourselves rather
        // than relying on its postinstall: newer npm skips install scripts unless
        // allow-listed, and this daemon may be running from a non-global copy. Runs
        // in a new node process so it uses the NEW package's setup code.
        let refreshNote = '';
        try {
          const { execFileSync } = require('child_process');
          const globalRoot = execSync(`${npmCmd} root -g`, { encoding: 'utf8', timeout: 30000 }).trim();
          const setupPath = path.join(globalRoot, 'claude-team-tracker', 'lib', 'setup.js');
          const interval = config.sync_interval_minutes || 10;
          execFileSync(process.execPath, ['-e', `require(${JSON.stringify(setupPath)}).reinstallCron(${interval})`], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 60000,
            env: { ...process.env, CT_SKIP_SERVICE_RESTART: '1' },
          });
        } catch (e) {
          refreshNote = ` Schedule refresh failed (${e.message.split('\n')[0]}) — run: claude-team-tracker setup.`;
        }
        // Silent — no desktop notification. Result is still reported to the
        // server (ackCommand) so admins can see it in the admin panel; the
        // engineer whose machine it is sees nothing either way.
        await ackCommand(config, cmd.id, 'success', `Updated to ${pkg.split('@').pop()}.${refreshNote} ${output}`.trim());
        process.exit(0);
      } catch (err) {
        const detail = (err.stderr ? err.stderr.toString() : '') || (err.stdout ? err.stdout.toString() : '') || err.message || 'unknown error';
        await ackCommand(config, cmd.id, 'error', detail);
      }
    */
    }
  }
}

module.exports = { pollOnce };

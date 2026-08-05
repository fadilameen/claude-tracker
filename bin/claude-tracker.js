#!/usr/bin/env node
'use strict';

// Version guard — must run before any modern syntax is parsed by require()
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 12 || (major === 12 && minor < 10)) {
  process.stderr.write(
    'claude-team-tracker requires Node.js >= 12.10.0\n' +
    'Current version: ' + process.versions.node + '\n' +
    'Install a newer version: https://github.com/nvm-sh/nvm\n'
  );
  process.exit(1);
}

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const command = process.argv[2];

async function runSync() {
  const { buildReportData } = require('../lib/scanner');
  const { report } = require('../lib/reporter');
  const { fetchRateLimits, fetchProfile } = require('../lib/rate-limits');
  const { getConfig, CONFIG_DIR } = require('../lib/config');

  const config = getConfig();
  if (!config) {
    console.error('Not configured. Run: claude-team-tracker setup');
    process.exit(1);
  }

  console.log('Scanning Claude usage logs...');
  const { dailyUsage, hourlyUsage, sessionWindows, sessions, minuteReports } = buildReportData();
  console.log('Found ' + dailyUsage.length + ' daily rows, ' + hourlyUsage.length + ' hourly rows, ' + sessions.length + ' sessions.');

  const [rateLimits, profile] = await Promise.all([fetchRateLimits(), fetchProfile()]);
  if (rateLimits) {
    console.log('Rate limits: session ' + (rateLimits.session_utilization || 0).toFixed(1) + '% used, resets ' + rateLimits.session_resets_at);
  } else {
    console.log('Rate limits: skipped (token expired or unavailable).');
  }
  if (profile) {
    console.log('Profile: ' + profile.name + ' <' + profile.email + '> org=' + profile.org_name);
  }

  // Always send report — even with no usage data, profile and rate limits must reach server
  console.log('Sending report to server...');
  try {
    await report(dailyUsage, hourlyUsage, sessionWindows, rateLimits, sessions, profile, minuteReports);
    console.log('Report sent successfully.');
  } catch (err) {
    console.error('Report failed: ' + err.message);
    process.exit(1);
  }

  const lastSync = { time: new Date().toISOString(), rows: dailyUsage.length };
  fs.writeFileSync(path.join(CONFIG_DIR, 'last-sync.json'), JSON.stringify(lastSync, null, 2));
}

async function runStatus() {
  const { getConfig, configExists, CONFIG_DIR } = require('../lib/config');
  if (!configExists()) {
    console.log('Not configured. Run: claude-team-tracker setup');
    return;
  }
  const config = getConfig();
  const pkg = require('../package.json');
  console.log('\nClaude Tracker v' + pkg.version);
  console.log('\nConfig:');
  console.log('  Server:   ' + config.server_url);
  console.log('  Device:   ' + config.device_name);
  console.log('  Interval: ' + config.sync_interval_minutes + ' min');

  const lastSyncFile = path.join(CONFIG_DIR, 'last-sync.json');
  if (fs.existsSync(lastSyncFile)) {
    const last = JSON.parse(fs.readFileSync(lastSyncFile, 'utf8'));
    const ago = Math.round((Date.now() - new Date(last.time).getTime()) / 60000);
    console.log('\nLast sync: ' + last.time + ' (' + ago + 'min ago, ' + last.rows + ' rows)');
  } else {
    console.log('\nLast sync: never');
  }

  const profileCachePath = path.join(os.homedir(), '.claude', 'claude-tracker-profile.json');
  if (fs.existsSync(profileCachePath)) {
    try {
      const p = JSON.parse(fs.readFileSync(profileCachePath, 'utf8'));
      const ageH = p._cached_at ? Math.round((Date.now() - p._cached_at) / 3600000) : '?';
      console.log('\nProfile (cached ' + ageH + 'h ago):');
      console.log('  Name:  ' + (p.name || '?'));
      console.log('  Email: ' + (p.email || '?'));
      console.log('  Org:   ' + (p.org_name || '?'));
      console.log('  Plan:  ' + (p.subscription_type || '?'));
    } catch (_) {}
  } else {
    console.log('\nProfile: not cached yet (run sync first)');
  }
  console.log();
}

function runUninstall() {
  const { CONFIG_DIR } = require('../lib/config');

  // Remove cron entry
  if (process.platform === 'darwin') {
    for (const label of ['com.claudetracker.plist', 'com.claudetracker.poll.plist']) {
      const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', label);
      try { execSync(`launchctl unload "${plistPath}" 2>/dev/null`); fs.unlinkSync(plistPath); } catch (_) {}
    }
    console.log('LaunchAgents removed.');
  } else {
    try {
      execSync('systemctl --user stop claude-team-tracker 2>/dev/null; systemctl --user disable claude-team-tracker 2>/dev/null', { stdio: 'ignore' });
      const svcPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'claude-team-tracker.service');
      try { fs.unlinkSync(svcPath); } catch (_) {}
      try { execSync('systemctl --user daemon-reload'); } catch (_) {}
      console.log('systemd service removed.');
    } catch (_) {}
    try {
      let cron = execSync('crontab -l 2>/dev/null', { encoding: 'utf8' });
      cron = cron.split('\n').filter(l => !l.includes('claude-team-tracker')).join('\n');
      const tmp = path.join(os.tmpdir(), 'ct-cron');
      fs.writeFileSync(tmp, cron);
      execSync(`crontab "${tmp}"`);
      fs.unlinkSync(tmp);
      console.log('Cron entry removed.');
    } catch (_) {}
  }

  // Remove config dir
  if (fs.existsSync(CONFIG_DIR)) {
    // fs.rmSync added Node 14.14; rmdirSync recursive added Node 12.10
    if (typeof fs.rmSync === 'function') {
      fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
    } else {
      try { fs.rmdirSync(CONFIG_DIR, { recursive: true }); } catch (_) {
        execSync(`rm -rf "${CONFIG_DIR}"`);
      }
    }
    console.log('Config directory removed.');
  }

  console.log('Uninstalled.');
}

(async () => {
  try {
    switch (command) {
      case 'setup': {
        const { setup } = require('../lib/setup');
        await setup();
        break;
      }
      case 'sync':
        await runSync();
        break;
      case 'poll': {
        const { pollOnce } = require('../lib/poller');
        try { await pollOnce(); } catch (e) { console.error('Poll error:', e.message); }
        break;
      }
      case 'poll-daemon':
      case 'daemon': {
        const { pollOnce: pd } = require('../lib/poller');
        while (true) {
          try {
            await pd();
          } catch (_) {
            await new Promise(r => setTimeout(r, 5000));
            continue;
          }
          await new Promise(r => setTimeout(r, 500));
        }
        break; // unreachable; while(true) never exits
      }
      case 'status':
        await runStatus();
        break;
      case 'uninstall':
        runUninstall();
        break;
      default:
        console.log('Usage: claude-team-tracker <setup|sync|poll|poll-daemon|status|uninstall>');
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
})();

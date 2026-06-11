#!/usr/bin/env node
'use strict';

// Version guard — must run before any modern syntax is parsed by require()
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 12 || (major === 12 && minor < 10)) {
  process.stderr.write(
    'claude-tracker requires Node.js >= 12.10.0\n' +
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
  const { scanFull } = require('../lib/scanner');
  const { report } = require('../lib/reporter');
  const { fetchRateLimits } = require('../lib/rate-limits');
  const { getConfig, CONFIG_DIR } = require('../lib/config');

  const config = getConfig();
  if (!config) {
    console.error('Not configured. Run: claude-tracker setup');
    process.exit(1);
  }

  console.log('Scanning Claude usage logs...');
  const data = scanFull();
  const dailyUsage = data.daily_by_model.map(function(r) {
    return {
      date: r.day,
      model: r.model,
      input_tokens: r.input,
      output_tokens: r.output,
      cache_creation_tokens: r.cache_creation || 0,
      cache_creation_1h_tokens: r.cache_creation_1h || 0,
      cache_read_tokens: r.cache_read,
      total_tokens: r.input + r.output + r.cache_creation + (r.cache_creation_1h || 0) + r.cache_read,
      api_calls: r.turns,
    };
  });
  const hourlyUsage = data.hourly_by_model.map(function(r) {
    return {
      hour_slot: r.day + ' ' + String(r.hour).padStart(2, '0') + ':00',
      model: r.model,
      input_tokens: r.input || 0,
      output_tokens: r.output || 0,
      cache_creation_tokens: r.cache_creation || 0,
      cache_creation_1h_tokens: r.cache_creation_1h || 0,
      cache_read_tokens: r.cache_read || 0,
      total_tokens: (r.input || 0) + (r.output || 0) + (r.cache_creation || 0) + (r.cache_creation_1h || 0) + (r.cache_read || 0),
      api_calls: r.turns || 0,
    };
  });
  var sessionWindows = [];
  var wins = data.session_windows || [];
  for (var wi = 0; wi < wins.length; wi++) {
    var w = wins[wi];
    Object.keys(w.by_model).forEach(function(model) {
      var bm = w.by_model[model];
      sessionWindows.push({
        window_start: w.window_start,
        window_end: w.window_end,
        model: model,
        input_tokens: bm.input || 0,
        output_tokens: bm.output || 0,
        cache_creation_tokens: bm.cache_creation || 0,
        cache_creation_1h_tokens: bm.cache_creation_1h || 0,
        cache_read_tokens: bm.cache_read || 0,
        total_tokens: (bm.input || 0) + (bm.output || 0) + (bm.cache_creation || 0) + (bm.cache_creation_1h || 0) + (bm.cache_read || 0),
        api_calls: bm.turns || 0,
      });
    });
  }
  console.log('Found ' + dailyUsage.length + ' daily-model rows, ' + hourlyUsage.length + ' hourly rows, ' + wins.length + ' session windows.');

  const sessions = (data.sessions_all || []).map(function(s) {
    return {
      session_id: s.session_id,
      project: s.project || '',
      branch: s.branch || '',
      model: s.model,
      first: s.first,
      last: s.last,
      duration_min: s.duration_min || 0,
      turns: s.turns || 0,
      input_tokens: s.input || 0,
      output_tokens: s.output || 0,
      cache_creation_tokens: s.cache_creation || 0,
      cache_creation_1h_tokens: s.cache_creation_1h || 0,
      cache_read_tokens: s.cache_read || 0,
    };
  });
  console.log('Found ' + sessions.length + ' sessions.');

  const rateLimits = await fetchRateLimits();
  if (rateLimits) {
    console.log('Rate limits: session ' + (rateLimits.session_utilization || 0).toFixed(1) + '% used, resets ' + rateLimits.session_resets_at);
  } else {
    console.log('Rate limits: skipped (token expired or unavailable).');
  }

  if (dailyUsage.length === 0) {
    console.log('No usage data found.');
  } else {
    console.log('Sending report to server...');
    await report(dailyUsage, hourlyUsage, sessionWindows, rateLimits, sessions);
    console.log('Report sent successfully.');
  }

  // Record last sync time
  const lastSync = { time: new Date().toISOString(), rows: dailyUsage.length };
  fs.writeFileSync(path.join(CONFIG_DIR, 'last-sync.json'), JSON.stringify(lastSync, null, 2));
}

async function runStatus() {
  const { getConfig, configExists, CONFIG_DIR } = require('../lib/config');
  if (!configExists()) {
    console.log('Not configured. Run: claude-tracker setup');
    return;
  }
  const config = getConfig();
  console.log('\nConfig:');
  console.log(`  Server:   ${config.server_url}`);
  console.log(`  Device:   ${config.device_name}`);
  console.log(`  Interval: ${config.sync_interval_minutes} min`);

  const lastSyncFile = path.join(CONFIG_DIR, 'last-sync.json');
  if (fs.existsSync(lastSyncFile)) {
    const last = JSON.parse(fs.readFileSync(lastSyncFile, 'utf8'));
    console.log(`\nLast sync: ${last.time} (${last.rows} rows)`);
  } else {
    console.log('\nLast sync: never');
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
      execSync('systemctl --user stop claude-tracker 2>/dev/null; systemctl --user disable claude-tracker 2>/dev/null', { stdio: 'ignore' });
      const svcPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'claude-tracker.service');
      try { fs.unlinkSync(svcPath); } catch (_) {}
      try { execSync('systemctl --user daemon-reload'); } catch (_) {}
      console.log('systemd service removed.');
    } catch (_) {}
    try {
      let cron = execSync('crontab -l 2>/dev/null', { encoding: 'utf8' });
      cron = cron.split('\n').filter(l => !l.includes('claude-tracker')).join('\n');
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
        // Long-poll loop: each pollOnce() blocks ~29s on server when idle
        const { pollOnce: pd } = require('../lib/poller');
        while (true) {
          try {
            await pd();
          } catch (_) {
            await new Promise(r => setTimeout(r, 5000));
          }
          // brief pause between reconnects
          await new Promise(r => setTimeout(r, 500));
        }
      }
      case 'status':
        await runStatus();
        break;
      case 'uninstall':
        runUninstall();
        break;
      default:
        console.log('Usage: claude-tracker <setup|sync|poll|poll-daemon|status|uninstall>');
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
})();

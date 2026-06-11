#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const command = process.argv[2];

async function runSync() {
  const { scan } = require('../lib/scanner');
  const { report } = require('../lib/reporter');
  const { getConfig, CONFIG_DIR } = require('../lib/config');

  const config = getConfig();
  if (!config) {
    console.error('Not configured. Run: claude-tracker setup');
    process.exit(1);
  }

  console.log('Scanning Claude usage logs...');
  const dailyUsage = scan();
  console.log(`Found ${dailyUsage.length} daily-model rows.`);

  if (dailyUsage.length === 0) {
    console.log('No usage data found.');
  } else {
    console.log('Sending report to server...');
    await report(dailyUsage);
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
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.claudetracker.plist');
    try {
      execSync(`launchctl unload "${plistPath}" 2>/dev/null`);
      fs.unlinkSync(plistPath);
      console.log('LaunchAgent removed.');
    } catch (_) {}
  } else {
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
    fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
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
      case 'status':
        await runStatus();
        break;
      case 'uninstall':
        runUninstall();
        break;
      default:
        console.log('Usage: claude-tracker <setup|sync|status|uninstall>');
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
})();

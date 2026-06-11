'use strict';

const readline = require('readline');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { saveConfig, CONFIG_DIR } = require('./config');

function ask(rl, question) {
  return new Promise(resolve => rl.question(question, resolve));
}

function getCronLine(interval, binPath) {
  return `*/${interval} * * * * /usr/bin/env node "${binPath}" sync >> "${CONFIG_DIR}/sync.log" 2>&1`;
}

function installCronLinux(interval, binPath) {
  const cronLine = getCronLine(interval, binPath);
  let existing = '';
  try {
    existing = execSync('crontab -l 2>/dev/null', { encoding: 'utf8' });
  } catch (_) {}

  if (existing.includes('claude-tracker')) {
    // Remove existing claude-tracker entry
    existing = existing
      .split('\n')
      .filter(l => !l.includes('claude-tracker'))
      .join('\n');
  }

  const newCron = existing.trimEnd() + '\n' + cronLine + '\n';
  const tmpFile = path.join(os.tmpdir(), 'claude-tracker-cron');
  fs.writeFileSync(tmpFile, newCron, 'utf8');
  execSync(`crontab "${tmpFile}"`);
  fs.unlinkSync(tmpFile);
}

function installCronMacos(interval, binPath) {
  const plistPath = path.join(
    os.homedir(),
    'Library', 'LaunchAgents', 'com.claudetracker.plist'
  );
  const intervalSeconds = interval * 60;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.claudetracker</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>${binPath}</string>
    <string>sync</string>
  </array>
  <key>StartInterval</key>
  <integer>${intervalSeconds}</integer>
  <key>StandardOutPath</key>
  <string>${CONFIG_DIR}/sync.log</string>
  <key>StandardErrorPath</key>
  <string>${CONFIG_DIR}/sync.log</string>
</dict>
</plist>`;

  const launchAgentsDir = path.dirname(plistPath);
  if (!fs.existsSync(launchAgentsDir)) fs.mkdirSync(launchAgentsDir, { recursive: true });
  fs.writeFileSync(plistPath, plist, 'utf8');
  try {
    execSync(`launchctl unload "${plistPath}" 2>/dev/null`);
  } catch (_) {}
  execSync(`launchctl load "${plistPath}"`);
}

async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('\nClaude Tracker Setup\n');

  const serverUrl = (await ask(rl, 'Server URL (e.g. https://your-server.com): ')).trim().replace(/\/$/, '');
  const apiKey = (await ask(rl, 'API key (from server dashboard): ')).trim();
  const defaultName = os.hostname();
  const rawName = (await ask(rl, `Device name [${defaultName}]: `)).trim();
  const deviceName = rawName || defaultName;
  const rawInterval = (await ask(rl, 'Sync interval in minutes [15]: ')).trim();
  const syncInterval = parseInt(rawInterval, 10) || 15;

  rl.close();

  if (!serverUrl || !apiKey) {
    console.error('Server URL and API key are required.');
    process.exit(1);
  }

  saveConfig({ server_url: serverUrl, api_key: apiKey, device_name: deviceName, sync_interval_minutes: syncInterval });
  console.log(`\nConfig saved to ~/.claude-tracker/config.json`);

  // Locate the bin script
  const binPath = require.resolve('../bin/claude-tracker.js');

  try {
    if (process.platform === 'darwin') {
      installCronMacos(syncInterval, binPath);
      console.log('LaunchAgent installed (macOS).');
    } else {
      installCronLinux(syncInterval, binPath);
      console.log(`Cron job installed (every ${syncInterval} min).`);
    }
  } catch (err) {
    console.error('Failed to install cron/launchd:', err.message);
    console.log(`Add manually: ${getCronLine(syncInterval, binPath)}`);
  }

  console.log('\nSetup complete. Run "claude-tracker sync" to test.\n');
}

module.exports = { setup };

'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { saveConfig, getMachineId, CONFIG_DIR } = require('./config');

function reinstallCron(interval) {
  const nodeBin = process.execPath;
  const binPath = require.resolve('../bin/claude-tracker.js');
  if (process.platform === 'darwin') {
    installCronMacos(interval, nodeBin, binPath);
  } else {
    installCronLinux(interval, nodeBin, binPath);
  }
}

function getCronLine(interval, nodeBin, binPath) {
  return `*/${interval} * * * * "${nodeBin}" "${binPath}" sync >> "${CONFIG_DIR}/sync.log" 2>&1`;
}

function installCronLinux(interval, nodeBin, binPath) {
  // sync cron only — daemon runs as a persistent systemd --user service
  const cronLine = getCronLine(interval, nodeBin, binPath);
  let existing = '';
  try {
    existing = execSync('crontab -l 2>/dev/null', { encoding: 'utf8' });
  } catch (_) {}

  existing = existing.split('\n').filter(l => !l.includes('claude-team-tracker') && !l.includes('claude-tracker.js')).join('\n');

  const newCron = existing.trimEnd() + '\n' + cronLine + '\n';
  const tmpFile = path.join(os.tmpdir(), 'claude-team-tracker-cron');
  fs.writeFileSync(tmpFile, newCron, 'utf8');
  execSync(`crontab "${tmpFile}"`);
  fs.unlinkSync(tmpFile);

  // Install systemd --user service for long-poll daemon
  const serviceDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  if (!fs.existsSync(serviceDir)) fs.mkdirSync(serviceDir, { recursive: true });

  const serviceContent = `[Unit]
Description=Claude Tracker long-poll daemon
After=network.target

[Service]
Type=simple
ExecStart=${nodeBin} ${binPath} daemon
Restart=always
RestartSec=5s
StandardOutput=append:${CONFIG_DIR}/poll.log
StandardError=append:${CONFIG_DIR}/poll.log

[Install]
WantedBy=default.target
`;
  fs.writeFileSync(path.join(serviceDir, 'claude-team-tracker.service'), serviceContent, 'utf8');

  try {
    execSync('systemctl --user daemon-reload');
    execSync('systemctl --user enable claude-team-tracker');
    // Skip the restart when called from inside the daemon's own update flow
    // (lib/poller.js) — restarting here would kill the still-running `npm
    // install` (same cgroup), racing the update itself. The daemon exits
    // cleanly on its own right after install succeeds, and Restart=always
    // brings the new version up — no restart-from-outside needed.
    if (!process.env.CT_SKIP_SERVICE_RESTART) {
      execSync('systemctl --user restart claude-team-tracker');
    }
    // Allow service to survive user logout
    try {
      execSync(`loginctl enable-linger ${os.userInfo().username}`);
    } catch (err) {
      console.warn('loginctl enable-linger failed — daemon will stop on logout:', err.message);
    }
  } catch (err) {
    console.warn('systemd service install failed:', err.message);
    console.log('Start manually: systemctl --user start claude-team-tracker');
  }
}

function installCronMacos(interval, nodeBin, binPath) {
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
    <string>${nodeBin}</string>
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

  const pollPlistPath = path.join(
    os.homedir(),
    'Library', 'LaunchAgents', 'com.claudetracker.poll.plist'
  );
  const pollPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.claudetracker.poll</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${binPath}</string>
    <string>daemon</string>
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${CONFIG_DIR}/poll.log</string>
  <key>StandardErrorPath</key>
  <string>${CONFIG_DIR}/poll.log</string>
</dict>
</plist>`;

  const launchAgentsDir = path.dirname(plistPath);
  if (!fs.existsSync(launchAgentsDir)) fs.mkdirSync(launchAgentsDir, { recursive: true });

  fs.writeFileSync(plistPath, plist, 'utf8');
  try { execSync(`launchctl unload "${plistPath}" 2>/dev/null`); } catch (_) {}
  execSync(`launchctl load "${plistPath}"`);

  fs.writeFileSync(pollPlistPath, pollPlist, 'utf8');
  // Same race as the systemd path: unloading here would kill the still-running
  // `npm install` when called from inside the daemon's own update flow. Skip it —
  // KeepAlive=true relaunches the daemon on its own clean exit.
  if (!process.env.CT_SKIP_SERVICE_RESTART) {
    try { execSync(`launchctl unload "${pollPlistPath}" 2>/dev/null`); } catch (_) {}
    execSync(`launchctl load "${pollPlistPath}"`);
  }
}

async function pollForApproval(serverUrl, code) {
  const axios = require('axios');
  const maxWait = 10 * 60 * 1000;
  const interval = 3000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, interval));
    try {
      const res = await axios.get(`${serverUrl}/api/devices/setup-status/${code}`, { timeout: 5000 });
      if (res.data.approved) return res.data.api_key;
    } catch (err) {
      if (err.response && err.response.status === 410) {
        console.error('\nSetup link expired. Run claude-team-tracker setup again.');
        process.exit(1);
      }
    }
    process.stdout.write('.');
  }
  return null;
}

async function setup() {
  console.log('\nClaude Tracker Setup\n');

  const serverUrl = 'https://tracker.clawodoo.com';
  const deviceName = os.hostname();

  // Request a setup code from the server
  let setupData;
  try {
    const axios = require('axios');
    const resp = await axios.post(`${serverUrl}/api/devices/request-setup`, {
      hostname: os.hostname(),
      device_name: deviceName,
      machine_id: getMachineId(),
    }, { timeout: 10000 });
    setupData = resp.data;
  } catch (err) {
    console.error('Failed to connect to server:', err.message);
    process.exit(1);
  }

  console.log(`\nOpen this URL in your browser to approve this device:\n`);
  console.log(`  ${setupData.url}\n`);
  console.log('Waiting for approval (expires in 10 min)...');

  const apiKey = await pollForApproval(serverUrl, setupData.code);

  if (!apiKey) {
    console.error('\n\nSetup timed out. Run claude-team-tracker setup again.');
    process.exit(1);
  }

  const syncInterval = 10;
  saveConfig({ server_url: serverUrl, api_key: apiKey, device_name: deviceName, sync_interval_minutes: syncInterval });
  console.log('\n\nConfig saved.\n');

  if (process.execPath.includes('.nvm') || process.execPath.includes('nvm')) {
    console.log(`Note: Using nvm Node at:\n  ${process.execPath}`);
    console.log('Cron will use this exact path.\n');
  }

  const nodeBin = process.execPath;
  const binPath = require.resolve('../bin/claude-tracker.js');

  try {
    if (process.platform === 'darwin') {
      installCronMacos(syncInterval, nodeBin, binPath);
      console.log('LaunchAgent installed (macOS).');
    } else {
      installCronLinux(syncInterval, nodeBin, binPath);
      console.log(`Cron job installed (every ${syncInterval} min).`);
    }
  } catch (err) {
    console.error('Failed to install cron/launchd:', err.message);
    console.log(`Add manually: ${getCronLine(syncInterval, nodeBin, binPath)}`);
  }

  console.log('\nRunning first sync...');
  try {
    const { buildReportData } = require('./scanner');
    const { report } = require('./reporter');
    const { fetchRateLimits, fetchProfile } = require('./rate-limits');
    const { dailyUsage, hourlyUsage, sessionWindows, sessions } = buildReportData();
    const [rateLimits, profile] = await Promise.all([fetchRateLimits(), fetchProfile()]);
    await report(dailyUsage, hourlyUsage, sessionWindows, rateLimits, sessions, profile);
    console.log('Initial sync complete.\n');
  } catch (err) {
    console.log('Initial sync skipped:', err.message, '\nDaemon will retry automatically.\n');
  }

  console.log('Setup complete. Daemon is running and will sync every ' + syncInterval + ' min automatically.\n');
}

module.exports = { setup, reinstallCron };

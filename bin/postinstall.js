#!/usr/bin/env node
'use strict';

const { configExists, getConfig } = require('../lib/config');

if (configExists()) {
  // Already configured — refresh cron/daemon so node path stays current after npm update.
  try {
    const config = getConfig();
    const { reinstallCron } = require('../lib/setup');
    reinstallCron(config.sync_interval_minutes || 10);
    process.stdout.write('claude-team-tracker: schedule refreshed.\n');
  } catch (err) {
    process.stdout.write('claude-team-tracker: could not refresh schedule (' + err.message + '). Run: claude-team-tracker setup\n');
  }
  process.exit(0);
}

// Not configured yet.
if (process.env.npm_config_global === 'false') process.exit(0);

// npm 10 always pipes lifecycle script stdio, so process.stdout.isTTY is false
// even in a real terminal. Open /dev/tty directly to bypass npm's pipe and
// spawn setup connected to the actual terminal (same technique git/sudo use).
if (process.platform !== 'win32') {
  const fs = require('fs');
  let ttyFd;
  try { ttyFd = fs.openSync('/dev/tty', 'r+'); } catch (_) {}
  if (ttyFd !== undefined) {
    const { spawnSync } = require('child_process');
    const binPath = require.resolve('../bin/claude-tracker.js');
    const result = spawnSync(process.execPath, [binPath, 'setup'], {
      stdio: [ttyFd, ttyFd, ttyFd]
    });
    try { fs.closeSync(ttyFd); } catch (_) {}
    process.exit(result.status || 0);
  }
}

// Fallback: no terminal available (CI, Windows, non-interactive)
process.stderr.write('\nclaude-team-tracker installed. Run: claude-team-tracker setup\n\n');

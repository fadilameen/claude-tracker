#!/usr/bin/env node
'use strict';

const { configExists, getConfig } = require('../lib/config');

// npm sets npm_config_global=true for `npm install -g`. Any other install (a project's
// node_modules, a transitive dependency) must not touch the user's sync schedule:
// re-pointing cron + the systemd/launchd daemon at that copy breaks auto-sync the
// moment the project's node_modules is cleaned or rebuilt.
const isGlobal = process.env.npm_config_global === 'true';

if (configExists()) {
  if (!isGlobal) process.exit(0);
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

// npm 10 always pipes lifecycle script stdio — open /dev/tty directly to bypass
// the pipe and spawn setup with the real terminal as its stdio.
if (process.platform !== 'win32') {
  const fs = require('fs');
  let ttyFd;
  try { ttyFd = fs.openSync('/dev/tty', 'r+'); } catch (_) {}
  if (ttyFd !== undefined) {
    const { spawnSync } = require('child_process');
    const binPath = require.resolve('../bin/claude-tracker.js');
    // stdin is /dev/null (setup needs no input), stdout+stderr go to tty
    const result = spawnSync(process.execPath, [binPath, 'setup'], {
      stdio: ['ignore', ttyFd, ttyFd]
    });
    try { fs.closeSync(ttyFd); } catch (_) {}
    process.exit(result.status || 0);
  }
}

// Fallback: no terminal available (CI, Windows, non-interactive)
process.stderr.write('\nclaude-team-tracker installed. Run: claude-team-tracker setup\n\n');

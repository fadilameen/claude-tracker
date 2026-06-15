#!/usr/bin/env node
'use strict';

const { configExists, getConfig } = require('../lib/config');

if (configExists()) {
  // Already configured — refresh cron/daemon so node path stays current after npm update.
  // Safe to run in any context (global install, npm update, etc.)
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
// Skip interactive setup when installed as a transitive dependency (no TTY)
// or when npm_config_global is explicitly false (local dep install).
if (process.env.npm_config_global === 'false') process.exit(0);
if (!process.stdout.isTTY) {
  process.stdout.write('\nclaude-team-tracker installed. Run: claude-team-tracker setup\n\n');
  process.exit(0);
}

// First install in a real terminal — launch setup
require('../lib/setup').setup().catch(err => {
  process.stderr.write('Setup failed: ' + err.message + '\n');
  process.exit(1);
});

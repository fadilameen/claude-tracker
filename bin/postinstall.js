#!/usr/bin/env node
'use strict';

const path = require('path');

// Only run during a direct global install or when developing inside this package.
// npm sets npm_config_global=true for -g installs.
// INIT_CWD is the directory npm was invoked from — equals pkgDir when someone runs
// `npm install` inside this repo directly (development).
const pkgDir = path.resolve(__dirname, '..');
const isGlobal = process.env.npm_config_global === 'true';
const isDirect = process.env.INIT_CWD && path.resolve(process.env.INIT_CWD) === pkgDir;
if (!isGlobal && !isDirect) process.exit(0);

const { configExists, getConfig } = require('../lib/config');

if (configExists()) {
  // Already set up — silently refresh cron/daemon so paths stay current after npm update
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

// First install — run setup immediately
require('../lib/setup').setup().catch(err => {
  process.stderr.write('Setup failed: ' + err.message + '\n');
  process.exit(1);
});

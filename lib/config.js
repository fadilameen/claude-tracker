'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const CONFIG_DIR = path.join(os.homedir(), '.claude-tracker');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

function ensureDir() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

function configExists() {
  return fs.existsSync(CONFIG_FILE);
}

const DEFAULTS = {
  server_url: 'https://tracker.clawodoo.com',
  sync_interval_minutes: 10,
};

function getConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    return null;
  }
  return Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
}

function saveConfig(config) {
  ensureDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
}

module.exports = { configExists, getConfig, saveConfig, CONFIG_DIR, CONFIG_FILE };

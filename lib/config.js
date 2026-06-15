'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const crypto = require('crypto');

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

function getMachineId() {
  if (process.platform === 'linux') {
    try { return fs.readFileSync('/etc/machine-id', 'utf8').trim(); } catch (_) {}
    try { return fs.readFileSync('/var/lib/dbus/machine-id', 'utf8').trim(); } catch (_) {}
  }
  if (process.platform === 'darwin') {
    try {
      const r = spawnSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 3000 });
      const m = (r.stdout || '').match(/IOPlatformUUID.*?"([^"]+)"/);
      if (m) return m[1];
    } catch (_) {}
  }
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('wmic', ['csproduct', 'get', 'uuid'], { encoding: 'utf8', timeout: 3000 });
      const lines = (r.stdout || '').trim().split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length >= 2) return lines[1];
    } catch (_) {}
  }
  const idFile = path.join(CONFIG_DIR, 'machine-id');
  try { return fs.readFileSync(idFile, 'utf8').trim(); } catch (_) {}
  ensureDir();
  const id = crypto.randomUUID();
  fs.writeFileSync(idFile, id, 'utf8');
  return id;
}

module.exports = { configExists, getConfig, saveConfig, getMachineId, CONFIG_DIR, CONFIG_FILE };

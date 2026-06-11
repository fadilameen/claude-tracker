'use strict';

const axios = require('axios');
const { getConfig } = require('./config');
const { scan } = require('./scanner');
const { report } = require('./reporter');

async function notify(title, body) {
  try {
    const notifier = require('node-notifier');
    const iconPath = require('path').join(__dirname, '..', 'assets', 'logo.png');
    notifier.notify({ title, message: body, icon: iconPath, sound: false });
  } catch (_) {}
}

async function pollOnce() {
  const config = getConfig();
  if (!config) return;

  let commands;
  try {
    const res = await axios.get(`${config.server_url}/api/commands`, {
      headers: { 'X-API-Key': config.api_key },
      timeout: 10000,
    });
    commands = res.data;
  } catch (_) {
    return;
  }

  for (const cmd of commands) {
    if (cmd.type === 'rescan') {
      try {
        const rows = scan();
        await report(rows);
      } catch (_) {}
    } else if (cmd.type === 'notification' && cmd.payload) {
      await notify(cmd.payload.title || 'Claude Tracker', cmd.payload.body || '');
    }
  }
}

module.exports = { pollOnce };

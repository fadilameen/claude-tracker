'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');

const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');
const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';

async function fetchRateLimits() {
  let creds;
  try {
    creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
  } catch (_) { return null; }

  const oauth = creds && creds.claudeAiOauth;
  if (!oauth) return null;

  const accessToken = oauth.accessToken || oauth.access_token;
  if (!accessToken) return null;

  // Skip if token expired — never trigger a refresh
  const expiresAt = oauth.expiresAt || oauth.expires_at;
  if (expiresAt) {
    const ms = typeof expiresAt === 'number'
      ? (expiresAt > 1e12 ? expiresAt : expiresAt * 1000)
      : Date.parse(expiresAt);
    if (Date.now() >= ms) return null;
  }

  return new Promise((resolve) => {
    const url = new URL(USAGE_ENDPOINT);
    const req = https.request({
      hostname: url.hostname,
      path: url.pathname,
      method: 'GET',
      headers: {
        'authorization': 'Bearer ' + accessToken,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) { resolve(null); return; }
          const j = JSON.parse(body);
          const fh = j.five_hour;
          const sd = j.seven_day;
          if (!fh && !sd) { resolve(null); return; }
          resolve({
            session_resets_at: (fh && fh.resets_at) || null,
            session_utilization: fh != null ? Number(fh.utilization) : null,
            weekly_resets_at: (sd && sd.resets_at) || null,
            weekly_utilization: sd != null ? Number(sd.utilization) : null,
            fetched_at: new Date().toISOString(),
          });
        } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

module.exports = { fetchRateLimits };

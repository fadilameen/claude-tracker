'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');

const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');
const PROFILE_CACHE_PATH = path.join(os.homedir(), '.claude', 'claude-tracker-profile.json');
const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_ENDPOINT = 'https://api.anthropic.com/api/oauth/profile';
const PROFILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function fetchRateLimits() {
  const token = getAccessToken();
  if (!token) return null;
  const j = await httpsGet(USAGE_ENDPOINT, token);
  if (!j) return null;
  const fh = j.five_hour;
  const sd = j.seven_day;
  if (!fh && !sd) return null;
  return {
    session_resets_at: (fh && fh.resets_at) || null,
    session_utilization: fh != null ? Number(fh.utilization) : null,
    weekly_resets_at: (sd && sd.resets_at) || null,
    weekly_utilization: sd != null ? Number(sd.utilization) : null,
    fetched_at: new Date().toISOString(),
  };
}

function getAccessToken() {
  try {
    const creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
    const oauth = creds && creds.claudeAiOauth;
    if (!oauth) return null;
    const token = oauth.accessToken || oauth.access_token;
    if (!token) return null;
    const expiresAt = oauth.expiresAt || oauth.expires_at;
    if (expiresAt) {
      const ms = typeof expiresAt === 'number'
        ? (expiresAt > 1e12 ? expiresAt : expiresAt * 1000)
        : Date.parse(expiresAt);
      if (Date.now() >= ms) return null;
    }
    return token;
  } catch (_) { return null; }
}

function httpsGet(url, token) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname,
      method: 'GET',
      headers: { 'authorization': 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20' },
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); }
        catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

async function fetchProfile() {
  const token = getAccessToken();
  if (!token) return null;
  const tokenFingerprint = token.slice(-16);

  // Return cached profile if < 24h old and same credentials
  try {
    const cached = JSON.parse(fs.readFileSync(PROFILE_CACHE_PATH, 'utf8'));
    if (cached && cached._cached_at && cached._token_fp === tokenFingerprint &&
        (Date.now() - cached._cached_at) < PROFILE_CACHE_TTL_MS) {
      const { _cached_at, _token_fp, ...profile } = cached;
      return profile;
    }
  } catch (_) {}

  const j = await httpsGet(PROFILE_ENDPOINT, token);
  if (!j || !j.account) return null;
  const profile = {
    account_uuid: j.account.uuid || null,
    email: j.account.email || null,
    name: j.account.full_name || j.account.display_name || null,
    org_uuid: (j.organization && j.organization.uuid) || null,
    org_name: (j.organization && j.organization.name) || null,
    org_type: (j.organization && j.organization.organization_type) || null,
    subscription_type: (j.organization && j.organization.seat_tier) || null,
  };
  try {
    fs.writeFileSync(PROFILE_CACHE_PATH, JSON.stringify({ ...profile, _cached_at: Date.now(), _token_fp: tokenFingerprint }));
  } catch (_) {}
  return profile;
}

module.exports = { fetchRateLimits, fetchProfile };

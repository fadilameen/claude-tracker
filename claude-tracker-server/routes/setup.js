'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../db/database');
const jwt = require('jsonwebtoken');

const router = express.Router();

const SECRET = process.env.SESSION_SECRET || 'dev-secret';

function getUserFromReq(req) {
  try {
    const token = req.cookies && req.cookies.token;
    if (!token) return null;
    return jwt.verify(token, SECRET);
  } catch (_) { return null; }
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const PAGE_STYLE = `
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f0f13;color:#e8e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
  .card{background:#1a1a24;border:1px solid rgba(255,255,255,0.06);border-radius:16px;padding:40px;max-width:440px;width:100%;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,0.4)}
  .logo{font-size:13px;color:#555;letter-spacing:.08em;text-transform:uppercase;margin-bottom:32px}
  .icon{width:56px;height:56px;background:oklch(0.72 0.22 295 / 0.12);border:1px solid oklch(0.72 0.22 295 / 0.3);border-radius:14px;display:flex;align-items:center;justify-content:center;margin:0 auto 20px}
  h1{font-size:20px;font-weight:700;margin:0 0 8px}
  .sub{color:#777;font-size:14px;margin:0 0 28px;line-height:1.5}
  .device-box{background:#0f0f13;border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:16px 20px;margin-bottom:24px;text-align:left}
  .device-name{font-size:15px;font-weight:600;margin-bottom:4px}
  .device-host{font-size:12px;color:#555}
  .user-info{font-size:13px;color:#666;margin-bottom:28px}
  .user-info strong{color:#aaa}
  .btn{background:oklch(0.72 0.22 295 / 0.15);border:1px solid oklch(0.72 0.22 295 / 0.4);color:oklch(0.88 0.12 295);border-radius:10px;padding:13px 32px;font-size:15px;font-weight:600;cursor:pointer;width:100%;transition:all .15s;font-family:inherit}
  .btn:hover{background:oklch(0.72 0.22 295 / 0.28)}
  .msg{font-size:15px;color:#777;margin:0}
  .ok{color:oklch(0.78 0.17 155)}
`;

// GET /setup/:code — show approval page
router.get('/:code', (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM setup_requests WHERE code = ?').get(req.params.code);

  if (!row) return res.status(404).send(errorPage('Invalid or expired setup link.'));
  if (new Date(row.expires_at) < new Date()) return res.status(410).send(errorPage('This setup link has expired. Run claude-tracker setup again.'));
  if (row.approved_at) return res.send(donePage(row.device_name));

  const user = getUserFromReq(req);
  if (!user) {
    return res.redirect(`/auth/google?returnTo=/setup/${req.params.code}`);
  }

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approve Device — Claude Tracker</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="card">
  <div class="logo">Claude Tracker</div>
  <div class="icon">
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="oklch(0.72 0.22 295)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>
    </svg>
  </div>
  <h1>Approve Device</h1>
  <p class="sub">This device is requesting access to sync Claude usage data to your team dashboard.</p>
  <div class="device-box">
    <div class="device-name">${esc(row.device_name)}</div>
    ${row.hostname ? `<div class="device-host">${esc(row.hostname)}</div>` : ''}
  </div>
  <div class="user-info">Logged in as <strong>${esc(user.name || user.email)}</strong> &mdash; this device will be registered under your account.</div>
  <form method="POST">
    <button class="btn" type="submit">Approve &amp; Connect</button>
  </form>
</div>
</body>
</html>`);
});

// POST /setup/:code — approve the device
router.post('/:code', (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM setup_requests WHERE code = ?').get(req.params.code);

  if (!row) return res.status(404).send(errorPage('Invalid code.'));
  if (new Date(row.expires_at) < new Date()) return res.status(410).send(errorPage('Expired. Run claude-tracker setup again.'));
  if (row.approved_at) return res.send(donePage(row.device_name));

  const user = getUserFromReq(req);
  if (!user) return res.redirect(`/auth/google?returnTo=/setup/${req.params.code}`);

  const apiKey = 'ct_' + uuidv4().replace(/-/g, '');

  db.prepare('INSERT INTO devices (user_id, device_name, hostname, api_key) VALUES (?, ?, ?, ?)')
    .run(user.id, row.device_name, row.hostname || '', apiKey);

  db.prepare('UPDATE setup_requests SET approved_at = CURRENT_TIMESTAMP, api_key = ?, user_id = ? WHERE code = ?')
    .run(apiKey, user.id, req.params.code);

  res.send(donePage(row.device_name));
});

function donePage(deviceName) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connected — Claude Tracker</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="card">
  <div class="logo">Claude Tracker</div>
  <div class="icon" style="background:oklch(0.78 0.17 155 / 0.12);border-color:oklch(0.78 0.17 155 / 0.4)">
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="oklch(0.78 0.17 155)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="20 6 9 17 4 12"/>
    </svg>
  </div>
  <h1 class="ok">Device Connected</h1>
  <p class="sub"><strong>${esc(deviceName)}</strong> is now connected to Claude Tracker.<br>You can close this tab — the CLI will continue automatically.</p>
</div>
</body>
</html>`;
}

function errorPage(msg) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error — Claude Tracker</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="card">
  <div class="logo">Claude Tracker</div>
  <h1>Setup Error</h1>
  <p class="msg">${esc(msg)}</p>
</div>
</body>
</html>`;
}

module.exports = router;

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
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function getUserTeams(userId) {
  return getDb().prepare(
    'SELECT t.id, t.name, tm.role FROM teams t JOIN team_members tm ON t.id=tm.team_id WHERE tm.user_id=? ORDER BY tm.role ASC, t.name ASC'
  ).all(userId);
}

function getProfileOrgName(userId) {
  const row = getDb().prepare('SELECT claude_org_name FROM users WHERE id=?').get(userId);
  return (row && row.claude_org_name) || '';
}

const STYLE = `
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f0f13;color:#e8e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
.card{background:#1a1a24;border:1px solid rgba(255,255,255,0.06);border-radius:16px;padding:36px;max-width:440px;width:100%;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,0.4)}
.logo{font-size:11px;color:#444;letter-spacing:.1em;text-transform:uppercase;margin-bottom:28px;font-weight:600}
.icon{width:52px;height:52px;border-radius:14px;display:flex;align-items:center;justify-content:center;margin:0 auto 18px;background:oklch(0.72 0.22 295/0.12);border:1px solid oklch(0.72 0.22 295/0.3)}
.icon.green{background:oklch(0.78 0.17 155/0.12);border-color:oklch(0.78 0.17 155/0.4)}
h1{font-size:20px;font-weight:700;margin:0 0 8px;letter-spacing:-.02em}
.sub{color:#666;font-size:14px;margin:0 0 24px;line-height:1.6}
.device-box{background:#0f0f13;border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:14px 16px;margin-bottom:16px;text-align:left;display:flex;align-items:center;gap:10px}
.device-name{font-size:14px;font-weight:600}
.device-host{font-size:12px;color:#555;margin-top:2px}
.user-chip{display:inline-flex;align-items:center;gap:7px;background:#111118;border:1px solid rgba(255,255,255,0.06);border-radius:999px;padding:4px 12px 4px 4px;margin-bottom:22px}
.user-avatar{width:24px;height:24px;border-radius:50%;object-fit:cover}
.user-avatar-init{width:24px;height:24px;border-radius:50%;background:oklch(0.72 0.22 295/0.2);display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:oklch(0.88 0.12 295)}
.user-name{font-size:12px;font-weight:500;color:#aaa}
.team-row{background:#0f0f13;border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:12px 16px;margin-bottom:20px;text-align:left;display:flex;align-items:center;gap:10px}
.team-dot{width:9px;height:9px;border-radius:50%;background:oklch(0.78 0.17 155);flex-shrink:0}
.team-name{font-size:14px;font-weight:600}
.team-role{font-size:11px;color:#555;margin-top:2px}
label{display:block;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:#555;text-align:left;margin-bottom:6px}
input[type=text]{width:100%;background:#0f0f13;border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:10px 14px;font-size:14px;color:#e8e8f0;font-family:inherit;outline:none;transition:border-color .15s;margin-bottom:8px}
input[type=text]:focus{border-color:oklch(0.72 0.22 295/0.5)}
input[type=text]::placeholder{color:#444}
.btn{background:oklch(0.72 0.22 295/0.15);border:1px solid oklch(0.72 0.22 295/0.4);color:oklch(0.88 0.12 295);border-radius:10px;padding:13px;font-size:15px;font-weight:600;cursor:pointer;width:100%;font-family:inherit;transition:background .15s;margin-bottom:0}
.btn:hover{background:oklch(0.72 0.22 295/0.28)}
.skip{display:block;margin-top:10px;font-size:12px;color:#555;cursor:pointer;background:none;border:none;width:100%;font-family:inherit;padding:6px}
.skip:hover{color:#aaa}
.hint{font-size:12px;color:#444;text-align:left;line-height:1.5;margin-bottom:20px}
.ok{color:oklch(0.78 0.17 155)}
.msg{color:#666;font-size:14px}
`;

// GET /setup/:code
router.get('/:code', (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM setup_requests WHERE code=?').get(req.params.code);
  if (!row) return res.status(404).send(errPage('Invalid or expired setup link.'));
  if (new Date(row.expires_at) < new Date()) return res.status(410).send(errPage('Setup link expired. Run: claude-tracker setup'));
  if (row.approved_at) return res.send(donePage(row.device_name, []));

  const user = getUserFromReq(req);
  if (!user) return res.redirect(`/auth/google?returnTo=/setup/${req.params.code}`);

  const teams = getUserTeams(user.id);
  const orgName = teams.length ? '' : getProfileOrgName(user.id);
  res.send(approvalPage(row, user, teams, orgName));
});

// POST /setup/:code
router.post('/:code', (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM setup_requests WHERE code=?').get(req.params.code);
  if (!row) return res.status(404).send(errPage('Invalid code.'));
  if (new Date(row.expires_at) < new Date()) return res.status(410).send(errPage('Expired. Run: claude-tracker setup'));
  if (row.approved_at) return res.send(donePage(row.device_name, []));

  const user = getUserFromReq(req);
  if (!user) return res.redirect(`/auth/google?returnTo=/setup/${req.params.code}`);

  // Reuse existing active device — machine_id is preferred (stable), hostname is fallback
  const existing = row.machine_id
    ? db.prepare('SELECT id, api_key FROM devices WHERE user_id=? AND machine_id=? AND is_active=1 LIMIT 1').get(user.id, row.machine_id)
    : row.hostname
      ? db.prepare('SELECT id, api_key FROM devices WHERE user_id=? AND hostname=? AND is_active=1 LIMIT 1').get(user.id, row.hostname)
      : null;

  let apiKey;
  if (existing) {
    apiKey = existing.api_key;
    db.prepare('UPDATE devices SET device_name=?, last_seen=CURRENT_TIMESTAMP WHERE id=?').run(row.device_name, existing.id);
  } else {
    apiKey = 'ct_' + uuidv4().replace(/-/g, '');
    try {
      db.prepare('INSERT INTO devices (user_id, device_name, hostname, machine_id, api_key) VALUES (?,?,?,?,?)').run(user.id, row.device_name, row.hostname || '', row.machine_id || null, apiKey);
    } catch (e) {
      // Unique index violation — another active device with the same hostname or
      // machine_id was created in a race. Reuse it instead. Try both keys: the
      // conflicting row may not match on machine_id (e.g. a reinstalled CLI can get
      // a fresh machine_id on the same hostname) even though machine_id was provided.
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        const raced =
          (row.machine_id && db.prepare('SELECT id, api_key FROM devices WHERE user_id=? AND machine_id=? AND is_active=1 LIMIT 1').get(user.id, row.machine_id)) ||
          (row.hostname && db.prepare('SELECT id, api_key FROM devices WHERE user_id=? AND hostname=? AND is_active=1 LIMIT 1').get(user.id, row.hostname));
        if (!raced) throw e;
        apiKey = raced.api_key;
        db.prepare('UPDATE devices SET device_name=?, last_seen=CURRENT_TIMESTAMP WHERE id=?').run(row.device_name, raced.id);
      } else {
        throw e;
      }
    }
  }
  db.prepare('UPDATE setup_requests SET approved_at=CURRENT_TIMESTAMP, api_key=?, user_id=? WHERE code=?').run(apiKey, user.id, req.params.code);

  // Create team if user has none and provided a name
  const teamName = (req.body.team_name || '').trim();
  if (teamName && !getUserTeams(user.id).length) {
    const t = db.prepare('INSERT INTO teams (name, created_by) VALUES (?,?)').run(teamName, user.id);
    db.prepare('INSERT OR IGNORE INTO team_members (team_id, user_id, role) VALUES (?,?,?)').run(t.lastInsertRowid, user.id, 'admin');
  }

  res.send(donePage(row.device_name, getUserTeams(user.id)));
});

function approvalPage(row, user, teams, orgName) {
  const avatar = user.avatar
    ? `<img class="user-avatar" src="${esc(user.avatar)}" alt="">`
    : `<div class="user-avatar-init">${esc((user.name||user.email||'?')[0].toUpperCase())}</div>`;

  const teamSection = teams.length
    ? teams.map(t => `<div class="team-row"><div class="team-dot"></div><div><div class="team-name">${esc(t.name)}</div><div class="team-role">${esc(t.role)}</div></div></div>`).join('')
    + `<p class="hint">Usage will sync to ${teams.length===1?'this team':'these teams'} automatically.</p>`
    : `<div style="text-align:left;margin-bottom:20px">
        <label for="tname">Team name</label>
        <input type="text" id="tname" name="team_name" placeholder="e.g. Engineering, Assista…" maxlength="64" value="${esc(orgName)}" autocomplete="off">
        <p class="hint">Creates a team for your organisation. Leave blank to connect without a team.</p>
       </div>`;

  const btnLabel = teams.length ? 'Connect Device' : 'Connect &amp; Create Team';

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Device — Claude Tracker</title><style>${STYLE}</style></head><body>
<div class="card">
  <div class="logo">Claude Tracker</div>
  <div class="icon"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="oklch(0.72 0.22 295)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg></div>
  <h1>Connect Device</h1>
  <p class="sub">Approve this device to sync Claude usage to your team dashboard.</p>
  <div class="device-box">
    <div style="flex:1"><div class="device-name">${esc(row.device_name)}</div>${row.hostname?`<div class="device-host">${esc(row.hostname)}</div>`:''}</div>
  </div>
  <div class="user-chip">${avatar}<div style="display:flex;flex-direction:column;line-height:1.3"><span class="user-name">${esc(user.name||user.email)}</span>${user.name&&user.email?`<span style="font-size:11px;color:#444">${esc(user.email)}</span>`:''}</div></div>
  <form method="POST">
    ${teamSection}
    <button class="btn" type="submit">${btnLabel}</button>
    ${!teams.length?`<button class="skip" type="submit" name="team_name" value="">Connect without a team</button>`:''}
  </form>
</div></body></html>`;
}

function donePage(deviceName, teams) {
  const teamLine = teams.length
    ? `<p class="sub">Syncing to <strong style="color:#e8e8f0">${esc(teams[0].name)}</strong>${teams.length>1?` +${teams.length-1} more`:''}.`
    : `<p class="sub">You can close this tab — the CLI will continue automatically.`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connected — Claude Tracker</title><style>${STYLE}</style></head><body>
<div class="card">
  <div class="logo">Claude Tracker</div>
  <div class="icon green"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="oklch(0.78 0.17 155)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>
  <h1 class="ok">Device Connected</h1>
  <p class="sub"><strong style="color:#e8e8f0">${esc(deviceName)}</strong> is now connected.</p>
  ${teamLine}</p>
</div></body></html>`;
}

function errPage(msg) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Error — Claude Tracker</title><style>${STYLE}</style></head><body>
<div class="card"><div class="logo">Claude Tracker</div><h1>Setup Error</h1><p class="msg">${esc(msg)}</p></div></body></html>`;
}

module.exports = router;

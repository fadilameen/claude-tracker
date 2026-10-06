'use strict';

const express = require('express');
const { getDb, PERIOD_EPOCH } = require('../db/database');
const { requireDeviceAuth } = require('../middleware/device-auth');
const { broadcast } = require('../lib/sse');

const router = express.Router();

let stmts = null;
function getStmts(db) {
  if (stmts) return stmts;
  stmts = {
    upsertRateLimits: db.prepare(`
      INSERT OR REPLACE INTO rate_limit_snapshots
        (device_id, session_resets_at, session_utilization, weekly_resets_at, weekly_utilization, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    // Upserts below MERGE with whatever's already stored instead of replacing it, because a
    // sync's payload only reflects the JSONL files still on disk (Claude Code prunes old
    // session files after cleanupPeriodDays). A prior sync may have captured a fuller day
    // before pruning cut it down — MAX() keeps that history instead of regressing to the
    // now-smaller rescan. See CLAUDE.md / conversation history for the FIFO-erasure bug this fixes.
    insertDaily: db.prepare(`
      INSERT INTO usage_reports
        (device_id, date, model, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
      VALUES
        (@device_id, @date, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
      ON CONFLICT(device_id, date, model) DO UPDATE SET
        input_tokens = MAX(input_tokens, excluded.input_tokens),
        output_tokens = MAX(output_tokens, excluded.output_tokens),
        cache_creation_tokens = MAX(cache_creation_tokens, excluded.cache_creation_tokens),
        cache_creation_1h_tokens = MAX(cache_creation_1h_tokens, excluded.cache_creation_1h_tokens),
        cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
        total_tokens = MAX(total_tokens, excluded.total_tokens),
        api_calls = MAX(api_calls, excluded.api_calls),
        reported_at = CURRENT_TIMESTAMP
    `),
    insertHourly: db.prepare(`
      INSERT INTO hourly_reports
        (device_id, hour_slot, model, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
      VALUES
        (@device_id, @hour_slot, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
      ON CONFLICT(device_id, hour_slot, model) DO UPDATE SET
        input_tokens = MAX(input_tokens, excluded.input_tokens),
        output_tokens = MAX(output_tokens, excluded.output_tokens),
        cache_creation_tokens = MAX(cache_creation_tokens, excluded.cache_creation_tokens),
        cache_creation_1h_tokens = MAX(cache_creation_1h_tokens, excluded.cache_creation_1h_tokens),
        cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
        total_tokens = MAX(total_tokens, excluded.total_tokens),
        api_calls = MAX(api_calls, excluded.api_calls)
    `),
    insertWindow: db.prepare(`
      INSERT INTO usage_periods
        (device_id, window_start, window_end, model, project, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
      VALUES
        (@device_id, @window_start, @window_end, @model, @project, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
      ON CONFLICT(device_id, window_start, model) DO UPDATE SET
        window_end = excluded.window_end,
        project = excluded.project,
        input_tokens = MAX(input_tokens, excluded.input_tokens),
        output_tokens = MAX(output_tokens, excluded.output_tokens),
        cache_creation_tokens = MAX(cache_creation_tokens, excluded.cache_creation_tokens),
        cache_creation_1h_tokens = MAX(cache_creation_1h_tokens, excluded.cache_creation_1h_tokens),
        cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
        total_tokens = MAX(total_tokens, excluded.total_tokens),
        api_calls = MAX(api_calls, excluded.api_calls)
    `),
    // Sessions are keyed whole (device_id, session_id): a pruned session vanishes from the
    // payload entirely rather than shrinking, so plain REPLACE is safe here (no MAX needed).
    insertSession: db.prepare(`
      INSERT OR REPLACE INTO sessions
        (device_id, session_id, project, branch, model, first, last, duration_min, turns, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens)
      VALUES
        (@device_id, @session_id, @project, @branch, @model, @first, @last, @duration_min, @turns, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens)
    `),
    insertMinute: db.prepare(`
      INSERT INTO minute_reports
        (device_id, minute_slot, model, input_tokens, output_tokens, cache_creation_tokens, cache_creation_1h_tokens, cache_read_tokens, total_tokens, api_calls)
      VALUES
        (@device_id, @minute_slot, @model, @input_tokens, @output_tokens, @cache_creation_tokens, @cache_creation_1h_tokens, @cache_read_tokens, @total_tokens, @api_calls)
      ON CONFLICT(device_id, minute_slot, model) DO UPDATE SET
        input_tokens = MAX(input_tokens, excluded.input_tokens),
        output_tokens = MAX(output_tokens, excluded.output_tokens),
        cache_creation_tokens = MAX(cache_creation_tokens, excluded.cache_creation_tokens),
        cache_creation_1h_tokens = MAX(cache_creation_1h_tokens, excluded.cache_creation_1h_tokens),
        cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
        total_tokens = MAX(total_tokens, excluded.total_tokens),
        api_calls = MAX(api_calls, excluded.api_calls)
    `),
    updateDevice: db.prepare(
      'UPDATE devices SET last_seen=CURRENT_TIMESTAMP, hostname=?, platform=?, client_version=?, machine_id=IFNULL(?,machine_id) WHERE id=?'
    ),
  };
  return stmts;
}

// Track which Claude account this device is on (device_account_periods). Team usage
// is attributed by these periods, so a switch must close the old period and open a
// new one. The boundary is the device's previous last_seen — the last sync confirmed
// on the old account — so the error is at most one sync interval (admins can adjust).
// A missing account_uuid (failed profile fetch) never touches the periods.
function recordAccountPeriod(db, device, profile) {
  if (!profile.account_uuid) return;
  const nowSlot = new Date().toISOString().replace('T', ' ').slice(0, 16);
  db.transaction(() => {
    const open = db.prepare('SELECT id, account_uuid, account_name FROM device_account_periods WHERE device_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1').get(device.id);
    if (open && open.account_uuid === profile.account_uuid) {
      if (profile.name && profile.name !== open.account_name) {
        db.prepare('UPDATE device_account_periods SET account_name = ? WHERE id = ?').run(profile.name, open.id);
      }
      return;
    }
    const insert = db.prepare("INSERT INTO device_account_periods (device_id, account_uuid, account_name, started_at, ended_at, source) VALUES (?, ?, ?, ?, NULL, 'sync')");
    const hasAny = db.prepare('SELECT 1 FROM device_account_periods WHERE device_id = ? LIMIT 1').get(device.id);
    if (!hasAny) {
      // First profile ever from this device: its history so far is assumed to be on this account.
      insert.run(device.id, profile.account_uuid, profile.name || null, PERIOD_EPOCH);
      return;
    }
    // Switch (or periods all closed by an admin): never start before the latest period ends.
    let boundary = device.last_seen ? String(device.last_seen).replace('T', ' ').slice(0, 16) : nowSlot;
    const latest = db.prepare('SELECT MAX(COALESCE(ended_at, started_at)) AS t FROM device_account_periods WHERE device_id = ?').get(device.id).t;
    if (latest && boundary < latest) boundary = latest;
    if (open) db.prepare('UPDATE device_account_periods SET ended_at = ? WHERE id = ?').run(boundary, open.id);
    insert.run(device.id, profile.account_uuid, profile.name || null, boundary);
  })();
}

router.post('/', requireDeviceAuth, (req, res) => {
  const db = getDb();
  const device = req.device;
  const { daily_usage, hourly_usage, usage_periods, session_windows: _legacy_sw, minute_reports, sessions, rate_limits, hostname, platform, profile, client_version } = req.body;
  const windowsData = usage_periods || _legacy_sw; // accept both old and new clients

  if (!Array.isArray(daily_usage)) {
    return res.status(400).json({ error: 'daily_usage must be an array' });
  }

  const { upsertRateLimits, insertDaily, insertHourly, insertWindow, insertMinute, insertSession, updateDevice } = getStmts(db);

  const runAll = db.transaction((daily, hourly, windows, sess, rl, minutes) => {
    const { machine_id } = req.body;
    updateDevice.run(hostname || device.hostname, platform || device.platform, client_version || null, machine_id || null, device.id);
    if (Array.isArray(daily) && daily.length) {
      for (const row of daily) {
        insertDaily.run({
          device_id: device.id,
          date: row.date,
          model: row.model,
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
          total_tokens: row.total_tokens || 0,
          api_calls: row.api_calls || 0,
        });
      }
    }
    if (Array.isArray(hourly) && hourly.length) {
      for (const row of hourly) {
        insertHourly.run({
          device_id: device.id,
          hour_slot: row.hour_slot,
          model: row.model,
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
          total_tokens: row.total_tokens || 0,
          api_calls: row.api_calls || 0,
        });
      }
    }
    if (Array.isArray(windows) && windows.length) {
      for (const row of windows) {
        insertWindow.run({
          device_id: device.id,
          window_start: row.window_start,
          window_end: row.window_end,
          model: row.model,
          project: row.project || '',
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
          total_tokens: row.total_tokens || 0,
          api_calls: row.api_calls || 0,
        });
      }
    }
    if (Array.isArray(sess) && sess.length) {
      for (const row of sess) {
        insertSession.run({
          device_id: device.id,
          session_id: row.session_id,
          project: row.project || '',
          branch: row.branch || '',
          model: row.model,
          first: row.first,
          last: row.last,
          duration_min: row.duration_min || 0,
          turns: row.turns || 0,
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
        });
      }
    }
    if (Array.isArray(minutes) && minutes.length) {
      for (const row of minutes) {
        insertMinute.run({
          device_id: device.id,
          minute_slot: row.minute_slot,
          model: row.model,
          input_tokens: row.input_tokens || 0,
          output_tokens: row.output_tokens || 0,
          cache_creation_tokens: row.cache_creation_tokens || 0,
          cache_creation_1h_tokens: row.cache_creation_1h_tokens || 0,
          cache_read_tokens: row.cache_read_tokens || 0,
          total_tokens: row.total_tokens || 0,
          api_calls: row.api_calls || 0,
        });
      }
    }
    if (rl && rl.fetched_at) {
      upsertRateLimits.run(
        device.id,
        rl.session_resets_at || null,
        rl.session_utilization != null ? rl.session_utilization : null,
        rl.weekly_resets_at || null,
        rl.weekly_utilization != null ? rl.weekly_utilization : null,
        rl.fetched_at
      );
    }
  });

  runAll(daily_usage, hourly_usage, windowsData, sessions, rate_limits, minute_reports);

  // Auto-link Claude account/org and auto-join the matching team.
  if (profile && device.user_id) {
    try {
      recordAccountPeriod(db, device, profile);
    } catch (e) { console.error('[account-periods] record failed:', e.message); }
    try {
      db.prepare(
        'UPDATE users SET claude_account_uuid = ?, claude_org_uuid = ?, claude_org_name = ?, claude_account_name = ?, claude_account_email = ? WHERE id = ?'
      ).run(profile.account_uuid || null, profile.org_uuid || null, profile.org_name || null, profile.name || null, profile.email || null, device.user_id);

      // Teams are keyed per Claude ACCOUNT. An org holds many accounts, so the
      // account match is the only precise one — the org match below can never be
      // more than a guess and is deliberately kept unreachable in the normal case.
      let team = null;
      if (profile.account_uuid) {
        team = db.prepare('SELECT id, claude_account_name FROM teams WHERE claude_account_uuid = ? LIMIT 1').get(profile.account_uuid);
        if (team && profile.name && profile.name !== team.claude_account_name) {
          db.prepare('UPDATE teams SET claude_account_name = ?, claude_account_email = ? WHERE id = ?').run(profile.name || null, profile.email || null, team.id);
        }
        // No team yet for this Claude account → create one, so the user lands in a
        // team of their own rather than falling through to the org match and being
        // dropped into an unrelated team that merely shares their organization.
        // They join as 'member', never 'admin': syncing must not hand a regular
        // user ownership of a team, which is what 8a15530 set out to prevent.
        if (!team) {
          const teamName = String(profile.name || profile.email || profile.org_name || 'Team').slice(0, 80);
          try {
            const info = db.prepare(
              'INSERT INTO teams (name, created_by, claude_account_uuid, claude_account_name, claude_account_email, claude_org_uuid, claude_org_name) VALUES (?,?,?,?,?,?,?)'
            ).run(teamName, device.user_id, profile.account_uuid, profile.name || null, profile.email || null, profile.org_uuid || null, profile.org_name || null);
            team = { id: info.lastInsertRowid };
          } catch (_) {
            // Race: a concurrent sync created it first (idx_teams_account_uuid is
            // UNIQUE) — adopt the existing one.
            team = db.prepare('SELECT id FROM teams WHERE claude_account_uuid = ? LIMIT 1').get(profile.account_uuid);
          }
        }
      }
      // Only reachable when the client sent a profile with no account_uuid at all.
      // Join on org ONLY when that org holds exactly one team, so there is nothing
      // to guess between: a bare `LIMIT 1` here returned whichever row the scan hit
      // first and silently placed users in an arbitrary same-org team.
      if (!team && profile.org_uuid) {
        const orgTeams = db.prepare('SELECT id, claude_org_name FROM teams WHERE claude_org_uuid = ? ORDER BY id LIMIT 2').all(profile.org_uuid);
        if (orgTeams.length === 1) {
          team = orgTeams[0];
          if (!team.claude_org_name && profile.org_name) {
            db.prepare('UPDATE teams SET claude_org_name = ? WHERE id = ?').run(profile.org_name, team.id);
          }
        }
      }
      if (team) {
        db.prepare('INSERT OR IGNORE INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)').run(team.id, device.user_id, 'member');
      }
    } catch (_) {}
  }

  broadcast('data_updated', { device_id: device.id });
  res.json({ ok: true, rows: daily_usage.length, hourly_rows: Array.isArray(hourly_usage) ? hourly_usage.length : 0, window_rows: Array.isArray(windowsData) ? windowsData.length : 0, minute_rows: Array.isArray(minute_reports) ? minute_reports.length : 0 });
});

module.exports = router;

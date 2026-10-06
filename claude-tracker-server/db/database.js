'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data.db');

let db;

const MIGRATIONS = [
  "CREATE INDEX IF NOT EXISTS idx_minute_reports_device_slot ON minute_reports(device_id, minute_slot)",
  // Add limit columns to teams (idempotent via try-catch)
  `ALTER TABLE teams ADD COLUMN session_limit_tokens INTEGER DEFAULT 0`,
  `ALTER TABLE teams ADD COLUMN weekly_limit_tokens INTEGER DEFAULT 0`,
  `ALTER TABLE teams ADD COLUMN weekly_reset_weekday INTEGER DEFAULT 2`,
  `ALTER TABLE teams ADD COLUMN weekly_reset_time TEXT DEFAULT '00:00'`,
  `ALTER TABLE usage_periods ADD COLUMN project TEXT DEFAULT ''`,
  // Client version tracking
  `ALTER TABLE devices ADD COLUMN client_version TEXT`,
  // Claude account/org linking for auto-team-join
  `ALTER TABLE users ADD COLUMN claude_account_uuid TEXT`,
  `ALTER TABLE users ADD COLUMN claude_org_uuid TEXT`,
  `ALTER TABLE users ADD COLUMN claude_org_name TEXT`,
  `ALTER TABLE teams ADD COLUMN claude_org_uuid TEXT`,
  `ALTER TABLE teams ADD COLUMN claude_org_name TEXT`,
  // Deactivate duplicate active devices — keep oldest (min id) per user+hostname.
  // Runs as UPDATE so it is idempotent and safe to re-run.
  `UPDATE devices SET is_active=0 WHERE is_active=1 AND hostname!='' AND id NOT IN (SELECT MIN(id) FROM devices WHERE is_active=1 AND hostname!='' GROUP BY user_id, hostname)`,
  // DB-level guard: only one active device per user+hostname (partial index).
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_active_hostname ON devices(user_id, hostname) WHERE is_active=1 AND hostname!=''`,
  `ALTER TABLE devices ADD COLUMN machine_id TEXT`,
  `ALTER TABLE setup_requests ADD COLUMN machine_id TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_active_machine_id ON devices(user_id, machine_id) WHERE is_active=1 AND machine_id IS NOT NULL AND machine_id!=''`,
  // Claude account display name + email from oauth profile
  `ALTER TABLE users ADD COLUMN claude_account_name TEXT`,
  `ALTER TABLE users ADD COLUMN claude_account_email TEXT`,
  // Link a team to a specific shared Claude ACCOUNT (not the whole org)
  `ALTER TABLE teams ADD COLUMN claude_account_uuid TEXT`,
  `ALTER TABLE teams ADD COLUMN claude_account_name TEXT`,
  `ALTER TABLE teams ADD COLUMN claude_account_email TEXT`,
  // One team per shared Claude account — guards auto-create against races
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_account_uuid ON teams(claude_account_uuid) WHERE claude_account_uuid IS NOT NULL`,
  // Client-reported command execution result (e.g. did update_client actually succeed)
  `ALTER TABLE commands ADD COLUMN result TEXT`,
  `ALTER TABLE commands ADD COLUMN result_message TEXT`,
  `ALTER TABLE commands ADD COLUMN result_at DATETIME`,
  // Which Claude account each device was on, and when. Team usage counts a row only
  // inside a period on the team's account — membership alone over-counts people who
  // switched accounts (their whole history landed in every team they ever joined).
  `CREATE TABLE IF NOT EXISTS device_account_periods (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    account_uuid TEXT NOT NULL,
    account_name TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    source TEXT DEFAULT 'sync',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dap_device ON device_account_periods(device_id, started_at)`,
];

// Earliest possible period start — "this device's whole history so far".
const PERIOD_EPOCH = '0000-01-01 00:00';

// One-time seed of device_account_periods from what the DB already knows.
// - Never switched (0–1 account teams): one open period covering all history, so
//   their team totals are exactly unchanged.
// - Switched (2+ account teams): history is chained by team-join time — each
//   auto-join happened on the first sync from that account, so it marks the switch.
//   If they've since gone back to an earlier account (current account ≠ last team
//   joined), the return time is unknown: it's set to now and logged for an admin to
//   correct in Admin → Account periods.
// Users whose client never sent a profile get no periods (membership-only fallback).
function seedAccountPeriods(db) {
  if (db.prepare('SELECT 1 FROM device_account_periods LIMIT 1').get()) return;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const users = db.prepare('SELECT id, name, email, claude_account_uuid, claude_account_name FROM users WHERE claude_account_uuid IS NOT NULL').all();
  const joinsStmt = db.prepare(`
    SELECT t.claude_account_uuid AS account_uuid, t.claude_account_name AS account_name, t.name AS team_name, tm.added_at
    FROM team_members tm JOIN teams t ON t.id = tm.team_id
    WHERE tm.user_id = ? AND t.claude_account_uuid IS NOT NULL
    ORDER BY tm.added_at, tm.id
  `);
  const devicesStmt = db.prepare('SELECT id FROM devices WHERE user_id = ?');
  const insert = db.prepare(`INSERT INTO device_account_periods (device_id, account_uuid, account_name, started_at, ended_at, source) VALUES (?, ?, ?, ?, ?, 'seed')`);
  let count = 0;
  db.transaction(() => {
    for (const u of users) {
      const joins = joinsStmt.all(u.id);
      let chain;
      if (joins.length < 2) {
        chain = [{ account_uuid: u.claude_account_uuid, account_name: u.claude_account_name, from: PERIOD_EPOCH }];
      } else {
        chain = joins.map((j, i) => ({ account_uuid: j.account_uuid, account_name: j.account_name, from: i === 0 ? PERIOD_EPOCH : String(j.added_at).slice(0, 16) }));
        const last = chain[chain.length - 1];
        if (last.account_uuid !== u.claude_account_uuid) {
          chain.push({ account_uuid: u.claude_account_uuid, account_name: u.claude_account_name, from: now });
          console.warn(`[account-periods] user ${u.id} ${u.name} <${u.email}> moved back to ${u.claude_account_name} at an unknown time (seeded as ${now}) — set the real date in Admin → Account periods`);
        }
        console.warn(`[account-periods] user ${u.id} ${u.name} seeded from team joins: ${chain.map(c => `${c.account_name} @${c.from}`).join(' → ')}`);
      }
      for (const d of devicesStmt.all(u.id)) {
        chain.forEach((c, i) => {
          insert.run(d.id, c.account_uuid, c.account_name, c.from, i < chain.length - 1 ? chain[i + 1].from : null);
          count++;
        });
      }
    }
  })();
  console.log(`[account-periods] seeded ${count} device period(s)`);
}

function getDb() {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = OFF'); // off during schema migration
    // Rebuild hourly_reports if it has the old schema (missing hour_slot)
    const cols = db.pragma('table_info(hourly_reports)');
    if (cols.length && !cols.some(c => c.name === 'hour_slot')) {
      db.exec('DROP TABLE IF EXISTS hourly_reports');
    }
    db.pragma('foreign_keys = ON');
    const _swExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_windows'").get();
    const _upExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_periods'").get();
    if (_swExists && !_upExists) {
      db.exec('ALTER TABLE session_windows RENAME TO usage_periods');
    } else if (_swExists && _upExists) {
      db.exec('INSERT OR IGNORE INTO usage_periods SELECT * FROM session_windows');
      db.exec('DROP TABLE session_windows');
    }
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    db.exec(schema);

    // Rebuild sessions table if it still has the old UNIQUE(device_id, session_id, model) —
    // tighter constraint UNIQUE(device_id, session_id) prevents double rows when model
    // name changes between syncs for the same session.
    const sessSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'").get();
    if (sessSql && sessSql.sql.includes('session_id, model')) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL,
          project TEXT DEFAULT '',
          branch TEXT DEFAULT '',
          model TEXT NOT NULL,
          first TEXT NOT NULL,
          last TEXT NOT NULL,
          duration_min INTEGER DEFAULT 0,
          turns INTEGER DEFAULT 0,
          input_tokens INTEGER DEFAULT 0,
          output_tokens INTEGER DEFAULT 0,
          cache_creation_tokens INTEGER DEFAULT 0,
          cache_creation_1h_tokens INTEGER DEFAULT 0,
          cache_read_tokens INTEGER DEFAULT 0,
          UNIQUE(device_id, session_id)
        );
        INSERT OR IGNORE INTO sessions_new SELECT * FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_new RENAME TO sessions;
        CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_last ON sessions(last);
      `);
    }
    for (const migration of MIGRATIONS) {
      try { db.exec(migration); } catch (_) { /* column already exists */ }
    }
    try { seedAccountPeriods(db); } catch (e) { console.error('[account-periods] seed failed:', e.message); }
  }
  return db;
}

module.exports = { getDb, PERIOD_EPOCH };

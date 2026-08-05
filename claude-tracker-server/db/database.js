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
];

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
  }
  return db;
}

module.exports = { getDb };

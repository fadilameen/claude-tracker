'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data.db');

let db;

const MIGRATIONS = [
  // Add limit columns to teams (idempotent via try-catch)
  `ALTER TABLE teams ADD COLUMN session_limit_tokens INTEGER DEFAULT 0`,
  `ALTER TABLE teams ADD COLUMN weekly_limit_tokens INTEGER DEFAULT 0`,
  `ALTER TABLE teams ADD COLUMN weekly_reset_weekday INTEGER DEFAULT 2`,
  `ALTER TABLE teams ADD COLUMN weekly_reset_time TEXT DEFAULT '00:00'`,
  `ALTER TABLE session_windows ADD COLUMN project TEXT DEFAULT ''`,
  // Client version tracking
  `ALTER TABLE devices ADD COLUMN client_version TEXT`,
  // Claude account/org linking for auto-team-join
  `ALTER TABLE users ADD COLUMN claude_account_uuid TEXT`,
  `ALTER TABLE users ADD COLUMN claude_org_uuid TEXT`,
  `ALTER TABLE users ADD COLUMN claude_org_name TEXT`,
  `ALTER TABLE teams ADD COLUMN claude_org_uuid TEXT`,
  `ALTER TABLE teams ADD COLUMN claude_org_name TEXT`,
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
    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    db.exec(schema);
    for (const migration of MIGRATIONS) {
      try { db.exec(migration); } catch (_) { /* column already exists */ }
    }
  }
  return db;
}

module.exports = { getDb };

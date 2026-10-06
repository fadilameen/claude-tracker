CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  google_id TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  avatar TEXT,
  is_admin INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  hostname TEXT,
  machine_id TEXT,
  platform TEXT,
  api_key TEXT UNIQUE NOT NULL,
  last_seen DATETIME,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS usage_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER REFERENCES devices(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cache_creation_1h_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  api_calls INTEGER DEFAULT 0,
  reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(device_id, date, model)
);

CREATE TABLE IF NOT EXISTS commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  delivered_at DATETIME
);

CREATE INDEX IF NOT EXISTS idx_commands_device ON commands(device_id, delivered_at);

CREATE INDEX IF NOT EXISTS idx_usage_reports_date ON usage_reports(date);
CREATE INDEX IF NOT EXISTS idx_usage_reports_device ON usage_reports(device_id);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
CREATE INDEX IF NOT EXISTS idx_devices_api_key ON devices(api_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_active_hostname ON devices(user_id, hostname) WHERE is_active=1 AND hostname!='';
-- idx_devices_active_machine_id created via migration (needs ALTER TABLE to run first on existing DBs)

CREATE TABLE IF NOT EXISTS hourly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  hour_slot TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cache_creation_1h_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  api_calls INTEGER DEFAULT 0,
  UNIQUE(device_id, hour_slot, model)
);

CREATE INDEX IF NOT EXISTS idx_hourly_reports_slot ON hourly_reports(hour_slot);
CREATE INDEX IF NOT EXISTS idx_hourly_reports_device ON hourly_reports(device_id);

CREATE TABLE IF NOT EXISTS usage_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  model TEXT NOT NULL,
  project TEXT DEFAULT '',
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cache_creation_1h_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  api_calls INTEGER DEFAULT 0,
  UNIQUE(device_id, window_start, model)
);

CREATE INDEX IF NOT EXISTS idx_usage_periods_start ON usage_periods(window_start);
CREATE INDEX IF NOT EXISTS idx_usage_periods_device ON usage_periods(device_id);

CREATE TABLE IF NOT EXISTS sessions (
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
CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_sessions_last ON sessions(last);

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  session_limit_tokens INTEGER DEFAULT 0,
  weekly_limit_tokens INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS team_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(team_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members(user_id);

CREATE TABLE IF NOT EXISTS rate_limit_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  session_resets_at TEXT,
  session_utilization REAL,
  weekly_resets_at TEXT,
  weekly_utilization REAL,
  fetched_at TEXT NOT NULL,
  UNIQUE(device_id)
);

CREATE INDEX IF NOT EXISTS idx_rls_device ON rate_limit_snapshots(device_id);
CREATE INDEX IF NOT EXISTS idx_rls_fetched ON rate_limit_snapshots(fetched_at);

CREATE TABLE IF NOT EXISTS setup_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  hostname TEXT,
  machine_id TEXT,
  device_name TEXT NOT NULL,
  api_key TEXT,
  user_id INTEGER REFERENCES users(id),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  approved_at DATETIME,
  expires_at DATETIME NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_setup_requests_code ON setup_requests(code);

CREATE TABLE IF NOT EXISTS minute_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  minute_slot TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cache_creation_1h_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  api_calls INTEGER DEFAULT 0,
  UNIQUE(device_id, minute_slot, model)
);

CREATE INDEX IF NOT EXISTS idx_minute_reports_slot ON minute_reports(minute_slot);
CREATE INDEX IF NOT EXISTS idx_minute_reports_device ON minute_reports(device_id);
CREATE INDEX IF NOT EXISTS idx_minute_reports_device_slot ON minute_reports(device_id, minute_slot);

-- Which Claude account each device was on, and when ('YYYY-MM-DD HH:MM' UTC, ended_at NULL = current).
-- Team usage counts a device's rows only inside periods on the team's account.
CREATE TABLE IF NOT EXISTS device_account_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  account_uuid TEXT NOT NULL,
  account_name TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  source TEXT DEFAULT 'sync',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_dap_device ON device_account_periods(device_id, started_at);

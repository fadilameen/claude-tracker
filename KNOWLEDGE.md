# Claude Tracker — Project Knowledge Base

## What Is This

**Claude Tracker** is a two-part system to collect and visualize Claude Code token usage
across an entire team, hosted on AWS.

```
claude-tracker (npm)      → installed per machine, collects local token data, syncs to server
claude-tracker-server     → AWS Node.js server, Google OAuth, admin dashboard
```

---

## Problem Being Solved

- Team uses Claude Max plan (flat subscription, not pay-per-token)
- Claude Code installed on multiple machines across team
- No visibility into which user/machine uses most tokens
- No central view of team-wide usage patterns
- Context fills up fast — sessions hitting rate limits

---

## Architecture Decisions

### Client: npm package

**Distribution:**
```bash
npm install -g github:fadilameen/claude-tracker
```

**Scheduling:** cron (user-level, no root needed)
- Linux: crontab entry
- macOS: `~/Library/LaunchAgents/com.claudetracker.plist`

**Why cron over real-time file watcher:**
JSONL files change every few seconds during active sessions — would spam server.
Cron every 15 min is sufficient — token counts per day don't need second-level precision.

**Why not real-time push from server:**
Clients are behind NAT/firewall — server can't reach them. Clients poll on schedule instead.

### Server: Node.js + Express on AWS Linux

- SQLite — simple, no separate DB server, sufficient for team scale
- Google OAuth — team already has Google accounts, no password management
- JWT sessions for dashboard
- API keys for device authentication

---

## How Token Data Works

Claude Code writes session logs to:
```
~/.claude/projects/**/*.jsonl
```

Each JSONL line is one API call. `assistant` type records contain:
```json
{
  "type": "assistant",
  "timestamp": "2026-06-10T10:00:00Z",
  "message": {
    "model": "claude-sonnet-4-6",
    "usage": {
      "input_tokens": 1234,
      "output_tokens": 567,
      "cache_read_input_tokens": 890000,
      "cache_creation_input_tokens": 12000
    }
  }
}
```

### Subagent Double-Counting Problem

Top-level session files AND subagent files both exist:
```
~/.claude/projects/PROJECT/SESSION_ID.jsonl               ← parent session
~/.claude/projects/PROJECT/SESSION_ID/subagents/agent-X.jsonl  ← subagent
```

Reading all files recursively counts subagent tokens twice — parent aggregates them
AND subagent file has them individually.

**Fix:** Deduplicate by `message.id` across all files. If same message ID seen in
both parent and subagent file, count once only. This is how ccusage handles it correctly.

### Reference Tool (ccusage)

Located at: `/home/cybrosys/My-Projects/claude-usage/ccusage`
- Rust + TS, v20.0.9 — most accurate local JSONL analyzer
- Proper subagent dedup via `message.id` + `request_id` + `is_sidechain` flag
- Use as reference for `scanner.js` implementation

---

## Client Package Structure

```
claude-tracker/
  package.json
  bin/
    claude-tracker.js      ← CLI entry (#!/usr/bin/env node)
  lib/
    scanner.js             ← reads ~/.claude/projects/*.jsonl, deduplicates
    reporter.js            ← POST aggregated data to server
    setup.js               ← interactive setup wizard, writes config + cron
    config.js              ← read/write ~/.claude-tracker/config.json
  README.md
```

### CLI Commands

```bash
claude-tracker setup      # interactive: server URL, API key, device name, interval
claude-tracker sync       # manual one-time sync (also called by cron)
claude-tracker status     # show last sync time, config, connection test
claude-tracker uninstall  # remove cron entry + config
```

### Config File: `~/.claude-tracker/config.json`

```json
{
  "server_url": "https://your-aws-server.com",
  "api_key": "ct_xxxxxxxxxxxx",
  "device_name": "cybrosys-laptop",
  "sync_interval_minutes": 15
}
```

### Cron Entry (written by setup)

```
*/15 * * * * /usr/local/bin/claude-tracker sync >> ~/.claude-tracker/sync.log 2>&1
```

### Data Payload Sent to Server

```json
{
  "api_key": "ct_xxxxxxxxxxxx",
  "device_name": "cybrosys-laptop",
  "hostname": "cybrosys",
  "platform": "linux",
  "reported_at": "2026-06-10T10:00:00Z",
  "daily_usage": [
    {
      "date": "2026-06-10",
      "model": "claude-sonnet-4-6",
      "input_tokens": 13091,
      "output_tokens": 157981,
      "cache_creation_tokens": 1260058,
      "cache_read_tokens": 29769676,
      "total_tokens": 31200806,
      "api_calls": 245
    }
  ]
}
```

---

## Server Structure

```
claude-tracker-server/
  package.json
  server.js
  routes/
    auth.js                ← Google OAuth (Passport.js)
    report.js              ← POST /api/report (device key auth)
    devices.js             ← GET/POST/DELETE /api/devices
    api.js                 ← GET /api/stats/*
  middleware/
    auth.js                ← JWT session middleware
    device-auth.js         ← API key validation middleware
  db/
    schema.sql
    database.js            ← better-sqlite3 wrapper
  public/
    index.html             ← login page
    dashboard.html         ← admin dashboard
    js/dashboard.js        ← Chart.js charts
    css/style.css
  .env.example
  README.md
```

### Database Schema

```sql
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  google_id TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  avatar TEXT,
  is_admin INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE devices (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  device_name TEXT NOT NULL,
  hostname TEXT,
  platform TEXT,
  api_key TEXT UNIQUE NOT NULL,
  last_seen DATETIME,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE usage_reports (
  id INTEGER PRIMARY KEY,
  device_id INTEGER REFERENCES devices(id),
  date TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_creation_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  api_calls INTEGER DEFAULT 0,
  reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(device_id, date, model)
);
```

### API Endpoints

```
GET  /auth/google                 ← OAuth redirect
GET  /auth/google/callback        ← OAuth callback
GET  /auth/logout

POST /api/report                  ← device reports usage (API key auth)
GET  /api/devices                 ← list user's devices (JWT auth)
POST /api/devices                 ← register new device → returns api_key
DELETE /api/devices/:id           ← revoke device key

GET  /api/stats/summary           ← admin: all users summary
GET  /api/stats/user/:id          ← per-user breakdown
GET  /api/stats/daily             ← daily totals across all users
GET  /api/stats/models            ← per-model breakdown
```

### Admin Dashboard Views

- Overview: total tokens today / week / all time, active users count
- Per-user table: each user, their devices, tokens per day/week
- Per-model chart: sonnet vs opus vs haiku usage across team
- Per-device: which machine is heaviest
- Timeline: daily token usage chart (Chart.js)
- Device management: revoke keys, see last sync time

---

## Auth Flow (Step by Step)

```
1. Admin sets ADMIN_EMAILS=email@gmail.com in server .env

2. User visits https://your-server.com
   → clicks "Login with Google"
   → Google OAuth consent
   → account auto-created in DB
   → JWT session cookie set

3. User goes to "My Devices" → "Add Device"
   → server generates api_key (ct_xxxxx)
   → shown once, user copies it

4. User runs on their machine:
   claude-tracker setup
   → Enter server URL: https://your-server.com
   → Enter API key: ct_xxxxx
   → Device name: [auto-detected hostname]
   → Sync interval: 15 (minutes)
   → Cron entry written ✓

5. Every 15 min: cron runs claude-tracker sync
   → reads JSONL files, deduplicates
   → aggregates by date + model
   → POSTs to /api/report
   → server validates key → finds user → upserts usage_reports

6. Admin logs in → dashboard shows all users, all devices, all usage
```

---

## Google OAuth Setup (Before Deployment)

1. Go to `console.cloud.google.com`
2. Create project → APIs & Services → Credentials
3. Create OAuth 2.0 Client ID (Web application)
4. Authorized redirect URI: `https://your-server.com/auth/google/callback`
5. Copy Client ID + Secret → server `.env`

### Server .env

```env
GOOGLE_CLIENT_ID=xxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-xxxx
SESSION_SECRET=random-long-string-min-32-chars
ADMIN_EMAILS=youremail@gmail.com
PORT=3000
BASE_URL=https://your-server.com
```

---

## Build Checklist

### Phase 1: Client (claude-tracker npm package)
- [ ] `lib/scanner.js` — JSONL reader with message_id dedup
- [ ] `lib/reporter.js` — HTTP POST to server
- [ ] `lib/setup.js` — interactive setup + cron installation
- [ ] `lib/config.js` — config read/write
- [ ] `bin/claude-tracker.js` — CLI entry point
- [ ] `package.json` — bin field, dependencies
- [ ] cron install for Linux
- [ ] launchd plist for macOS
- [ ] README with install + setup instructions

### Phase 2: Server (claude-tracker-server)
- [ ] Express app + SQLite schema
- [ ] Google OAuth (Passport.js + passport-google-oauth20)
- [ ] JWT session middleware
- [ ] POST /api/report endpoint
- [ ] Device management endpoints
- [ ] Admin stats API endpoints
- [ ] Admin dashboard HTML/JS/CSS + Chart.js
- [ ] .env config + .env.example
- [ ] AWS deployment guide

---

## Key Decisions Summary

| Decision | Choice |
|----------|--------|
| Client type | npm package (github install) |
| Client scheduling | cron (user-level) |
| Client language | Node.js |
| Server | Node.js + Express |
| Database | SQLite (better-sqlite3) |
| Auth | Google OAuth (Passport.js) |
| Subagent dedup | message_id dedup across files |
| Report granularity | Per day per model |
| Sync interval | 15 min (configurable) |

---

## Notes

- Team is on **Claude Max plan** — flat subscription, NOT pay-per-token
- Real concern = rate limits (messages per 5 hours), not cost
- Cache reads = ~97% of all tokens — main reason context fills fast
- `/clear` between tasks reduces context buildup significantly

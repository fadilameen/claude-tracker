# CLAUDE.md

This file provides guidance to Claude Code when working with this repository.

## Commands

```bash
# Server (run from claude-tracker-server/)
npm start          # production
npm run dev        # node --watch (auto-restart on file change)

# Client sync (run on a team member's machine)
node bin/claude-tracker.js sync
node bin/claude-tracker.js status

# Inspect live DB (inside Docker on assista)
docker exec claude-tracker node -e "
const {getDb}=require('/app/claude-tracker-server/db/database');
const db=getDb();
// example: db.prepare('SELECT DISTINCT model FROM hourly_reports').all()
"

# Deploy (code is baked into Docker image — restart alone is NOT enough)
cd /home/ubuntu/deploy/claude-tracker
docker compose build --no-cache && docker compose up -d
```

## Architecture

Two separate packages in one repo:

**`/` — npm client** (`claude-team-tracker`, v1.2.0+)
- `lib/scanner.js` — reads `~/.claude/projects/**/*.jsonl`, deduplicates, aggregates per-minute/hourly/daily/session/window data
- `lib/reporter.js` — POSTs aggregated payload to server
- `lib/poller.js` — handles server-pushed `rescan` commands
- `lib/setup.js` — interactive setup wizard (config + cron/launchd install)
- `bin/claude-tracker.js` — CLI entry: `setup`, `sync`, `status`, `uninstall`
- Default sync interval: `sync_interval_minutes: 10`

**`claude-tracker-server/` — Express server (port 3050)**
- `routes/report.js` → `POST /api/report` — ingests client payload into SQLite
- `routes/teams.js` → `GET /api/teams/*` — team leaderboards, session windows, device list
- `routes/api.js` → `GET /api/stats/*` — global leaderboard, rolling windows (requireAuth)
- `routes/auth.js` → Google OAuth, JWT cookie (`SESSION_SECRET`)
- `routes/devices.js` → device CRUD
- `routes/admin.js` → admin-only user/device management (`ADMIN_EMAILS` env var)
- `db/database.js` — better-sqlite3 singleton, WAL mode, auto-migrations on startup
- `public/dashboard.html` — team dashboard (inline JS, no bundler)
- `public/leaderboard.html` — personal leaderboard
- `public/teams.html` — team limits/usage view

## SQLite Tables

| Table | Grain | Primary use |
|-------|-------|-------------|
| `minute_reports` | per-(device, minute_slot, model) | **primary** — exact window queries, intra-hour charts |
| `hourly_reports` | per-(device, hour_slot, model) | fallback when minute_reports empty (pre-v1.2.0 clients) |
| `usage_reports` | per-(device, date, model) | all-time/multi-day leaderboard |
| `usage_periods` | per-(device, window_start, model) | inactivity-window detection (renamed from session_windows) |
| `sessions` | per-(device, session_id) | chat session list, Active Model (15m) |
| `rate_limit_snapshots` | per-device (UPSERT) | 5h + weekly rate-limit windows per account |
| `devices` | per-device | device registry, `is_active` flag |
| `users` | per-user | Google OAuth profile, `claude_account_uuid` |
| `teams` / `team_members` | per-team | membership, token limits |

## Data Accuracy — minute_reports is Primary

Every endpoint that serves session/weekly/rolling-window usage uses **`minute_reports` as primary, `hourly_reports` as fallback**:

- `/:id/limits-usage` — 5h session window + weekly window, exact minute boundaries
- `/:id/window?hours=N` — rolling N-hour window
- `/:id/hourly` — usage-over-time chart (minute resolution when available, hourly otherwise)
- `/api/stats/leaderboard-windows` — global session + weekly leaderboard
- `/api/stats/window?hours=N` — global rolling window

**`minute_reports` is empty until clients update to v1.2.0.** Fallback to `hourly_reports` is automatic — no manual intervention needed.

## Three Concepts Called "Session" — Do Not Confuse

| Name | Table | Meaning |
|------|-------|---------|
| Chat session | `sessions` | One VS Code / Claude Code chat (lifetime totals) |
| Usage period | `usage_periods` | Inactivity-bounded window detected by scanner |
| Rate limit period | `rate_limit_snapshots` | Anthropic's 5h rolling window (`session_resets_at`) |

API responses use `period_users` / `period_start` (not `session_users` / `session_start`) for rate-limit windows.

## Scanner (`lib/scanner.js`)

Port of ccusage's Rust logic. Key invariants:
- Line filter: only lines containing `"usage":{` are parsed
- Dedup: `exactMap` keyed on `(messageId, requestId)`; `sidechainMap` on `messageId`. Non-sidechain beats sidechain; more tokens wins ties.
- Cache split: `ephemeral_5m_input_tokens` → `cache_creation` (priced at cache_write rate); `ephemeral_1h_input_tokens` → `cache_creation_1h` (priced at cache_write × 1.6). Falls back to `cache_creation_input_tokens` when `usage.cache_creation` absent.
- `getModel(entry)`: appends `-fast` suffix if `usage.speed === 'fast'`

`scanFull()` returns:
```js
{ all_models, daily_by_model, hourly_by_model, sessions_all, usage_periods, minute_reports, generated_at }
```

`minute_reports` row shape: `{ minute_slot, model, turns, input, output, cache_read, cache_creation, cache_creation_1h }`

## Cost Calculation — Server-Side

Costs computed server-side in `aggregateCosts()` in `routes/teams.js`. Uses `getModelPrices(model)` which:
1. Exact match in `MODEL_PRICES`
2. Strips `-fast` suffix, tries again
3. Family-prefix fallback: `includes('opus')` → opus, `includes('sonnet')` → sonnet, etc.
4. `DEFAULT_MODEL_PRICES` (sonnet rates) as last resort

This means future models (`claude-opus-4-9`, `claude-haiku-4-6-20260101`, etc.) automatically resolve to correct family pricing without code changes.

## Per-Team Rate-Limit Windows

Each team's session/weekly window comes from `rate_limit_snapshots ORDER BY fetched_at DESC LIMIT 1` filtered to that team's devices. Teams with members on different Claude accounts may have split windows — `LIMIT 1` picks the most-recently-reported device's window.

## Auth

JWT cookie (`token`) signed with `SESSION_SECRET`. `requireAuth` in `middleware/auth.js`. `requireAdmin` checks `is_admin` from JWT. `ADMIN_EMAILS` env var controls admin access.

## Frontend Conventions

HTML files are self-contained (inline JS, no bundler). Chart.js 4.4 from CDN. OKLCH colors throughout — do not convert to hex/rgb. `glass-card` CSS class for section cards. `tlParseUTC(s)` parses `'YYYY-MM-DD HH:MM'` as UTC → local Date.

## Environment

```
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
SESSION_SECRET=
ADMIN_EMAILS=
PORT=3050
BASE_URL=https://tracker.clawodoo.com
```

DB lives in Docker named volume `ct-data` — persists across rebuilds. Never in the image itself.

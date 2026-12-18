# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Server (run from claude-tracker-server/)
npm start          # production
npm run dev        # node --watch (auto-restart on file change)

# Verify scanner output against ccusage reference
node -e "const s=require('./lib/scanner');const d=s.scanFull();console.log(JSON.stringify({models:d.all_models,days:d.daily_by_model.length,sessions:d.sessions_all.length},null,2))"

# Inspect SQLite DB directly
sqlite3 claude-tracker-server/data.db "SELECT date, model, total_tokens FROM usage_reports ORDER BY date DESC LIMIT 20;"

# Manual sync (client)
node bin/claude-tracker.js sync
```

## Architecture

Two separate packages in one repo:

**`/` — npm client** (`claude-tracker` CLI)
- `lib/scanner.js` — reads `~/.claude/projects/**/*.jsonl`, deduplicates, aggregates
- `lib/reporter.js` — POSTs aggregated data to server
- `lib/setup.js` — interactive wizard that writes config + installs cron/launchd
- `bin/claude-tracker.js` — CLI entry point, installed as `claude-team-tracker` (`setup`, `sync`, `poll`, `daemon`, `status`, `uninstall`)
- `lib/poller.js` — long-poll daemon for server commands; `lib/rate-limits.js` — Anthropic OAuth usage/profile

**`claude-tracker-server/` — Express server**
- `server.js` — Express setup, route mounting, static files from `public/`
- `routes/data.js` → `GET /api/usage/data`, `POST /api/usage/rescan` — serves scanner output directly (reads local JSONL, no DB involved)
- `routes/api.js` → `GET /api/stats/*` — reads from SQLite (summary/daily/models admin-only; leaderboard/window/me any user)
- `routes/report.js` → `POST /api/report` — device clients write usage to SQLite
- `routes/auth.js` → Google OAuth via Passport.js, sets JWT cookie
- `routes/devices.js` → device CRUD (register, list, revoke)
- `db/database.js` — better-sqlite3 singleton, initialises schema on first run
- `routes/teams.js`, `routes/admin.js`, `routes/commands.js`, `routes/setup.js`, `routes/events.js` (SSE via `lib/sse.js`)
- `public/` — `index.html` (login), `dashboard.html`, `teams.html`, `team-management.html`, `leaderboard.html`, `admin.html` (all JS inline, no bundler)

Human-facing docs: `README.md`, `docs/ARCHITECTURE.md`, `docs/API.md`, `docs/DEPLOYMENT.md`. Production compose: `deploy/docker-compose.prod.yml`.

## Two data paths — do not confuse them

**Path A — server-local JSONL** (single-host only, no DB):
`/api/usage/data` calls `lib/scanner.scanFull()` on the server machine's own `~/.claude/projects/` (30s cache in `routes/data.js`). Only meaningful when server and Claude Code share a machine — prod does not mount `~/.claude`. `dashboard.html` does **not** use it: it reads `/api/usage/my-data`, which returns the same `scanFull()` shape built from SQLite for the signed-in user's devices.

**Path B — multi-device → SQLite → admin** (team view):
`claude-team-tracker sync` on each engineer's machine POSTs aggregated daily/hourly/minute rows + sessions to `POST /api/report`. The admin dashboard at `admin.html` reads `/api/stats/*` which queries SQLite. Dashboard, teams, leaderboard and admin pages all read from here.

**Team attribution — membership ≠ usage.** A user joins every team whose Claude account they sync from (auto-join in `routes/report.js`) and is never removed, so team queries must not count usage by membership alone. `device_account_periods` records which account each device was on and when (`'YYYY-MM-DD HH:MM'` UTC, `ended_at` NULL = current); `report.js` opens/closes periods on account switch. Every usage query in `routes/teams.js` filters through `inTeamAccount(dev, ts)` (bind `@acct` = `teams.claude_account_uuid`); devices with no periods (clients that never send a profile) fall back to membership-only. Super admins correct history in Admin → Account Periods.

## Scanner (`lib/scanner.js`)

Direct JavaScript port of ccusage's Rust logic (`adapter/claude/mod.rs`, `paths.rs`). **Do not rewrite from scratch — verify changes against ccusage output.**

Key invariants:
- Only lines containing the literal substring `"usage":{` are parsed (line filter)
- Dedup is two-level: `exactMap` keyed on `(messageId, requestId)`, `sidechainMap` keyed on `messageId`. Non-sidechain beats sidechain; more tokens wins ties.
- Cache creation is split: `ephemeral_5m_input_tokens` (c5m) priced at `cache_write` rate; `ephemeral_1h_input_tokens` (c1h) priced at `input × 2`. Fall back to `cache_creation_input_tokens` when `usage.cache_creation` object absent.
- `<synthetic>` model entries are filtered out of `all_models`

`scanFull()` returns: `{ all_models, daily_by_model, hourly_by_model, sessions_all, generated_at }`

`daily_by_model` row shape: `{ day, model, input, output, cache_read, cache_creation, cache_creation_1h, turns }`

`sessions_all` row shape: `{ session_id, project, branch, model, first, last, last_date, duration_min, turns, input, output, cache_read, cache_creation, cache_creation_1h }`

## Cost calculation

Cost is computed in the browser (dashboard.html / leaderboard.html), plus server-side for team cost breakdowns in `routes/teams.js`. Formula:

```js
(inp * p.input + out * p.output + cr * p.cache_read + cc * p.cache_write + (cc1h||0) * p.input * 2) / 1e6
```

`PRICING` table in dashboard.html is the primary source of truth — update there if model prices change (official rates: https://platform.claude.com/docs/en/about-claude/pricing). `isBillable(model)` returns false for non-Claude models; those rows show `—` cost. Pricing is duplicated in `leaderboard.html` (`PRICING`) and server-side in `routes/teams.js` (`MODEL_PRICES`, team cost breakdowns) and `routes/api.js` (`_MODEL_PRICES`, admin stats) — keep all four in sync.

## Auth

JWT cookie (`token`) — signed with `SESSION_SECRET`. `requireAuth` middleware in `middleware/auth.js`. Admin routes use `requireAdmin` (checks `is_admin` from JWT payload). Google OAuth callback in `routes/auth.js` upserts user into `users` table and sets cookie. `ADMIN_EMAILS` env var controls who gets `is_admin=1`.

## Frontend conventions

All HTML pages in `public/` are self-contained (no bundler, no external JS except Chart.js 4.4 CDN and Google Fonts). Design system uses OKLCH colors throughout — do not convert to hex/rgb. `glass-card` CSS class is the base for all section cards. Sidebar layout: 240px sticky sidebar + flex-1 main (hidden below `768px`, replaced by `.mobile-nav`). User avatar always prefers `me.avatar` (Google photo URL) over initials fallback.

## Environment

Server `.env` (never commit):
```
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
SESSION_SECRET=
ADMIN_EMAILS=
PORT=3050
BASE_URL=http://localhost:3050
```

Data file: `claude-tracker-server/data.db` (SQLite, gitignored). Created automatically on first start.

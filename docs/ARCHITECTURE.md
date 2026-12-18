# Architecture

This document describes how Claude Tracker collects, stores and presents Claude Code usage. For setup and usage, see the [README](../README.md).

## Contents

1. [Overview](#overview)
2. [Client](#client)
3. [Scanner and deduplication](#scanner-and-deduplication)
4. [Report ingestion](#report-ingestion)
5. [Data model](#data-model)
6. [Cost model](#cost-model)
7. [Team attribution](#team-attribution)
8. [Command channel and live updates](#command-channel-and-live-updates)
9. [Authentication and roles](#authentication-and-roles)
10. [Frontend](#frontend)
11. [Design decisions](#design-decisions)

---

## Overview

```
┌─────────────── engineer machine ───────────────┐        ┌──────────── server ────────────┐
│                                                │        │                                │
│  ~/.claude/projects/**/*.jsonl ──► scanner.js  │        │  POST /api/report ──► SQLite   │
│                                       │        │ report │        ▲                │      │
│  cron (every 10 min) ──► sync ── reporter.js ──┼───────►│        │                ▼      │
│                                                │        │  /api/stats, /api/teams,       │
│  systemd/launchd ──► daemon ◄── poller.js ◄────┼────────┤  /api/usage/my-data  ──► HTML  │
│                                                │ long-  │  GET /api/commands  (29 s)     │
│  ~/.claude/.credentials.json ──► rate-limits.js│ poll   │  GET /api/events    (SSE)      │
│                    │                           │        │                                │
└────────────────────┼───────────────────────────┘        └────────────────────────────────┘
                     ▼
            api.anthropic.com (OAuth usage + profile)
```

There are two cooperating processes per machine:

| Process | Trigger | Job |
|---|---|---|
| `sync` | cron (Linux) or launchd `StartInterval` (macOS), every `sync_interval_minutes` (default 10) | Scan logs, fetch rate limits and profile, `POST /api/report` |
| `daemon` | `systemd --user` service (Linux) or launchd KeepAlive agent (macOS) | Long-poll `GET /api/commands` and run whatever the server queues |

## Client

| Module | Purpose |
|---|---|
| `bin/claude-tracker.js` | CLI dispatcher: `setup`, `sync`, `poll`, `daemon`/`poll-daemon`, `status`, `uninstall` |
| `bin/postinstall.js` | On a **global** install, runs `setup` on first install or refreshes the schedule on upgrade. Non-global installs never touch the schedule. |
| `lib/config.js` | Reads and writes `~/.claude-tracker/config.json` (`server_url`, `api_key`, `device_name`, `sync_interval_minutes`) and the machine ID |
| `lib/setup.js` | Browser pairing flow and scheduler installation (`reinstallCron`) |
| `lib/scanner.js` | JSONL parsing, deduplication and aggregation |
| `lib/reporter.js` | Builds the report payload and uploads it |
| `lib/rate-limits.js` | `GET api.anthropic.com/api/oauth/usage` and `/api/oauth/profile`, authenticated with the local Claude Code OAuth token. The profile is cached for 24 h in `~/.claude/claude-tracker-profile.json`. |
| `lib/poller.js` | Runs commands: `rescan`, `notification` (desktop notification via `node-notifier`) and `update_client` |

### Pairing flow

1. `setup` calls `POST /api/devices/request-setup` with the device name, hostname and machine ID. The server returns a short-lived code and a `/setup/:code` URL.
2. The user opens the URL, signs in with Google and approves the device. That links the device to their account.
3. The CLI polls `GET /api/devices/setup-status/:code` every 3 s, for up to 10 min, until it receives the device API key.
4. The config is written, the scheduler is installed and a first sync runs.

## Scanner and deduplication

`lib/scanner.js` is a direct JavaScript port of ccusage's Rust adapter (`adapter/claude/mod.rs`, `paths.rs`). **Don't rewrite it from scratch.** Check any change against ccusage output.

Invariants:

- **Line filter:** only lines containing the literal substring `"usage":{` are parsed.
- **Two-level deduplication:**
  - `exactMap` is keyed on `(message.id, requestId)`.
  - `sidechainMap` is keyed on `message.id`.
  - A non-sidechain entry beats a sidechain one, and on a tie the entry with more tokens wins.
  - This stops subagent transcripts (`<session>/subagents/*.jsonl`) from double-counting tokens already present in the parent session.
- **Cache-creation split:**
  - `usage.cache_creation.ephemeral_5m_input_tokens` is priced at the cache-write rate.
  - `ephemeral_1h_input_tokens` is priced at 2× input.
  - When the `cache_creation` object is absent, the scanner falls back to `cache_creation_input_tokens`.
- `<synthetic>` model entries are excluded from `all_models`.

`scanFull()` returns `{ all_models, daily_by_model, hourly_by_model, sessions_all, generated_at }`. `buildReportData()` returns the shapes the reporter uploads: daily, hourly, minute, session windows and sessions.

## Report ingestion

`POST /api/report` (`routes/report.js`) is authenticated by the device API key (`middleware/device-auth.js`, which reads `api_key` from the body, the `X-API-Key` header or the query string). It does the following:

1. Updates the device's `last_seen`, `client_version`, hostname and platform.
2. **Merges** usage rows instead of replacing them. Claude Code prunes old session files (`cleanupPeriodDays`), so a later scan can see less history than an earlier one. The upserts keep the `MAX()` of stored and incoming values so history never shrinks.
3. Stores a rate-limit snapshot and the Claude profile.
4. Opens or closes `device_account_periods` when the device's Claude account changes, and auto-joins the user to the team bound to that account.
5. Broadcasts `data_updated` over SSE so open dashboards refresh.

## Data model

SQLite via `better-sqlite3`. `db/schema.sql` creates the tables, and `db/database.js` applies additive `ALTER TABLE` migrations on every boot.

| Table | Contents |
|---|---|
| `users` | Google identity, `is_admin` |
| `devices` | Owner, name, hostname, machine ID, API key, `last_seen`, client version, active flag |
| `setup_requests` | Pending and approved pairing codes |
| `usage_reports` | Per device × day × model token totals (`UNIQUE(device_id, date, model)`) |
| `hourly_reports` | Per device × hour × model |
| `minute_reports` | Per device × minute × model (client v1.2.0+), used for rolling 5-hour windows |
| `usage_periods` | Session windows (start, end, project) |
| `sessions` | Per-session totals: project, branch, model, turns, tokens |
| `rate_limit_snapshots` | 5-hour and 7-day utilisation and reset times per device |
| `teams` | Team, bound Claude account UUID, session and weekly token limits, weekly reset schedule |
| `team_members` | User ↔ team with `role` (`member` / `admin`) |
| `device_account_periods` | Which Claude account a device was on, and when (`'YYYY-MM-DD HH:MM'` UTC, `ended_at` NULL = current) |
| `commands` | Queued commands per device, plus their results |

## Cost model

Costs are calculated per model in USD per million tokens:

```js
(input * p.input + output * p.output + cache_read * p.cache_read
 + cache_5m * p.cache_write + cache_1h * p.input * 2) / 1e6
```

The pricing table is defined in **four places that must stay in sync**:

| File | Table | Used by |
|---|---|---|
| `public/dashboard.html` | `PRICING` (primary source of truth) | personal dashboard |
| `public/leaderboard.html` | `PRICING` | leaderboard |
| `routes/teams.js` | `MODEL_PRICES` | team cost breakdowns |
| `routes/api.js` | `_MODEL_PRICES` | admin stats |

Lookup order: exact model ID, then the ID without its `-fast` suffix, then the longest matching prefix, then a family fallback (`opus`/`sonnet`/`haiku`/`fable`/`mythos` priced as the latest known generation), then the default. Non-Claude models are not billable and show `—`. Official rates: <https://platform.claude.com/docs/en/about-claude/pricing>.

## Team attribution

**Membership is not usage.** A user is auto-joined to every team whose Claude account they have synced from and is never removed automatically. Counting team usage by membership alone would therefore credit a team with work done on other accounts.

Every usage query in `routes/teams.js` filters through `inTeamAccount(dev, ts)`, using the `@acct` binding (`teams.claude_account_uuid`). A row counts for a team only if the device was on the team's Claude account at that timestamp, according to `device_account_periods`. Devices with no periods (old clients that never sent a profile) fall back to membership only. Admins can correct the history in **Admin → Account Periods**.

## Command channel and live updates

- **Commands (server → client):** `GET /api/commands` is a long-poll request held for up to 29 s. Commands are queued by:
  - *Sync now* (`/api/commands/sync-mine`, `/api/teams/:id/sync`);
  - notifications (`/api/commands/broadcast`, `/api/admin/notify-users`, `/api/teams/:id/notify`);
  - client updates (`/api/commands/update-all`, `/api/admin/update-clients`, `/api/teams/:id/update-clients`).

  The client acknowledges each one with `POST /api/commands/:id/result`.
- **Live UI (server → browser):** `GET /api/events` is a server-sent events stream (`lib/sse.js`). Pages refresh when `data_updated` arrives.
- **`update_client`** runs `npm install -g claude-team-tracker@<version>` from the **npm registry**, re-points the scheduler at the new global copy and exits. systemd or launchd then restarts the daemon. If no version is given, it installs `@latest`.
  - ⚠️ **Not working right now.** npm took the package down on 2026-12-03. `@latest` now resolves to the `0.0.1-security` placeholder, and a pinned version no longer exists. `POST /api/admin/update-clients` queues the command without a version, so it would install the placeholder and break the targeted clients.

## Authentication and roles

| Actor | Mechanism | Middleware |
|---|---|---|
| Browser user | Google OAuth (Passport) → JWT in the `token` cookie, signed with `SESSION_SECRET` | `requireAuth` |
| Admin | `is_admin` in the JWT, granted to emails listed in `ADMIN_EMAILS` | `requireAdmin` (`requireSuperAdmin` is an alias) |
| Team member / team admin | `team_members.role` | `requireTeamMember`, `requireTeamAdmin` |
| Device | Per-device API key issued at pairing | `requireDeviceAuth` |

## Frontend

All pages in `claude-tracker-server/public/` are self-contained HTML with inline JS. There is no bundler. The only external resources are Chart.js 4.4 and Google Fonts from CDNs.

- The design system uses **OKLCH** colours throughout. Don't convert them to hex or RGB.
- `glass-card` is the base class for section cards.
- The layout is a 240 px sticky sidebar plus a flexible main area. Below 768 px the sidebar is replaced by `.mobile-nav`.
- Avatars prefer the Google photo URL (`me.avatar`) and fall back to initials.

The personal dashboard reads `GET /api/usage/my-data`, which is built from SQLite for the signed-in user's devices. `GET /api/usage/data` scans the *server machine's own* `~/.claude/projects` instead. It is only meaningful for single-host setups where the server and Claude Code share a machine.

## Design decisions

| Decision | Choice | Rationale |
|---|---|---|
| Collection | Scheduled scan (10 min) instead of a file watcher | JSONL files change every few seconds during a session. Usage doesn't need second-level precision. |
| Server → client | Long-poll instead of push | Clients sit behind NAT or firewalls and the server can't reach them. |
| Storage | SQLite | One file and no DB server. Plenty for team scale. |
| Identity | Google OAuth | The team already has Google accounts, so there are no passwords to manage. |
| Report granularity | Day, hour and minute per model, plus sessions | Daily for history, minute for rolling 5-hour rate-limit windows. |
| Dedup | `message.id` + `requestId` with sidechain preference | Matches ccusage. Prevents counting subagent tokens twice. |

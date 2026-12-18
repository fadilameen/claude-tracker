# Claude Tracker

Team-wide usage tracking for [Claude Code](https://claude.com/claude-code).

A lightweight client runs on each engineer's machine. It reads the local Claude Code session logs, removes duplicate entries and sends token counts, sessions and rate-limit status to a self-hosted server. The server adds Google sign-in, personal and team dashboards, a leaderboard and an admin console.

- **Accurate counts.** The scanner is a JavaScript port of [ccusage](https://github.com/ryoppippi/ccusage)'s deduplication logic, so subagent and sidechain messages are counted once.
- **Cost estimates.** Costs are calculated per model from official Claude API pricing, including 5-minute and 1-hour cache writes.
- **Rate-limit visibility.** The tracker shows each device's 5-hour and 7-day utilisation, taken from the account's Claude OAuth usage endpoint.
- **Teams.** Usage is attributed to a team by the Claude account it came from, not just by membership (see [Team attribution](docs/ARCHITECTURE.md#team-attribution)).
- **Remote control.** Admins can trigger syncs and push desktop notifications through a long-poll command channel. Remote client updates are disabled (see [Known issues](#known-issues)).

---

## Contents

- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Client: installing on a machine](#client-installing-on-a-machine)
- [Server: self-hosting](#server-self-hosting)
- [What data leaves your machine](#what-data-leaves-your-machine)
- [Development](#development)
- [Known issues](#known-issues)
- [Documentation](#documentation)
- [License](#license)

---

## Architecture

```mermaid
flowchart LR
  subgraph Machine["Engineer machine"]
    JSONL["~/.claude/projects/**/*.jsonl"]
    CRED["~/.claude/.credentials.json"]
    CLI["claude-team-tracker<br/>cron sync + daemon"]
    JSONL --> CLI
    CRED -->|OAuth token| CLI
  end

  CLI -->|"POST /api/report<br/>device API key"| API
  CLI <-->|"GET /api/commands<br/>long-poll"| API
  CLI -->|rate limits, profile| ANT["api.anthropic.com"]

  subgraph Server["claude-tracker-server (Express)"]
    API["REST API"] --> DB[("SQLite")]
    API --> SSE["SSE /api/events"]
  end

  Browser["Browser<br/>dashboard · teams · leaderboard · admin"] -->|Google OAuth + JWT cookie| API
  SSE --> Browser
```

| Component | Responsibility |
|---|---|
| `lib/scanner.js` | Parses Claude Code JSONL logs, deduplicates messages and aggregates usage by day, hour, minute and session |
| `lib/reporter.js` | Sends the aggregated report to `POST /api/report` |
| `lib/rate-limits.js` | Fetches 5-hour and 7-day utilisation plus the account profile from Anthropic's OAuth endpoints |
| `lib/poller.js` | Long-poll daemon that runs server commands (rescan, notify) |
| `lib/setup.js` | Pairs the device with the server in the browser and installs cron/systemd (Linux) or launchd (macOS) |
| `claude-tracker-server/` | Express 5 API, Google OAuth (Passport), SQLite (`better-sqlite3`), static frontend |

Full details, including the data model, deduplication rules, cost formula and team attribution, are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Repository layout

```
.
├── bin/                      # Client CLI entry point + npm postinstall hook
├── lib/                      # Client library (also used by the server)
│   ├── scanner.js            #   JSONL scanner — port of ccusage, verify changes against it
│   ├── reporter.js           #   report upload
│   ├── poller.js             #   command long-poll daemon
│   ├── rate-limits.js        #   Anthropic OAuth usage + profile
│   ├── setup.js              #   pairing wizard + scheduler install
│   └── config.js             #   ~/.claude-tracker/config.json
├── assets/                   # Client notification icon
├── claude-tracker-server/    # Server
│   ├── server.js             #   Express app + route mounting
│   ├── routes/               #   API routes (report, teams, stats, admin, …)
│   ├── middleware/           #   auth.js (JWT, admin, team roles), device-auth.js (API key)
│   ├── db/                   #   schema.sql + database.js (migrations on boot)
│   ├── lib/sse.js            #   server-sent events broadcaster
│   └── public/               #   self-contained HTML pages (no bundler)
├── deploy/
│   └── docker-compose.prod.yml   # production stack (Traefik, TLS)
├── docs/                     # Architecture, API and deployment docs
├── Dockerfile                # Server image (builds from repo root)
└── docker-compose.yml        # Local / single-host stack
```

> The client package lives at the repo root, and the server image is built from the repo root too, because the server reuses `lib/`. Deployed clients install from this root, so don't move `bin/`, `lib/` or the root `package.json` without also updating the install source, the Dockerfile and the server's `require('../../lib/...')` paths.

---

## Client: installing on a machine

**Requirements:** Node.js ≥ 18, and Claude Code already in use on the machine. Linux and macOS are supported. Windows is not supported: there is no scheduler integration for it, so you'd have to run `sync` yourself.

### Install

Releases are published as a tarball on [GitHub Releases](https://github.com/fadilameen/claude-tracker/releases). Install the latest one:

```bash
npm install -g --allow-scripts=claude-team-tracker \
  https://github.com/fadilameen/claude-tracker/releases/latest/download/claude-team-tracker.tgz
```

- **Pin a version:** use `https://github.com/fadilameen/claude-tracker/releases/download/v1.2.5/claude-team-tracker-1.2.5.tgz`. Each release page lists the SHA-256 of the tarball, so you can check it first with `sha256sum`.
- **From source instead:** `npm install -g --allow-scripts=claude-team-tracker github:fadilameen/claude-tracker`.
- **`--allow-scripts`:** npm may warn about install scripts, and newer versions can skip them unless you allow them. The flag above allows this package's `postinstall`, which starts the setup wizard. If the wizard doesn't start by itself, run `claude-team-tracker setup`.

> ⚠️ **Do not install `claude-team-tracker` from the public npm registry** (`npm i claude-team-tracker`). The registry name now holds npm's `0.0.1-security` placeholder and is no longer this tool.

**What the install does.** Be aware of this before you run it. After installing, the setup wizard:

1. asks the server for a pairing code and prints an approval URL;
2. waits while you open the URL, sign in with Google and approve the device (the code expires in 10 minutes);
3. saves `~/.claude-tracker/config.json` with a per-device API key;
4. installs a background schedule:
   - **Linux:** a crontab entry that runs `sync` every 10 minutes, and a `systemd --user` service (`claude-team-tracker.service`) for the command daemon. It also runs `loginctl enable-linger` so the service survives logout.
   - **macOS:** LaunchAgents `com.claudetracker.plist` (sync) and `com.claudetracker.poll.plist` (daemon);
5. runs a first sync.

The server can ask the daemon to rescan or show a desktop notification. It cannot install software on your machine (remote updates are disabled; see [Known issues](#known-issues)). What gets uploaded is listed under [What data leaves your machine](#what-data-leaves-your-machine).

**Update:** run the install command again. If a config already exists, the postinstall step only refreshes the schedule.

**Uninstall:**

```bash
claude-team-tracker uninstall      # removes the cron/systemd/launchd entries and ~/.claude-tracker/
npm uninstall -g claude-team-tracker
```

**Check it works:** `claude-team-tracker status` shows the server, device name, sync interval, last sync and your Claude profile.

### Commands

| Command | Description |
|---|---|
| `claude-team-tracker setup` | Pair the device and install the sync schedule and daemon |
| `claude-team-tracker sync` | Scan logs and upload a report now (this is what cron runs) |
| `claude-team-tracker status` | Show config, last sync, Claude profile and server connectivity |
| `claude-team-tracker poll` | Run a single command-poll cycle |
| `claude-team-tracker daemon` | Run the long-poll command loop in the foreground (alias `poll-daemon`) |
| `claude-team-tracker uninstall` | Remove the cron/launchd/systemd entries and `~/.claude-tracker/` |

Logs are written to `~/.claude-tracker/sync.log` and `~/.claude-tracker/poll.log`.

---

## Server: self-hosting

### 1. Google OAuth credentials

In the Google Cloud Console, create an **OAuth 2.0 Client ID** of type *Web application* with this authorised redirect URI:

```
${BASE_URL}/auth/google/callback
```

### 2. Environment

Copy `claude-tracker-server/.env.example` to `.env` and fill it in:

| Variable | Required | Description |
|---|---|---|
| `GOOGLE_CLIENT_ID` | yes | OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | yes | OAuth client secret |
| `SESSION_SECRET` | yes | Secret for signing JWT session cookies. Use a long random string. |
| `ADMIN_EMAILS` | yes | Comma-separated list of Google accounts that get admin rights |
| `BASE_URL` | yes | Public URL of the server, used for OAuth callbacks and pairing links |
| `PORT` | yes | Listen port. Set it explicitly (the Docker setup uses `3050`); the code falls back to `3000`. |
| `DB_PATH` | no | SQLite file path. Defaults to `claude-tracker-server/data.db`. |

### 3. Run

**Docker (recommended):**

```bash
docker compose up -d --build        # uses docker-compose.yml + claude-tracker-server/.env
```

The database is stored in the `ct-data` volume at `/data/data.db`. For a production deployment behind Traefik with TLS, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [`deploy/docker-compose.prod.yml`](deploy/docker-compose.prod.yml).

**Bare Node:**

```bash
cd claude-tracker-server
npm install
npm start            # or: npm run dev  (node --watch)
```

The schema is created automatically on first start, and migrations run on every boot.

### Pages

| Path | Audience | Purpose |
|---|---|---|
| `/` | everyone | Google sign-in |
| `/dashboard.html` | users | Personal usage, cost, sessions, hourly activity, rate limits, devices |
| `/teams.html` | team members | Team usage, limits, sessions, per-device breakdown |
| `/team-management.html` | team admins | Members, roles and limits |
| `/leaderboard.html` | users | Rankings by cost or tokens over rolling windows |
| `/admin.html` | admins | All users and devices, notifications, account periods |

The API reference is in [docs/API.md](docs/API.md).

---

## What data leaves your machine

On every sync the client uploads:

- **Token usage:** aggregated per day, hour and minute, per model (input, output, cache read, cache write).
- **Sessions:** session ID, **project directory name, git branch**, model, start and end times, turn count and tokens.
- **Claude account profile:** name, email, organisation and plan, read from Anthropic's OAuth profile endpoint.
- **Rate-limit utilisation:** 5-hour and 7-day.
- **Device metadata:** device name, hostname, platform and a machine ID.

The client never uploads **prompt or response content**. To fetch rate limits and the profile, it reads the local Claude Code OAuth access token from `~/.claude/.credentials.json` and calls `api.anthropic.com` directly. That token is never sent to the tracker server.

---

## Development

```bash
# Server with auto-reload
cd claude-tracker-server && npm install && npm run dev

# Client against a local server
node bin/claude-tracker.js status
node bin/claude-tracker.js sync

# Check the scanner (compare against ccusage)
node -e "const s=require('./lib/scanner');const d=s.scanFull();console.log(JSON.stringify({models:d.all_models,days:d.daily_by_model.length,sessions:d.sessions_all.length},null,2))"

# Inspect the database
sqlite3 claude-tracker-server/data.db "SELECT date, model, total_tokens FROM usage_reports ORDER BY date DESC LIMIT 20;"
```

Conventions:

- The frontend is plain HTML with inline JS, Chart.js 4.4 from a CDN and OKLCH colours. There is no build step.
- Model pricing is defined in four places that must stay in sync: `public/dashboard.html`, `public/leaderboard.html`, `routes/teams.js` and `routes/api.js`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat(teams): …`, `fix(pricing): …`).

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow.

---

## Known issues

> ⚠️ **Remote client updates are disabled.** npm took the `claude-team-tracker` package down on 2026-12-03 (the registry now serves only a `0.0.1-security` placeholder), and the update feature installed from the registry. The feature is commented out everywhere (client handler, server routes, admin and dashboard UI), and the server never hands an `update_client` command to a device. Re-enabling it needs a new distribution channel first. Search the code for `DISABLED: remote client update`.
>
> Until then, update clients by hand by re-running the [install command](#install).

---

## Documentation

| Document | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Data flow, scanner and deduplication, data model, cost model, team attribution, command channel |
| [docs/API.md](docs/API.md) | HTTP endpoints and their auth requirements |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Production layout, deploy procedure, backups, rollback |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow and conventions |
| [SECURITY.md](SECURITY.md) | Security model and how to report issues |

---

## License

[MIT](LICENSE)

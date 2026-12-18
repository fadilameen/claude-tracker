# Contributing

## Setup

```bash
git clone git@github.com:fadilameen/claude-tracker.git
cd claude-tracker
nvm use                      # Node 22 (see .nvmrc; >= 18 supported)
npm install                  # client deps
cd claude-tracker-server
cp .env.example .env         # fill in Google OAuth + secrets
npm install
npm run dev                  # http://localhost:$PORT
```

Point a client at your local server by setting `server_url` in `~/.claude-tracker/config.json` (or run `node bin/claude-tracker.js setup` against it), then run `node bin/claude-tracker.js sync`.

## Ground rules

- **Scanner (`lib/scanner.js`):** this is a port of ccusage. Check every change against ccusage output for the same `~/.claude/projects` before merging.
- **Pricing:** when model prices change, update all four tables in the same commit: `public/dashboard.html` (`PRICING`), `public/leaderboard.html` (`PRICING`), `routes/teams.js` (`MODEL_PRICES`) and `routes/api.js` (`_MODEL_PRICES`). Use official rates only.
- **Team usage queries:** filter by account period with `inTeamAccount(dev, ts)`, never by membership alone. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#team-attribution).
- **Frontend:** keep pages self-contained, with no bundler, OKLCH colours and the `glass-card` base class.
- **Layout:** `bin/`, `lib/` and the root `package.json` are the installable client, and the server image reuses `lib/`. Don't move them without updating the Dockerfile and the client install path.
- **Secrets:** never commit `.env`, `data.db` or database snapshots.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) with a scope:

```
feat(leaderboard): default to By Cost
fix(teams): attribute team usage by account period, not membership
chore(deps): …   docs: …   style(admin): …
```

Keep each commit focused on one change, and use the body to explain *why*.

## Releasing

> ⚠️ Client distribution is currently broken: the npm package was taken down on 2026-12-03, and remote client updates are disabled. The steps below update the server and the advertised version, but a new client has to be installed by hand (`npm install -g github:fadilameen/claude-tracker`). See [README → Known issues](README.md#known-issues).

1. Bump `version` in the root `package.json`. Clients report it as `client_version`, and admin "update clients" targets it.
2. Commit, then push to `main`.
3. Deploy the server as described in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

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

The client is distributed as a tarball on GitHub Releases (npm no longer hosts it; see [README → Known issues](README.md#known-issues)).

1. Bump `version` in the root `package.json` (`npm version <x.y.z> --no-git-tag-version`). Clients report it as `client_version`.
2. Commit and push to `main`.
3. Build the tarball: `npm pack --ignore-scripts`. Copy it to `claude-team-tracker.tgz` as well, because the stable name powers the `releases/latest/download/` install link.
4. Create a GitHub release `v<x.y.z>` and attach **both** files. Put the output of `sha256sum` in the release notes.
5. Deploy the server as described in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

Existing clients don't update themselves (remote update is disabled), so tell users to re-run the install command from the README.

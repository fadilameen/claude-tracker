# Security

## Reporting

Report vulnerabilities privately to the repository owner through GitHub. Please don't open a public issue.

## Model

- **Client to server:** each device authenticates with a per-device API key issued during browser-approved pairing. Revoking a device (`DELETE /api/devices/:id`) disables its key.
- **Browser to server:** Google OAuth issues a JWT in the `token` cookie, signed with `SESSION_SECRET`. Admin rights come only from `ADMIN_EMAILS`.
- **Claude credentials:** the client reads the local Claude Code OAuth token (`~/.claude/.credentials.json`) only to call `api.anthropic.com` for rate limits and the account profile. The token is never sent to the tracker server.
- **Data collected:** token counts, session metadata (including project directory and git branch names), the Claude account profile, rate-limit utilisation and device metadata. Prompt and response content is never collected. See the [README](README.md#what-data-leaves-your-machine).
- **Remote commands:** the server can make a client rescan, show a desktop notification or reinstall the client package (`update_client`). It cannot run arbitrary commands.

## Operations

- Run `npm audit --omit=dev` in both the root and `claude-tracker-server/` before each release.
- Keep `.env` and `data.db` out of version control. Both are git-ignored.

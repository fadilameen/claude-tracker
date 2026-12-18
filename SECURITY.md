# Security

## Reporting

Report vulnerabilities privately to the repository owner through GitHub. Please don't open a public issue.

## Model

- **Client to server:** each device authenticates with a per-device API key issued during browser-approved pairing. Revoking a device (`DELETE /api/devices/:id`) disables its key.
- **Browser to server:** Google OAuth issues a JWT in the `token` cookie, signed with `SESSION_SECRET`. Admin rights are *granted* through `ADMIN_EMAILS` at sign-in. **Removing an email does not revoke them**: the OAuth upsert never lowers `users.is_admin`. To revoke admin rights, set `is_admin = 0` in the database as well. Existing JWTs stay valid for up to 7 days.
- **Claude credentials:** the client reads the local Claude Code OAuth token (`~/.claude/.credentials.json`) only to call `api.anthropic.com` for rate limits and the account profile. The token is never sent to the tracker server.
- **Data collected:** token counts, session metadata (including project directory and git branch names), the Claude account profile, rate-limit utilisation and device metadata. Prompt and response content is never collected. See the [README](README.md#what-data-leaves-your-machine).
- **Remote commands:** the server can make a client rescan or show a desktop notification. The remote client-update command (`update_client`), which installed a package on the client, is disabled: the client handler is commented out and the server neither queues nor delivers it. If it is ever re-enabled, treat admin access to the server as code execution on every enrolled client.

## Known weaknesses

- **`update_client` shell string (disabled code):** the commented-out handler in `lib/poller.js` builds `npm install -g <pkg>@<version>` as a shell string. Before re-enabling, validate the version (the server-side check in `claude-tracker-server/lib/semver.js` is kept for this) and use `execFileSync` with an argument array.
- **Admin rights persist** after removal from `ADMIN_EMAILS` (see above).
- **Client distribution:** the npm registry name is a security placeholder (see [README → Known issues](README.md#known-issues)). Never point `update_client` at a registry package you don't control.

## Operations

- Run `npm audit --omit=dev` in both the root and `claude-tracker-server/` before each release.
- Keep `.env` and `data.db` out of version control. Both are git-ignored.

# Security

## Reporting

Report vulnerabilities privately to the repository owner through GitHub. Please don't open a public issue.

## Model

- **Client to server:** each device authenticates with a per-device API key issued during browser-approved pairing. Revoking a device (`DELETE /api/devices/:id`) disables its key.
- **Browser to server:** Google OAuth issues a JWT in the `token` cookie, signed with `SESSION_SECRET`. Admin rights are *granted* through `ADMIN_EMAILS` at sign-in. **Removing an email does not revoke them**: the OAuth upsert never lowers `users.is_admin`. To revoke admin rights, set `is_admin = 0` in the database as well. Existing JWTs stay valid for up to 7 days.
- **Claude credentials:** the client reads the local Claude Code OAuth token (`~/.claude/.credentials.json`) only to call `api.anthropic.com` for rate limits and the account profile. The token is never sent to the tracker server.
- **Data collected:** token counts, session metadata (including project directory and git branch names), the Claude account profile, rate-limit utilisation and device metadata. Prompt and response content is never collected. See the [README](README.md#what-data-leaves-your-machine).
- **Remote commands:** the server can make a client rescan, show a desktop notification or reinstall the client package (`update_client`). A package install runs install scripts, so **admin access to the server effectively means code execution on every enrolled client.** Protect admin accounts and the server accordingly.

## Known weaknesses

- **Shell injection in `update_client`:** `lib/poller.js` puts `payload.version` straight into an `execSync` shell string, and the server doesn't validate it as semver (`routes/commands.js` `/update-client/:deviceId`, `routes/teams.js` `/:id/update-clients`). A **team admin**, not just a server admin, can therefore run arbitrary commands on team members' machines. The fix is to validate `version` against a strict semver pattern on the server and the client, and to call `execFileSync` with an argument array.
- **Admin rights persist** after removal from `ADMIN_EMAILS` (see above).
- **Client distribution:** the npm registry name is a security placeholder (see [README → Known issues](README.md#known-issues)). Never point `update_client` at a registry package you don't control.

## Operations

- Run `npm audit --omit=dev` in both the root and `claude-tracker-server/` before each release.
- Keep `.env` and `data.db` out of version control. Both are git-ignored.

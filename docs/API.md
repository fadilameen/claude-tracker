# HTTP API

All endpoints are relative to `BASE_URL`. Request and response bodies are JSON unless noted. Routes are mounted in `claude-tracker-server/server.js`.

**Auth legend**

| Tag | Meaning |
|---|---|
| — | No authentication |
| `user` | Signed-in user (JWT `token` cookie) — `requireAuth` |
| `admin` | User whose email is in `ADMIN_EMAILS` — `requireAdmin` / `requireSuperAdmin` |
| `team-member` / `team-admin` | Role in the team given by `:id` — `requireTeamMember` / `requireTeamAdmin` (admins pass both) |
| `device` | Device API key in the `api_key` body field, the `X-API-Key` header or the `api_key` query parameter — `requireDeviceAuth` |

---

## Auth — `/auth`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/auth/google` | — | Start the Google OAuth flow |
| GET | `/auth/google/callback` | — | OAuth callback: upserts the user and sets the JWT cookie |
| GET | `/auth/logout` | — | Clear the session cookie |

## Device pairing

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/devices/request-setup` | — | Called by the CLI. Body `{ hostname, device_name, machine_id }`. Returns a pairing code and approval URL. |
| GET | `/api/devices/setup-status/:code` | — | Polled by the CLI. Returns the API key once the code is approved. |
| GET | `/setup/:code` | — | Approval page |
| POST | `/setup/:code` | — | Approve the pairing for the signed-in user |

## Devices — `/api/devices`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/devices` | user | List the current user's devices |
| POST | `/api/devices` | user | Register a device manually and return its API key |
| DELETE | `/api/devices/:id` | user | Revoke a device |

## Ingestion — `/api/report`

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/report` | device | Upload a usage report. See [Report payload](#report-payload). |

## Commands — `/api/commands`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/commands` | device | Long-poll for up to 29 s and return pending commands |
| POST | `/api/commands/:id/result` | device | Acknowledge a command with its result |
| POST | `/api/commands/sync-mine` | user | Queue a rescan on the current user's devices |
| POST | `/api/commands/update-client/:deviceId` | user | Queue a client update for one device (team admin of the owner, or admin) |
| POST | `/api/commands/update-all` | admin | Queue a rescan on every active device |
| POST | `/api/commands/broadcast` | admin | Queue a desktop notification on every active device |

## Personal data — `/api/usage`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/usage/my-data` | user | The current user's usage from SQLite, in `scanFull()` shape. Used by `dashboard.html`. |
| GET | `/api/usage/rate-limits` | user | Live rate limits fetched with the **server machine's** Claude credentials |
| GET | `/api/usage/data` | user | Scanner output for the **server machine's** `~/.claude/projects`, cached for 30 s. Only meaningful on single-host setups. |
| POST | `/api/usage/rescan` | user | Force a fresh server-side scan and refresh the `/data` cache |

## Stats and leaderboard — `/api/stats`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/stats/me` | user | Current user and their devices |
| GET | `/api/stats/user/:id` | user | Per-user daily breakdown (the user themselves or an admin) |
| GET | `/api/stats/leaderboard` | user | Per-user, per-model token totals |
| GET | `/api/stats/window?hours=N` | user | Per-user token totals over the last N hours |
| GET | `/api/stats/leaderboard-windows` | user | Rolling 5-hour and weekly leaderboards |
| GET | `/api/stats/summary` | admin | All users with token totals |
| GET | `/api/stats/daily` | admin | Daily totals across all users |
| GET | `/api/stats/models` | admin | Per-model breakdown |

## Teams — `/api/teams`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/teams` | user | Teams the user belongs to (admins see all) |
| POST | `/api/teams` | admin | Create a team |
| GET | `/api/teams/:id` | team-member | Team detail with members |
| PUT | `/api/teams/:id` | team-admin | Rename the team |
| DELETE | `/api/teams/:id` | team-admin | Delete the team |
| POST | `/api/teams/:id/members` | team-admin | Add a member by email |
| PATCH | `/api/teams/:id/members/:userId` | team-admin | Change a member's role |
| DELETE | `/api/teams/:id/members/:userId` | team-admin | Remove a member |
| PUT | `/api/teams/:id/limits` | team-admin | Set session and weekly token limits |
| GET | `/api/teams/:id/devices` | team-member | Per-device activity for team members |
| GET | `/api/teams/:id/hourly` | team-member | Today's per-user usage, at minute resolution when available |
| GET | `/api/teams/:id/window?hours=N` | team-member | Rolling-window usage |
| GET | `/api/teams/:id/limits-usage` | team-member | Rate-limit snapshot plus per-user usage for the current session and week |
| GET | `/api/teams/:id/sessions` | team-member | Merged session windows for the shared account |
| POST | `/api/teams/:id/sync` | team-member | Queue a rescan on all team devices |
| POST | `/api/teams/:id/update-clients` | team-admin | Queue a client update for outdated team devices |
| POST | `/api/teams/:id/notify` | admin | Send a desktop notification to team devices |

Every usage query in this group is filtered by account period. See [Team attribution](ARCHITECTURE.md#team-attribution).

## Admin — `/api/admin`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/admin/users` | admin | Per-user overview |
| GET | `/api/admin/devices` | admin | Per-device activity across all users |
| GET | `/api/admin/users/search?q=` | user | Find users by email or name (used when adding team members) |
| POST | `/api/admin/update-clients` | admin | Queue updates for outdated devices, or for `{ device_ids: [...] }` |
| GET | `/api/admin/update-history` | admin | Log of `update_client` commands |
| POST | `/api/admin/notify-users` | admin | Send a desktop notification to specific users' devices |
| GET | `/api/admin/account-periods[?user_id=N]` | admin | Account-period overview, or one user's devices and periods |
| PUT | `/api/admin/devices/:id/account-periods` | admin | Replace a device's periods. Body `{ periods: [{ account_uuid, started_at, ended_at \| null }] }`, times `'YYYY-MM-DD HH:MM'` UTC. The list must not be empty. |

## Events — `/api/events`

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/events` | user | Server-sent events stream. Emits `data_updated` (`{ device_id }`) after each report. |

---

## Report payload

`POST /api/report` body, as built by `lib/reporter.js`:

```jsonc
{
  "api_key": "…",
  "device_name": "laptop",
  "hostname": "laptop",
  "machine_id": "…",
  "platform": "linux",
  "client_version": "1.2.4",
  "reported_at": "2026-12-18T08:00:00.000Z",
  "daily_usage":    [ /* per day × model token totals */ ],
  "hourly_usage":   [ /* per hour × model */ ],
  "minute_reports": [ /* per minute × model */ ],
  "usage_periods":  [ /* session windows */ ],
  "sessions":       [ /* per-session totals incl. project + branch */ ],
  "rate_limits":    { /* 5h / 7d utilisation + resets */ },
  "profile":        { /* Claude account: name, email, org, plan, account uuid */ }
}
```

Usage rows are merged with the stored values using `MAX()`, so a report never reduces stored history.

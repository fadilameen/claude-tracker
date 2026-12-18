# Deployment

## Production

| | |
|---|---|
| URL | <https://tracker.clawodoo.com> |
| Host | Single VPS running Docker |
| Reverse proxy | Traefik on the external Docker network `web`, Let's Encrypt TLS (`certresolver=letsencrypt`) |
| Container | `claude-tracker` |
| Database | Docker volume `claude-tracker_ct-data` → `/data/data.db` |
| Compose file | [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) (mirror of the live file) |

### Host layout

```
/home/ubuntu/deploy/claude-tracker/
├── docker-compose.yml   # live copy of deploy/docker-compose.prod.yml
├── .env                 # secrets — never commit
├── backups/             # manual DB snapshots
└── repo/                # git clone of this repository — the Docker build context
```

> ⚠️ **Never copy repository files into the parent directory** (for example by extracting `git archive` or running `rsync` into it). That overwrites the live `docker-compose.yml` with the generic one at the repo root, which has no Traefik labels and points at a different `.env` path. Code reaches production only through `git pull` inside `repo/`.

### Deploy

```bash
ssh <prod-host> '
  set -e
  cd /home/ubuntu/deploy/claude-tracker/repo && git pull --ff-only origin main
  cd /home/ubuntu/deploy/claude-tracker      && docker compose up -d --build
'
```

`git pull` runs in `repo/`. `docker compose` runs from the **parent** directory, which holds the live stack.

### Verify

```bash
ssh <prod-host> 'docker ps --filter name=claude-tracker; docker logs --tail 20 claude-tracker'
curl -s -o /dev/null -w "%{http_code}\n" https://tracker.clawodoo.com/   # expect 200
```

Check that the deployed code matches the commit:

```bash
md5sum claude-tracker-server/routes/api.js
ssh <prod-host> 'docker exec claude-tracker md5sum routes/api.js'
```

### Backups

Take a snapshot before any risky deploy or data migration:

```bash
ssh <prod-host> 'docker exec claude-tracker node -e "
  const D=require(\"better-sqlite3\");
  new D(\"/data/data.db\").backup(\"/data/backup-$(date +%Y%m%d-%H%M%S).db\").then(()=>console.log(\"ok\"))"'
```

Snapshots stay in the `ct-data` volume, next to the live database.

### Inspect the live database

```bash
ssh <prod-host> "docker exec claude-tracker sh -c 'DB_PATH=/data/data.db node -e \"...\"'"
```

Always set `DB_PATH=/data/data.db` explicitly inside `docker exec`. Without it, `getDb()` falls back to an empty `data.db` in the working directory.

### Rollback

```bash
ssh <prod-host> '
  cd /home/ubuntu/deploy/claude-tracker/repo && git checkout <good-sha>
  cd .. && docker compose up -d --build
'
```

Afterwards, run `git checkout main` in `repo/` so the next deploy's `git pull` works again. To restore data, stop the container, copy a snapshot over `/data/data.db` (and remove its `-wal`/`-shm` files), then start the container again.

---

## Self-hosting elsewhere

- **Single host:** `docker compose up -d --build` at the repo root uses [`docker-compose.yml`](../docker-compose.yml). It publishes `PORT`, reads `claude-tracker-server/.env` and mounts `~/.claude` read-only so `/api/usage/data` can scan the host's own logs.
- **Behind a reverse proxy:** start from [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) and change the `Host()` rule and network name.

In every case:

- Set `BASE_URL` to the public URL. Pairing links and OAuth callbacks are built from it.
- Register `${BASE_URL}/auth/google/callback` as an authorised redirect URI on the Google OAuth client.
- Set `PORT` explicitly. The container is exposed on `3050`.

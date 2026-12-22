# Deploying Shelfreader on another machine

Step-by-step for running Shelfreader on a different system. Example library
path: `/mnt/ZFS/downloads/books` on your main server.

The fastest route: pull the prebuilt image from the GitHub Container
Registry — no clone, no build:

```bash
mkdir -p data
docker run -d \
  --name shelfreader \
  --restart unless-stopped \
  -p 3000:3000 \
  -v "$PWD/data:/data" \
  -v /mnt/ZFS/downloads/books:/library:ro \
  ghcr.io/lyky35/shelfreader:latest
```

Everything below explains the pieces, plus how to build from source instead.

## 1. Prerequisites on the target machine

- Linux with Docker Engine (`docker version`)
- Access to your library folder (the one containing `Books/`, `Comics/`,
  `Manga/`, `Mags/`, …) — pick one:
  - **Share it in place** (recommended, no duplication): mount the dataset
    from the main host at the same path. Read-only is fine — Shelfreader
    never writes to the library.
  - **Copy it**: `rsync -a mainhost:/mnt/ZFS/downloads/books/ ~/books/`

Sharing in place, two easy options:

```bash
# NFS (main host exports /mnt/ZFS/downloads/books)
sudo mount -t nfs -o ro mainhost:/mnt/ZFS/downloads/books /mnt/ZFS/downloads/books

# SSHFS (no server-side setup needed)
sudo sshfs -o ro mainhost:/mnt/ZFS/downloads/books /mnt/ZFS/downloads/books
```

## 2. Run it

```bash
mkdir -p data
docker run -d \
  --name shelfreader \
  --restart unless-stopped \
  -p 3000:3000 \
  -v "$PWD/data:/data" \
  -v /mnt/ZFS/downloads/books:/library:ro \
  ghcr.io/lyky35/shelfreader:latest
```

What the flags mean:

| Flag | Purpose |
|------|---------|
| `-p 3000:3000` | publish on host port 3000 (change the **left** side if taken, e.g. `-p 9000:3000`) |
| `-v "$PWD/data:/data"` | SQLite DB (users + reading progress) — keep this dir, it's your state |
| `-v /mnt/ZFS/...:/library:ro` | your books/comics/manga, mounted read-only |
| `--restart unless-stopped` | come back after reboots |

The image bakes in sensible defaults (`DATA_DIR=/data`, `LIBRARY_DIR=/library`,
`PORT=3000`), so no `-e` flags are needed. Override only if you want, e.g.
`-e SESSION_DAYS=90` or `-e GROUP_FOLDERS=letters,numbers` (force folder
names to always be treated as groupings — see the README's library layout
section).

First run:

1. Open `http://<target-ip>:3000`
2. Create your account on the login page
3. The site is up immediately; the library scan then runs in the background
   on a worker thread (1 s between titles) and the shelf fills up live.
   New titles without a synopsis are looked up automatically on a second
   worker thread. Everything lands in `docker logs`

## 3. Day-2 operations

```bash
docker logs -f shelfreader                    # watch scanning / errors
docker restart shelfreader                    # after config/mount changes
docker stop shelfreader && docker rm shelfreader  # remove (data/ stays on disk)
```

**Update to a new version:**

```bash
docker pull ghcr.io/lyky35/shelfreader:latest
docker stop shelfreader && docker rm shelfreader
docker run -d --name shelfreader --restart unless-stopped \
  -p 3000:3000 -v "$PWD/data:/data" \
  -v /mnt/ZFS/downloads/books:/library:ro \
  ghcr.io/lyky35/shelfreader:latest
```

The SQLite schema migrates itself on startup; the library index re-scans
automatically, so new folders show up after a ↻ rescan (or a restart).
Library paths are stored **relative to the mount**, so you can move the
library to a different host path (or a different machine) without losing
accounts or reading positions.

**Backup** = copy (or snapshot) the `data/` directory. Restore = put it back
and start the container; users and reading positions come back with it.

## 4. Exposing it safely

Shelfreader speaks plain HTTP with cookie sessions. On a shared network put
it behind a TLS reverse proxy (caddy/nginx/traefik), or bind to localhost and
proxy: `-p 127.0.0.1:3000:3000`.

## Troubleshooting

- **Empty library** — verify the mount inside the container:
  `docker exec shelfreader ls /library`, then hit **↻** in the web UI after
  fixing the mount.
- **Missing category folders on a read-only mount** — Shelfreader can't create
  `Books/`/`Comics/`/`Manga/`/`Mags/` inside a read-only mount; create them on the
  host side (or mount read-write).
- **SELinux hosts (Fedora/RHEL)** — bind mounts need a relabel or the
  container can't read them:
  `sudo chcon -Rt container_file_t /mnt/ZFS/downloads/books`
  (or add `:z` to the volume: `-v /mnt/ZFS/downloads/books:/library:ro,z`).
- **Port already in use** — change the host side of `-p`.
- **Progress not sticking** — check `docker logs`; the DB lives in `data/`,
  if that directory vanished you also lost accounts and positions.

## Build from source instead?

```bash
git clone https://github.com/Lyky35/shelfreader.git
cd shelfreader
docker build -t shelfreader .
docker run -d --name shelfreader --restart unless-stopped \
  -p 3000:3000 -v "$PWD/data:/data" \
  -v /mnt/ZFS/downloads/books:/library:ro shelfreader
```

The repo also ships a `docker-compose.yml` that does the same thing with
`docker compose up -d --build` (library path via a `.env` with `SR_LIBRARY=`,
port via `SR_PORT=`). Every push to `main` and every `v*` tag rebuilds and
republishes `ghcr.io/lyky35/shelfreader` automatically via GitHub Actions.
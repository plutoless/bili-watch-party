# Bilibili Watch Party

Open the homepage in an enrolled host browser and paste a public Bilibili BV link into **Create viewing**. Each new viewing opens a distinct Room URL and starts preparing the selected part. The page shows the import status and offers an in-place retry for recoverable failures.

Use **Pairing management** on the host homepage to create a one-time invitation. Open it in the guest browser and use the request code to approve the pairing as host. The guest browser can bookmark `/pair`, which opens the latest Room assigned to its active Pairing. A new Room gets the Pairing active at creation. Approval can assign the latest viewing if its guest seat has never been assigned. Revoking the pairing removes that browser's access, and rooms already assigned to it keep their original audience.

Paired Rooms show seat presence during import. For RTC playback, see [first playback](docs/rtc-first-playback.md) and the [Room lifecycle](docs/adr/0001-room-and-rtc-publication-lifecycle.md).

## Run locally

Install Node.js 24, FFmpeg and FFprobe. The server needs access to the public Bilibili API and media CDN.

```sh
npm ci
npm start
```

In a private administrator terminal, run `node src/host-enrollment.js` with the same data directory and origin settings as the running server. For Compose, run `docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" exec app node src/host-enrollment.js` against the deployment's project. Deliver the printed single-use link privately to the host and open it in the intended browser within 15 minutes. The browser returns to the homepage and can open its existing Room links. An enrolled browser automatically renews its 12-hour session, including after a backend restart. Issue a fresh link for first use, a new browser, or cleared or expired device credentials. Keep enrollment links and the data volume private.

| Environment variable | Purpose |
| --- | --- |
| `PORT` | Local server port (default 3000). |
| `DATA_DIR` | Runtime data (default `~/.bili-watch-party`). |
| `PUBLIC_ORIGIN` | Public HTTPS origin. Leave unset for local HTTP. |
| `WEB_ORIGIN` | Allowed frontend HTTPS origin for split deployments. Leave unset for single-host use. |
| `ENDED_ROOM_RETENTION_HOURS` | Retention for ended Room records and files (default 24 hours). |
| `FFMPEG_PATH` / `FFPROBE_PATH` | Optional binary paths. Defaults to PATH lookup. |

HTTPS host and guest cookies use `Secure`, `HttpOnly` and `SameSite=Strict`. Approved guests can refresh and return in the same browser until the Room ends. Keep runtime data, configuration and logs outside the repository. Each data directory belongs to one server process. Imports run sequentially and the server removes temporary files after import and on restart.

## Single-host HTTPS on Linux

1. Install Docker Engine and Compose v2 on a Linux host with access to Bilibili. Point the domain at the host and allow TCP ports 80 and 443. Verify IPv6 connectivity on both ports before publishing an AAAA record.
2. Check out the source on the server and substitute the deployment domain below. Store the configuration outside the repository with access restricted to the deployment user.

   ```sh
   mkdir -p "$HOME/.config/bili-watch-party"
   (
     umask 077
     printf 'PUBLIC_ORIGIN=%s\n' \
       'https://watch.example.org' \
       > "$HOME/.config/bili-watch-party/compose.env"
   )
   ```

3. Optionally set `WATCH_DATA_VOLUME` (default `bili-watch-party-rooms`), `WATCH_TLS_VOLUME` (default `bili-watch-party-tls`), and `ENDED_ROOM_RETENTION_HOURS`. From the repository root:

   ```sh
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" config --quiet
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" up -d --build
   ```

4. Open the host page over HTTPS. Caddy manages certificates and connects to the app over loopback in their shared network namespace. Only proxy ports 80 and 443 are published. Restrict the app volume (SQLite, temporary and finished files), Caddy volume (certificates and private keys), and configuration to administrators.
5. Upgrade both containers with `up -d --build --force-recreate`. To migrate, stop the server, copy the app volume preserving ownership and permissions, and copy the Caddy volume if reusing the domain. Verify DNS, HTTPS and import before switching traffic. Use `stop` to preserve volumes.

## Deployment and development guides

- [Production releases and recovery](docs/production-release.md) and [managed RTC updates](docs/rtc-successor-admission.md)
- [Manual split deployment and browser fixtures](docs/split-deployment.md)
- [Optional R2 public media](docs/r2-media.md)
- [Web builds](docs/web-host-candidate.md), [project workflow](AGENTS.md) and [glossary](GLOSSARY.md)

## Supported media

- The importer accepts public BV submissions such as `https://www.bilibili.com/video/BV1TDyazeEuY`. Add `?p=2` for part 2. The default is part 1. Retrying a create request returns its original Room. Submitting the same part as a new viewing creates a different Room.
- Import status progresses through queueing, download and preparation, then reports readiness or failure. Retry recoverable failures in the same Room. Repeating a retry for the displayed failed attempt starts only one new attempt.
- The importer uses publicly available separate H.264 and AAC tracks, up to 480p and 512 MiB per track.

## Validation

```sh
npm run check
npm test
```

The pairing and import browser check uses three fresh desktop WebKit contexts and a controlled local importer.

```sh
npx playwright install webkit
node --test test/pairing-browser.test.js
```

Follow the [validation rules](AGENTS.md#validation). Use independent desktop WebKit sessions for host and guest. For the older per-Room invitation and MP4 flow, use the [legacy harness](docs/split-deployment.md#legacy-invitation-harness) and [R2 acceptance guide](docs/r2-media.md#acceptance).

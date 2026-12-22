# Bilibili Watch Party

Paste a supported Bilibili BV link on the homepage to create a Room. Its management page shows import progress and offers an in-place retry for recoverable failures.

Choose **邀请搭档**, then **复制观看链接** on the lilac ticket to invite your partner. Choose **保存管理链接**, then **复制管理链接** on the locked peach ticket to keep your own seat. If the browser blocks copying, select the link on that ticket and copy it manually. Each link opens the same Room on a fresh browser or device. Opening an occupied link prompts **在这台设备继续** to transfer that seat. Both seats confirm readiness and can pause, continue or seek. The manager can also initiate Resume for a Parked Room and end playback.

See [first playback](docs/rtc-first-playback.md) and the [Room lifecycle](docs/adr/0001-room-and-rtc-publication-lifecycle.md).

## Run locally

Start with an empty data directory and install Node.js 24, FFmpeg and FFprobe. The server needs access to the public Bilibili API and media CDN.

```sh
npm ci
npm start
```

Open the React homepage at `http://127.0.0.1:3000/`. Startup builds the frontend and serves it from the same process as the API. RTC playback requires the configured runtime described in the [first playback guide](docs/rtc-first-playback.md).

| Environment variable | Purpose |
| --- | --- |
| `PORT` | Local server port (default 3000). |
| `DATA_DIR` | Runtime data (default `~/.bili-watch-party`). |
| `PUBLIC_ORIGIN` | Public HTTPS origin. Leave unset for local HTTP. |
| `WEB_ORIGIN` | Allowed frontend HTTPS origin for split deployments. Leave unset for single-host use. |
| `FFMPEG_PATH` / `FFPROBE_PATH` | Optional binary paths. Defaults to PATH lookup. |

Keep runtime data, configuration and logs outside the repository. Each data directory belongs to one server process. Imports run sequentially and the server removes temporary files after import and on restart.

## Private source cache

Rooms for the same BV and part reuse a prepared MP4. Each Room has its own seats, RTC Publication and playback position. The server first checks local media. With private storage configured, it can also restore a verified backup before trying Bilibili.

Use a dedicated private S3-compatible bucket with public access disabled. For R2, leave both public custom domains and the r2.dev endpoint disabled. Give the server credentials scoped to reading, writing and deleting objects under `bwp/private-sources/v1/`. The application manages expiry, so the bucket must retain these objects while a Room can still need them.

Set `PRIVATE_SOURCE_S3_ENDPOINT` to the HTTPS S3 API origin, `PRIVATE_SOURCE_S3_BUCKET` to the bucket name, and `PRIVATE_SOURCE_S3_ACCESS_KEY_ID` and `PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY` in the server environment. Set `PRIVATE_SOURCE_S3_REGION` to the signing region (default `auto` for R2). For the normal managed release, set these values once in the deployment account’s private `compose.env` as described in the [release guide](docs/production-release.md#release-current-main-to-managed-rtc-production). For a manual Compose deployment from this checkout, add `-f compose.private-sources.yaml` after the base Compose files. Historical public R2 delivery settings are documented separately in the [historical guide](docs/r2-media.md).

Each Room has 24 hours from video readiness to start its first playback, including when it reuses a local file. An expired Room keeps its URL and shows “房间已过期”. Create a fresh Room to watch. A Parked Room keeps its separate 24-hour window from the saved stop.

The role-link upgrade retires earlier Rooms, Pairings and enrollment credentials. Create a new Room and share its viewing link. Historical source references, reader holds and closure evidence remain subject to the existing cleanup rules.

Cleanup runs at startup and every minute. On local-only installations, a never-played MP4 can be removed when its last waiting Room expires. Watched local-only files remain for 24 hours after the latest viewing end for that BV and part. Pending imports, readers, active and resumable Rooms, and unconfirmed publisher closures protect the file. With private storage configured, the server checks the backup's length and SHA-256 before releasing local media. Room URLs and results survive file removal.

**Private S3 backups remain reusable for seven days (168 hours) after the latest viewing end for the same BV and part.** A later viewing end restarts that period. For an unplayed video, the seven days start at the first successful backup verification. Older unplayed backups with no recorded verification date get a one-time start at upgrade. Restarts and repeated verification do not extend retention. Cleanup waits for outstanding Room and reader protections. Do not expire objects by upload age in the bucket. The cache period does not extend either Room deadline or grant viewer access to the MP4.

## Mac publisher

The [Linux ARM64 publisher](native/mac/README.md) runs on Apple Silicon in Docker. After its separate cutover, the Mac downloads and processes public Bilibili videos for all Rooms and caches them on a private Docker volume for seven days. This route requires no R2 configuration. When enabled, Rooms wait for the Mac and never switch to a VPS or browser publisher.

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

3. Optionally set `WATCH_DATA_VOLUME` (default `bili-watch-party-rooms`) and `WATCH_TLS_VOLUME` (default `bili-watch-party-tls`),. From the repository root:

   ```sh
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" config --quiet
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" up -d --build
   ```

4. Open the host page over HTTPS. Caddy manages certificates and connects to the app over loopback in their shared network namespace. Only proxy ports 80 and 443 are published. Restrict the app volume (SQLite, temporary and finished files), Caddy volume (certificates and private keys), and configuration to administrators.
5. Upgrade both containers with `up -d --build --force-recreate`. To migrate, stop the server, copy the app volume preserving ownership and permissions, and copy the Caddy volume if reusing the domain. Verify DNS, HTTPS and import before switching traffic. Use `stop` to preserve volumes.

## Deployment and development guides

- [Production releases and retries](docs/production-release.md) and [managed RTC updates](docs/rtc-successor-admission.md)
- [Manual split deployment and browser fixtures](docs/split-deployment.md)
- [Web builds](docs/web-host-candidate.md), [project workflow](AGENTS.md) and [glossary](GLOSSARY.md)

## Supported media

- The importer accepts public BV submissions such as `https://www.bilibili.com/video/BV1TDyazeEuY`. Add `?p=2` for part 2. The default is part 1. Retrying a create request returns its original Room. Submitting the same part as a new viewing creates a different Room.
- Import status progresses through queueing, download and preparation, then reports readiness or failure. Retry recoverable failures in the same Room. Repeating a retry for the displayed failed attempt starts only one new attempt.
- With the native-video AMD64 bundle, the importer requests anonymous 720p and checks the selected part's complete progressive MP4 or separate video and audio. Compatible 720p and lower-resolution pictures keep their dimensions and presentation times. Each download is limited to 512 MiB and all media bodies for the import share a 1 GiB budget. Older bundles use their existing import profile.

After the download completes, the native-video importer checks both stream formats, their full packet timelines and the decoded opening. A compatible progressive MP4 stays byte-identical. Compatible separate tracks are packaged together. Inconclusive timing and audio tails receive deeper checks. A passing import finishes without a scheduled decode of the rest of the video.

If a Publication stops during playback, both links retain the Room and its last acknowledged source position for 24 hours from the interruption. If the current timeline has no reliable position, the proposed start is 00:00. A network or unknown failure can resume the original. A decoder terminal starts a local inspection of the retained source. Only an independently confirmed, repairable defect offers the host a repair. A repair keeps original quality when possible and requires a separate host choice before producing 480p. Temporary failures can be retried manually. A validated copy is attached only to this Room. Both current seats must confirm the displayed start and their receivers must be ready before playback resumes.

A CDN candidate has 30 seconds to connect, follow redirects and deliver its first media byte. After that, each nonempty chunk starts a fresh 60-second wait, allowing slow transfers to finish while freeing the worker if a transfer stalls. The importer can try the next available source after either timeout. Video, audio, redirects and alternate sources share a 30-minute wall-clock deadline from the start of track acquisition, so even a trickling source cannot keep the worker downloading indefinitely. This deadline applies to CDN requests. Once both tracks are complete, media preparation can finish.

## Validation

```sh
npm run check
npm test
```

The role-link and import browser check uses three fresh desktop WebKit contexts and a controlled local importer.

```sh
npm run build:web:local
npx playwright install webkit
node --test test/room-import-browser.test.js
```

Follow the [validation rules](AGENTS.md#validation). Use independent desktop WebKit sessions for host and guest.

# Mac publisher for every Room

The existing VPS remains the Room authority. The Mac runs an outbound Node supervisor and an independent Go publisher and reader per RTC Publication. No port, browser, Tunnel, R2 account key or Agora certificate is required on the Mac. Both seats continue to subscribe to the RTC return.

## Offline verification

On an Apple Silicon Docker host, run `native/mac/build.sh` from the repository. It creates a temporary build context, verifies both upstream archives and builds `bwp-mac:local`. A private archive cache may supply `arm.zip` and `go.zip` via `MAC_SDK_DIR`. The same SHA-256 checks apply. The SDK, media and native products stay outside Git. The separate AMD64 recipe and pins are unchanged.

Compilation, SDK comparison, control tests and the synthetic reader check run with networking disabled. The final layer checks the immutable manifest, rejects an expired native lease and reads six records through the real reader and profile process. Recheck an image with `docker run --rm --network none bwp-mac:local --check`. This does not qualify provider playback. If the toolchain or dependency versions change, review the build and verify the new manifest before updating its pin in `src/rtc-runtime.js`.

## Deployment boundary

The existing deployment stays on its original route until an explicitly approved idle cutover. Apply `compose.mac-publisher.yaml` on the VPS alongside the owned RTC configuration. Omit the private-source overlay. The API ignores legacy object-store configuration in Mac mode. The overlay requires `MAC_PUBLISHER_KEY`, a randomly generated 32-byte base64url secret shared only with the supervisor. Keep the overlay in every subsequent deployment after cutover. Never mix old and direct-import workers.

On the Mac, supply that key and `MAC_PUBLISHER_URL` from protected process configuration. Use the API's WSS origin with path `/api/mac-publisher`. The existing Caddy proxy forwards the upgrade. Use `native/mac/compose.yaml` to run one non-root supervisor with an init process, no published ports and the named volume `bwp-mac-films` at `/var/lib/bwp-mac`. Keep the volume when recreating the container. Reserve space for concurrent input tracks, prepared films and repair work. No service is installed at login.

## Direct imports and retention

At Room creation the VPS sends only the public BV identifier and part for import. The Mac runs the existing anonymous importer and FFmpeg locally. It reports metadata, download speed and bytes, processing progress, duration and a SHA-256 digest. No video or storage credentials cross the control channel. Interrupted downloads restart when the worker reconnects. Different parts proceed independently. Concurrent requests for the same part share one import.

The VPS journals the verified generation in the Room database. The Mac checks size and digest before use. A missing original can be downloaded again only if the result has the exact expected bytes. A repair is private to its Room. Leave existing backups untouched. Plan cutover and rollback when there are no active imports, readers or outstanding Ready or resumable Rooms dependent on the previous storage mode. A legacy repair or changed upstream rendition cannot be reconstructed automatically. Rolling back the overlay does not move Mac files to the VPS.

Each local file remains eligible for seven days after the last viewing end of its BV and part, or first verification if unwatched. The connected worker checks for expired files every minute and on reconnect. Readers, unexpired Rooms and pending imports protect the file. Cleanup waits during disconnection. A lost reply can leave an unregistered file, reclaimed after seven days. Partial work is cleared on failure or worker restart. The existing 24-hour first-play and Resume deadlines still apply.

All first plays and Resumes wait for the Mac. Local verification precedes the ten-second opening budget. No Room limit or admission queue is applied. Only the existing seat proofs and dispatch claim authorize release.

## Loss and recovery

Every job renews a six-second lease every two seconds. The Go sender checks local wall time and Linux BOOTTIME on entry to the SDK and exits on a stale lease or closed pipe. Source progress comes from consumed PCM on the acknowledged cursor. A missing Seek receipt invalidates that timeline. Only host-initiated Resume with both seats confirmed can create the next Publication. Unknown End receipts remain unconfirmed while the service reconciles the previous job. Failed playback can be isolated once the prior lease can no longer be used.

The deployment must remain unchanged until a separately approved real comparison has verified first picture and audio, pauses, motion gaps, lip sync, dialogue and recovery. An isolated test needs an authorized public BV and part for direct download and two independent WebKit receivers. Record staging separately from opening. Keep the worker key, channel tokens, source URLs and footage out of logs and public artifacts.

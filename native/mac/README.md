# Mac publisher for every Room

The existing VPS remains the Room authority. The Mac runs an outbound Node supervisor and an independent Go publisher and reader per RTC Publication. No port, browser, Tunnel, R2 account key or Agora certificate is required on the Mac. Both seats continue to subscribe to the RTC return.

## Offline verification

On an Apple Silicon Docker host, run `native/mac/build.sh` from the repository. It creates a temporary build context, verifies both upstream archives and builds `bwp-mac:local`. A private archive cache may supply `arm.zip` and `go.zip` via `MAC_SDK_DIR`. The same SHA-256 checks apply. The SDK, media and native products stay outside Git. The separate AMD64 recipe and pins are unchanged.

Compilation, SDK comparison, control tests and the synthetic reader check run with networking disabled. The final layer checks the immutable manifest, rejects an expired native lease and reads six records through the real reader and profile process. Recheck an image with `docker run --rm --network none bwp-mac:local --check`. This does not qualify provider playback. If the toolchain or dependency versions change, review the build and verify the new manifest before updating its pin in `src/rtc-runtime.js`.

## Deployment boundary

The existing deployment remains on its original route until an explicitly approved idle cutover. Apply `compose.mac-publisher.yaml` on the VPS alongside the owned RTC and private-source configuration. The overlay requires `MAC_PUBLISHER_KEY`, a randomly generated 32-byte base64url secret shared only with the supervisor. The API refuses an invalid key or missing private store. Keep the overlay in every subsequent deployment after cutover. Removing it is an explicit rollback at idle.

Provision the worker with that key, `MAC_PUBLISHER_URL` set to the API's WSS origin with path `/api/mac-publisher`, and `MAC_STORAGE_ORIGIN` set to the private S3 HTTPS API origin without a bucket or path. Supply them from protected process configuration. Keep them out of repository files and shell history. The existing Caddy proxy forwards the upgrade. Run one disposable container with an init process, no published ports and no persistent volume for temporary films. Allow disk space for each concurrent file. No service is installed at login by this change.

The Mac route applies to all first plays and Resumes together. Its absence or failure cannot select another publisher. The wait for a verified object and a local copy precedes the ten-second opening budget. No per-Room limit or admission queue is applied. A successful transfer grants no permission to release film content. The existing seat proofs and dispatch claim still govern that decision.

## Loss and recovery

Every job renews a six-second lease every two seconds. The Go sender checks local wall time and Linux BOOTTIME on entry to the SDK and exits on a stale lease or closed pipe. Source progress comes from consumed PCM on the acknowledged cursor. A missing Seek receipt invalidates that timeline. Only host-initiated Resume with both seats confirmed can create the next Publication. Unknown End receipts remain unconfirmed while the service reconciles the previous job. Failed playback can be isolated once the prior lease can no longer be used.

The deployment must remain unchanged until a separately approved real comparison has verified first picture and audio, pauses, motion gaps, lip sync, dialogue and recovery. An isolated test needs a private signed source and two independent WebKit receivers. Record staging separately from opening. Keep the worker key, channel tokens, source URLs and footage out of logs and public artifacts.

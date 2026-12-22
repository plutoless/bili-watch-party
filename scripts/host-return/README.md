# Host return experiment (#194)

Disposable experiment for one Room. No application switch, cache endpoint, or production deployment. A private loopback server uses the normal Room authentication, admission, opening deadline, Ready proofs and RTC Media adapter. The launcher substitutes a small WebKit test page at each Room link. Only the host gets a local file input. The server admits a private copy of the same bytes. Both pages use the repository receiver and local Web SDK bundle.

The publisher uses a separate live client, the file player's own clock, a canvas and a Web Audio stream destination. The hidden source is detached from the DOM. The gain gate has no connection to the audio device. Black frames and silence travel over the same tracks before release. Only the two audience clients play the return. Page failure interrupts the trial. Browser exit is the launcher's independent cleanup boundary. Neither source EOF nor a stop message establishes delivery.

## Offline

Run `node --test scripts/host-return/trial.test.js` with the repository dependencies installed. This tests the private exchange, control receipts and seat behavior without joining a channel. The script uses a disposable Room and fake credentials. The live launcher has separate continuous playback and controls scenarios. Reconnection, paused seeks, renewal and retirement are not live-qualified.

## Reproduce only with project-owner approval

Every provider run needs an approved scenario. Use the same authorized source, two desktop WebKit processes on one machine, and an unused private output directory outside the checkout. Install the Playwright WebKit build matching the lockfile. Put ffprobe on PATH. From the repository root run

```sh
npm run build:web:local && node scripts/host-return/run.js "$CLIP" "$PRIVATE_RESULTS" "$SIGNER"
```

- CLIP is the original H.264/AAC MP4 from zero, stream-copied with a small end margin (at least 108 s). Never use a browser recording. The observation ends at source time 106 s. The current runner gates the source there and continues to collect receiver output for two seconds. This interval does not prove drain.
- SIGNER is an absolute path to a trusted executable which takes a JSON channel and numeric publisher UID on stdin and returns only the JSON grant bundle on stdout. Run `sign.cjs` in an isolated trusted signing environment with the existing server-side Agora credentials and agora-token dependency. Never put the signing certificate on the viewing machine, in browser contexts, command arguments or logs. The signer grants join only to receivers and join plus audio/video publish to P, for five minutes. Use a fresh channel. The prototype accepts no network requests to sign arbitrary channels.
- PRIVATE_RESULTS contains sensitive recordings and receiver traces. Keep these and the reference features outside Git. Each seat has its own monotonic time origin, Ready submission time, expected display callbacks, receive PCM and RTP counters. The recorder also collects the original MP4. Use the captured PCM clock for analysis. A capture cannot establish physical speaker or display timing. A failed run is evidence, not a reason to retry automatically.

## Replay without a channel

The custom publisher requests the bundled Web SDK 4.24.2 `720p_2` profile with the detail optimization mode through the [custom track fields](https://api-ref.agora.io/en/video-sdk/web/4.x/interfaces/customvideotrackinitconfig.html) (1280×720, 30 fps, 120–2000 Kbps). Actual resolution and bitrate can vary. In particular, WebKit may ignore the bitrate floor.

Compare the host's `outboundVideo` samples with both receivers' `stats` dimensions using `timeMs` relative to each trace's `go`. The isolated publisher sends one video stream. Estimate Kbps as eight times the change in bytes sent divided by the change in `statsTimestampMs`. Skip missing fields, repeated or decreasing timestamps and decreasing counters. The recording canvas is always 1280×720, even when the return is smaller.

With NumPy and SciPy, run `python3 scripts/host-return/measure.py "$PRIVATE_RESULTS" "$REFERENCE"`. REFERENCE is the retained private arm E JSON for the same input. Its v field holds base64 8×5 grayscale frames at 24 Hz. Its a field holds 10 ms energy and first-difference energy pairs in tenths of a decibel. Use the original reference on all arms. Positive lead means picture ahead of sound. Missing matches do not imply zero error. Use all frames from 1–104 s for gap counts, independently of the match filter.

The signed offset is the difference between matching audio and picture delays. A growing delay common to both tracks disappears in that subtraction. Inspect each track against the source separately and compare receiver deceleration and acceleration counters. Compare speech timing across seats only with the same machine clock. The decision, matched windows and limitations are in #194. Do not promote this experiment or change the Room lifecycle on a single result.


## Pause, Continue and natural EOF

For the separately approved controls scenario append `controls` to the launcher arguments. Use the same authorized input stream-copied from zero with `-t 106 -c copy` (106–107 s container duration). The guest pauses near 84.5 s. The host continues after four seconds of held source position. Keep both receivers running for at least four seconds after the local file ends. This is an observation window only. Keep the publisher alive until cleanup. Do not infer delivery from source EOF or from an attached track.

To replay saved evidence offline with FFmpeg and NumPy, run
`python3 scripts/host-return/controls.py "$PRIVATE_RESULTS" "$CLIP"`.
The script measures the last and first audible 10 ms blocks above −45 dBFS and the picture callbacks around the hold. It compares 16-band spectral features and 8×5 frame brightness against the original clip. The windows are specific to this capture. Check scene changes and the matching scores before interpreting a lead. The long intentional pause is excluded from the continuous-playback comparison. Never use the continuous analysis across a pause.

To isolate the source, substitute an in-memory client for join and publish, retaining the Web SDK custom track constructors. Read the audio track into a silent 48 kHz Web Audio tap and the video track into a muted element. Start at 80 s, pause at 84.55 s, hold for about four seconds, then continue through EOF. Compare matching sound near 83, 86, 91 and 105.78 s to the expected PCM sample positions relative to each play promise. The change across the hold isolates repeated audio. The absolute offsets include local capture latency. This component check cannot establish receiver sync.

### Buffered controls (#200)

Pause closes the audio gate and mutes the hidden source element. Closing the gate alone allowed old dialogue through after restarting WebKit. For a buffered Continue, unmute and play from the held position. For a buffered Seek, position the muted source before playing. Keep it muted for a paused Seek. The player, canvas, audio destination, published tracks and connection stay in place. If the first destination after Pause is outside all buffered intervals, retain the previous reload and positioning path. Retirement aborts pending positioning. No clock correction is applied.

Capture the host control events and inspect every buffered interval at command receipt. Only count a destination inside a half-open interval as buffered. Repeat the offline source check with the local HTTPS Range fixture, a stub RTC client and the comparison SDK. Pause near 30 seconds for four seconds, Continue, then Seek from 60 to 80 seconds and capture through the end of the fixture. Check the first audio samples against both the previous and selected scene, check later speech and the last words, and report when consecutive pictures arrive. Count new source requests separately. The component check does not qualify RTC return timing or signed URL expiry.

## Private S3 input experiment (#195)

The existing continuous launcher also accepts an authorized Bilibili video URL in place of the local file. It uses the normal importer, an isolated cache and a dedicated disposable S3-compatible bucket. The host receives a presigned GET on registration. The hidden player sets anonymous CORS before assigning its source. Only the host reads the object. Both audience elements stay on RTC. This is a test-page change only. Service startup does not inject a host exchange or a read signer.

Run the offline checks with `node --test scripts/host-return/*.test.js`. No provider, bucket or credentials are needed. The storage tests substitute a private store and sign a request with fixture credentials. They do not establish real bucket behavior.

For a separately approved provider run, use the same launcher with a URL for an input longer than 108 s. Keep credentials out of the URL. Supply dedicated `TRIAL_S3_ENDPOINT`, `TRIAL_S3_BUCKET`, `TRIAL_S3_REGION`, `TRIAL_S3_ACCESS_KEY_ID` and `TRIAL_S3_SECRET_ACCESS_KEY` through a trusted server environment. Never use the production bucket. Restrict this account to the trial prefix in a private disposable bucket with automatic expiry, including abandoned uploads. The scratch Room database is removed on exit, so the normal future cleanup sweep cannot reclaim its remote object.

- Use a browser-reachable HTTPS endpoint with path-style GET, MP4 content type, byte ranges and no redirects. Allow exactly `http://127.0.0.1:38445` in trial CORS, method GET, header Range. Expose Accept-Ranges, Content-Range and Content-Length. The launcher uses a loopback test page with no referrer. Production media CSP remains unchanged.
- The server waits for import, upload and a full read-back check before registering the host. This can add time before opening. The browser can start from partial data and may still prefetch the entire object. Reusing the service cache across launches is outside this scratch server.
- The signed URL is a [bearer capability](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html). One issuance per trial. The host can save or copy it. A new GET is permitted for up to 240 seconds. An already accepted transfer can continue after expiry. Closing the page cannot revoke a copied URL. The 106-second trial does not qualify late seeks or full-length playback. Do not log URLs or persist browser network traces.
- The local component check substitutes a throttled HTTPS Range responder for S3 and a stub for RTC join. Use the same private MP4, deny expired reads, remove CORS in a negative control, then check the valid case for a readable frame, nonzero Web Audio, no local speaker route and successful seek. An emulated denial does not validate the cloud provider's enforcement.

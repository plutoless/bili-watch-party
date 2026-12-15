# Historical R2 media deployments

Fresh installations keep Room sources private for the RTC publisher. Use the matching historical checkout for these procedures. The final pre-retirement version of the guide and its fixtures is available at [af002e5](https://github.com/plutoless/bili-watch-party/tree/af002e570ee51908fe2002febb2b061582339e7a).

With R2 enabled, FFmpeg copies public Bilibili H.264 and AAC tracks into a fast-start MP4. Browsers request ranges directly from the media domain. Room access, invitations and playback controls still use backend sessions. Anyone holding the public media URL can play it until the object is deleted, even after the Room ends. Room records, credentials, source tracks and temporary files remain on the backend.

Protected local media requires a valid host or approved guest session in an open room. Anyone holding an R2 media URL can play, download, or share that MP4 without a room session until R2 deletes the object. The URL grants read access to that object only. CORS controls cross-origin browser access, while direct reads of the URL remain public. [Cloudflare public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/), [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)

## Cloudflare configuration

1. Create or reuse a dedicated default-jurisdiction bucket for finished MP4 files.

   In the Cloudflare dashboard, go to **R2 Object Storage → Account Details → API Tokens → Manage**. Choose **Create Account API token**, select **Object Read & Write**, and under **Apply to specific buckets only**, select just the app's finished-media bucket. Copy the S3 **Access Key ID** and **Secret Access Key** when shown. Cloudflare displays the secret key only at creation. Store the two keys using the [application configuration below](#application-configuration). [Cloudflare R2 credentials](https://developers.cloudflare.com/r2/api/tokens/)

2. Under **Settings → Custom Domains**, connect the production media domain and wait for DNS and TLS. Disable the r2.dev endpoint in production. [Public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/)
3. Set **Bypass cache** for `(http.host eq "media-watch.example.org")` and check conflicting cache rules. Objects carry `Cache-Control: public, no-store`. Purge any previously shared entries. [Cache rules](https://developers.cloudflare.com/cache/how-to/cache-rules/create-dashboard/)
4. Apply this CORS policy with the actual frontend origin, or PUBLIC_ORIGIN for single-host deployment. Players request media anonymously. [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)

   ```json
   [
     {
       "AllowedOrigins": ["https://watch.example.org"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["Range"],
       "ExposeHeaders": ["Accept-Ranges", "Content-Range"]
     }
   ]
   ```

5. Under **Settings → Object Lifecycle Rules**, apply a three-day age rule with an empty prefix. Verify via authorized dashboard access or GetBucketLifecycleConfiguration. Age begins at upload completion. Deletion is asynchronous, usually within 24 hours of expiry; the URL expires when the object is deleted. [R2 lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

   ```json
   {
     "Rules": [
       {
         "ID": "expire-finished-media",
         "Status": "Enabled",
         "Filter": { "Prefix": "" },
         "Expiration": { "Days": 3 }
       }
     ]
   }
   ```

## Application configuration

Set MEDIA_ORIGIN in the GitHub Actions production environment or the Vercel Production environment for manual builds. Release the frontend and verify its media CSP before enabling uploads on Vultr. [Release guide](production-release.md)

Configure the backend in its private compose.env (0600), or use the following production environment inputs. CI sends the private overlay over host-verified SSH. Only the app container receives the settings; the original compose.env remains intact.

| Setting | CI input | Value |
| --- | --- | --- |
| `MEDIA_ORIGIN` | Variable | HTTPS media origin, distinct from frontend and backend, without a trailing slash |
| `R2_ACCOUNT_ID` | Variable | Bucket owner account ID |
| `R2_BUCKET` | Variable | Dedicated bucket name |
| `R2_ACCESS_KEY_ID` | Secret | Bucket-scoped S3 access key ID |
| `R2_SECRET_ACCESS_KEY` | Secret | Bucket-scoped S3 secret access key |

On the managed RTC installation, the routine owner release preserves the active private Compose snapshot, including its R2 settings. Use the production `MEDIA_ORIGIN` variable for the web CSP. Treat a bucket migration or credential rotation as a separate configuration change and preserve existing Rooms' access to their media.

The historical SSH activation path accepted the four backend inputs from the production environment. For that path, release the media origin first, then provide the bucket and account as variables and the bucket-scoped keys as secrets. The web build needs only the public media origin.

During the web-first release, check that the live page's `Content-Security-Policy` meta tag lists the exact `MEDIA_ORIGIN` in `media-src` before enabling backend uploads. Verify the live web and API revisions using the [release runbook](production-release.md#verify-deployed-revisions).

With all five backend settings empty, new imports use protected local media. Existing local files remain available through the backend. Keep the R2 domain and bucket configured until related Rooms end. Upload retries reuse the pending MP4; success removes the local copy. Ended failed Rooms follow normal retention. If the object disappears while a Room is open, the host can reimport in place to obtain a new URL.

## Acceptance

Public media plays at normal speed with seek correction for large drift; repeated speed changes caused WebKit stalls in isolated tests. Protected local media retains rate correction.

The isolated R2 fixture uses three HTTPS origins for the pre-Pairing webpage, the backend's real import and session routes, and loopback object storage. Synthetic mode generates separate audio and video tracks and checks the actual FFmpeg remux with FFprobe.

Use `npm ci` and `npm test` for routine checks. Desktop WebKit is the default for browser acceptance. The harness at `af002e5` runs both Chromium and WebKit and requires the project owner's explicit request to use Chromium for the current work. Set `LEGACY_WEB_SOURCE` to the absolute path of the installed pre-Pairing checkout described in the split-deployment guide. The harness builds that checkout to exercise ordinary Room creation. [Validation rules](../AGENTS.md#validation) · [Legacy invitation harness](https://github.com/plutoless/bili-watch-party/blob/af002e570ee51908fe2002febb2b061582339e7a/docs/split-deployment.md#legacy-invitation-harness)

```sh
npx playwright install chromium webkit
BROWSER_WEB_SOURCE="$LEGACY_WEB_SOURCE" BROWSER_R2_FIXTURE=1 SYNTHETIC_VIDEO=1 npm run test:browser
BROWSER_WEB_SOURCE="$LEGACY_WEB_SOURCE" BROWSER_R2_FIXTURE=1 npm run test:browser
BROWSER_WEB_SOURCE="$LEGACY_WEB_SOURCE" BROWSER_SYNTHETIC_SPLIT=1 SYNTHETIC_VIDEO=1 npm run test:browser
```

The second browser command requires access to the public Bilibili API and CDN. The fixture submits the source through the UI, verifies HTTP 206 range playback, deletes the fixture object and checks reimport. Private temporary data is removed on exit.

The split HTTPS and R2 fixtures cover session-protected local media, anonymous direct range playback, and reimport after deletion. The HTTP fixture also covers retry after an ambiguous write. One scoped real R2 import verifies the deployed revision can upload a fresh MP4 with its bucket credentials and serve it from the public HTTPS media domain. Record the upload and anonymous `Range` response separately, including `206`, `Content-Range`, and CORS for the web origin. Mark real lifecycle execution, controlled deletion, and fault injection as untested unless exercised separately.

Use approved Vercel, Vultr and dedicated R2 resources for live acceptance. Verify the deployed revisions, then limit changes to the new test Room and its imported object. Inject faults in isolation or scope them to that upload.

For manual `POST /api/rooms` acceptance, serve the explicitly built pre-Pairing frontend from the approved test web origin. Run `npm run build:web` from that historical checkout with the intended `API_ORIGIN` and `MEDIA_ORIGIN`. Both homepages at `af002e5`, including the one selected by `build:web:legacy`, create paired Rooms through `POST /api/paired-rooms`. [Legacy build recipe](https://github.com/plutoless/bili-watch-party/blob/af002e570ee51908fe2002febb2b061582339e7a/docs/split-deployment.md#legacy-invitation-harness)

On a shared deployment, reserve a public Bilibili video and part for this run. Rooms are deduplicated by normalized BV ID and part. Open the browser network inspector before clicking the create-and-import button, submit once, and check the `POST /api/rooms` response. A `201` starts a new import. Match its Room ID to the page and record that it belongs to this run before sharing or replacing invitations, approving a guest, retrying or repeating an import, deleting media, or ending the Room. A `200` reuses a Room. Stop and leave the Room if the response is `200` or if ownership is uncertain.

Use the fixed-source deployed browser command only with isolated data or a reserved source and part that cannot match an existing Room or concurrent submission.

- **Retry.** Inject an isolated upload failure, including an ambiguous write. Check that the Room exposes no playable URL until retry produces one readable object. Record failure and retry separately.
- **Live playback.** Verify download, remux, upload and readability before the Room becomes playable. Only the app container receives bucket credentials. Check CSP, login and invitation links. With separate desktop WebKit sessions, verify backend authorization, direct R2 playback, anonymous HEAD 200, Range 206 and Content-Range, seeking, synchronized pause and reconnect.
- **Configuration.** Verify the media domain and TLS, exact CORS, cache bypass, finished-media-only contents and the bucket-wide three-day expiration rule. Record redacted results.
- **Controlled deletion.** Privately match the new Room and its authorized media response to the exact bucket, domain and object key. With deletion approval, delete only the verified object. Issue fresh anonymous HEAD and Range requests through the cache bypass. Record status and cache behavior. While the Room remains open, verify expiry, reimport, playback from a new URL and continued failure of the old one. End only the verified test Room and clean up only authorized test objects. Record lifecycle readback separately from deletion. To observe automatic expiry, independently verify ownership, age and asynchronous deletion.

Record status codes, browser versions and behavior under the [validation rules](../AGENTS.md#validation). Keep evidence private and publish redacted results with placeholder domains.

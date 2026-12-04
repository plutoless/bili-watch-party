# First RTC playback on isolated staging

The paired room flow uses a private local import as the source for the RTC publisher. The room URL and seat claims use the existing pairing and presence routes. The first-playback commands use the existing room playback route. A deployment without the RTC runtime continues to serve paired room import status and the incumbent legacy room endpoints.

General RTC deployment waits for the empty-room parking and saved-position lifecycle in [#42](https://github.com/plutoless/bili-watch-party/issues/42). The RTC Compose overlay is for isolated first-playback acceptance during this slice. The production release uses its existing Compose configuration.

## Stage the approved artifacts

- Use a glibc Linux target with a private staging volume and an approved Agora test project. Use the project’s Co-host token authentication setting and verify join-only audience credentials on that project. Use a separate audience UID for each current seat.
- Supply the immutable runtime bundle through the approved private artifact channel. The bundle must match the target CPU and ABI. Its flat directory contains `runtime.json`, the pinned reader and publisher, `clock-binding.node`, the profile module, and the matching vendor libraries. The manifest pins each file by SHA-256. The image copies and checks those bytes before allowing native acquisition.
- The image retains `/app/native/opening/startup-profile.mjs` for compatibility with the external profile contract documented in #35. A bundle can use that helper for descriptor, H.264 and PCM checks. The retained decoded acceptance bundle supplies its own implementation. The runtime loads the bundle’s pinned `profile.mjs` in both cases.
- For a staging split HTTPS deployment, use `compose.yaml` with `compose.rtc.yaml`, a separate data volume, and its staging-specific host settings. Set `BILI_RTC_BUNDLE_HOST_DIR`, `BILI_RTC_RUNTIME_SHA256`, `AGORA_APP_ID`, and `AGORA_APP_CERTIFICATE` through private staging configuration. Build the static web distribution with the staging `API_ORIGIN` and a locally supplied `RTC_WEB_SDK_FILE`. The Web build verifies the Agora Web SDK 4.24.10 digest and serves it from the web origin. For a same-origin CLI deployment, supply the same verified Web SDK file to the server.
- Before connecting to the provider, run `node src/server.js --check-rtc-runtime` in the staging image as its service user with the approved mount and staging configuration. Check the matching web and API revision, SDK digest, and signaling policy over HTTPS. Keep the runtime, vendor files, provider configuration, test media, and private deployment details outside the source tree.

The pinned runtime admits sources that match its verified profile and fit its credential lifetime. An unsupported source fails during RTC preparation. The original import stays protected and is still addressable through the room. A policy for longer or incompatible public submissions needs separate product and runtime qualification.

## Verify the first opening

After Standards and Spec review, use the focused HTTP and receiver tests before deploying. In the approved isolated deployment, submit a public BV that fits the verified profile through the normal host page. Open the matching paired room in a separate desktop WebKit session. Verify the Start and Join ordering and the import wait, withholding one receiver to confirm that shared playback stays held. Verify that a browser permission prompt belongs to the affected seat, and that cancelling before release invalidates later Ready reports. Confirm visible, advancing video and audible audio in both sessions. Record revisions, browser versions, deployment ABI and artifact digests, and observed behavior without retaining private URLs or secrets.

[Issue #40](https://github.com/plutoless/bili-watch-party/issues/40), [prototype #30](https://github.com/plutoless/bili-watch-party/issues/30), [RTC draft #35](https://github.com/plutoless/bili-watch-party/pull/35)

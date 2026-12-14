# Production releases on Vercel and Vultr

After a PR merges into `main`, Actions tests and builds the merge SHA. It stages the Vercel site and checks the homepage, Room and invitation routes. Over SSH it builds and starts the matching Vultr backend, checking Compose health, the HTTPS release SHA and CORS for the production web origin. It then promotes the staged site and verifies the live HTTPS page against the staged artifact.

Production jobs run serially. Ordinary PR checks have no production credentials. Direct pushes, closed unmerged PRs and merges into other branches do not deploy. After correcting a failure, select the current `main` under **Release production → Run workflow** to retry.

Production is skipped when a two-parent PR merge on `main` changes only regular Markdown files in the release allowlist (`AGENTS.md`, `README.md`, `docs/production-release.md`, and `docs/r2-media.md`). Use **Create a merge commit** for this path. Squash and rebase merges, uncertain comparisons, and manual runs use the normal release path. If `main` advances while a release is queued, the run may still publish its verified SHA when each intervening first-parent change is docs-only. Otherwise the older run skips deployment.

**A backend restart interrupts active playback and clears in-memory synchronization state.** Rooms, media and Caddy certificates persist on server volumes. Enrolled host browsers can renew their sessions.

For releases that reach production, a successful CI run covers the build, deployment, and live HTTP checks. Record a successful HTTPS `GET /api/release` with `200` and the expected SHA as backend health. For fresh installations, use the [paired RTC opening check](rtc-first-playback.md#verify-the-first-opening) to verify playback.

The web checks compare the homepage, `/index.html`, `/pair`, Room and invitation deep links, and the React entry, RTC and legacy player scripts with the candidate artifact.

For the React cutover, the prior production frontend loads `/app.js` and submits creation to `POST /api/paired-rooms`, as does the React homepage. The saved production backend `61de497824ae8cd20b8d71cfad00be7a8798dd25` supports either homepage. With the existing production Compose configuration, both frontends support paired imports and Room status without paired RTC playback. Authenticated clients can still create ordinary Rooms with `POST /api/rooms`, and existing ordinary Room and invitation links use the existing player and media delivery. The saved frontend also remains compatible with the new backend during a backend-first release or a web-only rollback.

The historical pre-Pairing rollback fixture uses a backend that rejects `POST /api/paired-rooms` for either paired homepage. A paired homepage retains its draft for retry once a compatible backend returns. With its matching historical web entry, the pre-Pairing backend can create and reuse ordinary Rooms by source and serve their invitations and media from the shared volume. Paired Room records, seat bindings, and private sources on that volume become available again when a compatible web and backend revision returns.

## Initial setup

1. Configure two HTTPS subdomains of the same registrable domain. Bind the frontend production domain to Vercel. Point the API domain at Vultr and allow TCP 80 and 443 for Caddy and browser traffic. SSH can use another address.
2. Use a dedicated static Vercel project. Disconnect Git integration and deploy hooks, and retain the prior production deployment for recovery. The repository disables Git deployments with `git.deploymentEnabled: false`. Serve the site directly on its production domain. For protected candidates, create an automation protection bypass and store it in the Actions environment secret.
3. Install Docker Engine, Compose v2, Bash, tar, flock and jq on Vultr. Give a dedicated SSH account a private home, write access to `~/.local/share/bili-watch-party-deploy/`, read access to the configuration, and permission to run Compose. Docker access grants host-level privileges. Add the dedicated Actions public key to authorized_keys. The runner needs a trusted route to the SSH port; private networks may require a dedicated runner.
4. Create `~/.config/bili-watch-party/` under the deployment account with mode 0700. Use mode 0600 for its two files. Put the Compose project name on one line in `compose-project` and set `PUBLIC_ORIGIN=https://api-watch.example.org` and `WEB_ORIGIN=https://watch.example.org` in `compose.env`. For an existing deployment, inspect `docker compose ls` and container mounts to preserve the project name, `WATCH_DATA_VOLUME`, and `WATCH_TLS_VOLUME`. Back up the current data and configuration and retain the previous source checkout for rollback. Preserve the previous backend’s private `HOST_PASSWORD` setting while that revision is a rollback target.
5. Verify the SSH host key fingerprint through the server console or another trusted channel. Record the actual host and port in OpenSSH known_hosts format (for example, `[ssh.example.org]:2222 ssh-ed25519 <public-key>` for a custom port). Reverify rotated keys before updating credentials.
6. Create a GitHub Actions `production` environment restricted to `main`. Use HTTPS origins without trailing slashes. Ordinary PRs run on GitHub-hosted runners.

| Type | Name | Purpose |
| --- | --- | --- |
| Secret | `DEPLOY_SSH_HOST`, `DEPLOY_SSH_USER` | SSH host or IP and dedicated user |
| Secret | `DEPLOY_SSH_KEY` | Dedicated multiline private key |
| Secret | `DEPLOY_SSH_KNOWN_HOSTS` | Verified server host key entries |
| Variable | `DEPLOY_SSH_PORT` | Optional port (default 22) |
| Secret | `VERCEL_TOKEN` | Vercel project deployment, promotion and domain lookup token |
| Secret | `VERCEL_AUTOMATION_BYPASS_SECRET` | Optional automation bypass for protected candidate URLs |
| Variable | `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` | Account or team ID and project ID |
| Variable | `API_ORIGIN`, `WEB_ORIGIN` | Backend and production frontend HTTPS origins |
| Variable | `MEDIA_ORIGIN` | Optional public R2 HTTPS media origin for CSP. Required for CI-managed R2. |
| Variable | `R2_ACCOUNT_ID`, `R2_BUCKET` | Optional R2 account and dedicated finished-media bucket |
| Secret | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Optional bucket-scoped credentials delivered over verified SSH to the app container |

R2 settings apply to historical ordinary-Room releases. Leave all four R2 backend inputs unset to use the host compose.env. If any is set, supply all four and MEDIA_ORIGIN. First [release the web configuration](r2-media.md#application-configuration).

## Failure and recovery

- **Configuration or SSH failure.** Check environment settings, deployment identity, network reachability and the verified host key. Source transfer follows the SSH identity check.
- **Test, staging or image build failure.** The existing containers and web deployment continue serving. Fix the problem and retry current main. Actions records the SHA, stage and outcome. Reproduce detailed failures in a private terminal.
- **Compose or backend HTTPS failure.** The frontend stays on its prior deployment. Inspect Compose, Caddy certificates and private logs before retrying. For urgent recovery with compatible volumes, stop releases, enter the last healthy backend directory under `~/.local/share/bili-watch-party-deploy/releases/<SHA>.<suffix>/` and restart the saved image with the same configuration and project. For an older installation without a release SHA, use its original checkout, project, configuration and Compose command.

  Verify that the old image supports media already published for active Rooms. Preserve access to their R2 origin, bucket and credentials, including private configuration first introduced by the failed release. Select `R2_ROLLBACK_CONFIG=host` only when the old release lacks a .ci-r2 marker and the host configuration is compatible. Otherwise supply the verified absolute private configuration path. Resolve unknown compatibility before proceeding.

  ```bash
  export COMPOSE_PROJECT_NAME=$(cat "$HOME/.config/bili-watch-party/compose-project")
  export RELEASE_SHA='<full SHA of the last healthy backend>'
  env_files=(--env-file "$HOME/.config/bili-watch-party/compose.env")
  # Select host or the verified absolute private configuration path.
  : "${R2_ROLLBACK_CONFIG:?Select a backend configuration compatible with existing Rooms}"
  unset MEDIA_ORIGIN R2_ACCOUNT_ID R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY
  if [[ $R2_ROLLBACK_CONFIG == host ]]; then
    [[ ! -e .ci-r2 ]] || exit 1
  else
    r2_dir=${R2_ROLLBACK_CONFIG%/*}
    private_mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null; }
    [[ $R2_ROLLBACK_CONFIG == /* && -f $R2_ROLLBACK_CONFIG && ! -L $R2_ROLLBACK_CONFIG &&
       -O $R2_ROLLBACK_CONFIG && $(private_mode "$R2_ROLLBACK_CONFIG") == 600 &&
       -d $r2_dir && ! -L $r2_dir && -O $r2_dir && $(private_mode "$r2_dir") == 700 ]] || exit 1
    env_files+=(--env-file "$R2_ROLLBACK_CONFIG")
  fi
  docker compose --project-name "$COMPOSE_PROJECT_NAME" "${env_files[@]}" \
    -f compose.yaml -f compose.release.yaml \
    up -d --no-build --pull never --force-recreate --wait
  ```

- **Vercel promotion failure.** The workflow attempts to restore the previous web deployment and checks the domain. The verified new backend continues serving. If restoration is unconfirmed, inspect the current domain assignment, promote the previous compatible deployment and verify HTTPS. On first deployment, check the assignment, correct DNS, certificates or deployment errors, and retry. Any manually restored backend must support the current frontend.

The deployment account owns the release root, releases and r2-config directories (0700). Private CI R2 files use the release directory name plus .env (0600). The .ci-r2 marker identifies releases using CI settings. Before cleanup, inspect running containers, Caddy mount sources and the previous healthy release. Retain their release directories, compatible private configurations and images. Preserve persistent volumes during upgrades and recovery.

## Verify deployed revisions

- Run `npm run check`, `npm test` and `npm run test:release`. The local Git, SSH, Compose and Vercel fixtures cover SSH ports and identity, missing settings, connection, build and health failures, promotion, rollback, same-SHA retries and skipping stale releases.
- Run `npm run test:release:compose` on an isolated Linux Docker Engine with Compose v2, curl, jq and loopback TCP 18443. The fixture exercises initial activation and two upgrades, checking HTTPS with the local Caddy CA and confirming volume reuse.
- Use the existing split HTTPS desktop WebKit fixtures for the React candidate. For historical ordinary Room compatibility, the separate legacy invitation harness covers guest approval, authorized `206`, playback, and seeking. That harness needs the pre-Pairing web checkout and runs only when the project owner explicitly requests Chromium for the current work. [Split deployment validation](split-deployment.md#isolated-desktop-webkit-validation)

For the first production release, verify domains, credentials and volumes before dispatching current main. Check both HTTPS revisions, then verify sign-in, approval, playback and seeking with a public source in an isolated Room. Record the Actions run, date, revisions, HTTPS and browser results, and volume reuse. Keep credentials, invitations, media URLs, videos and raw logs private.

For CI-built releases, compare the live web page's `watch-release` meta value and the live API's `/api/release` JSON `sha` to the expected release commit. Both should match it. If R2 is enabled, check the live page's CSP `media-src` for the configured media origin. These revision markers are release-build specific. For an older or manually built entry without them, confirm its revision from deployment records before reusing it.

## Build and qualify the native RTC image

The private Linux AMD64 App image was published. Independent Standards and Spec reviews approved playback receipts for runtime manifest `97bb51f83e7ae520f3868075a474f5325480eecdbd23fe3a10cdae73fc0c3c3b` from the native witness, attempt 1. Final-image qualification, publication, and the Vultr digest-pull deployment are pending. Leave the `production` environment secret `BILI_RTC_RELEASE_APPROVAL_SHA256` unset until all activation gates pass. The Vultr host-build route is retired. Retain its first `app-positive` failure as historical evidence. [Private publication](https://github.com/plutoless/bili-watch-party/actions/runs/47631802427) · [Native witness](https://github.com/plutoless/bili-watch-party/actions/runs/47637282468) · [First Vultr attempt](https://github.com/plutoless/bili-watch-party/actions/runs/47615402929)

1. Build and qualify the exact reviewed release on trusted `main` using a native Linux AMD64 Actions runner, the tracked App and native source, and the pinned build recipe. Acquire the reviewed official Agora SDK inputs directly and verify their archive and member hashes. Build the runtime with networking disabled and embed the immutable bundle at `/opt/bili-rtc` in the final App image. Keep vendor binaries, media, credentials and raw build logs out of public source and artifacts.
2. Test that exact final image as UID 1000 with a read-only root, private `/tmp`, no network and synthetic signing input. Verify the release SHA and entrypoint and loader hashes. With the baked bundle, the real `runtime.json` SHA-256 must pass `--check-rtc-runtime`, and a wrong digest must reach the loader's refusal. Record the exact image identity, runtime manifest and outcomes. For activation, independently approve the manifest's playback receipts and run `--check-rtc-runtime --require-playback-receipts` on the exact image intended for deployment. Recheck the final image if the allowlist or release changes.
3. Use Actions in the existing Bili repository to publish to the account-scoped private package `ghcr.io/plutoless/bili-watch-party`. Use `GHCR_PUBLISH_TOKEN` in the protected `production` environment for the owner account's expiring classic PAT with `write:packages`, which includes read capability. Prefer a package-only token. First publication defaults to private. For an existing package, verify private visibility, the exact package ID, and the intended account readers. Keep the package unlinked and grant no access to the public repository or its forks. Verify the reader boundary independently of writer success or anonymous denial before sending RTC layers. [GHCR authentication and first publication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) · [Package access and inheritance](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#ensuring-workflow-access-to-your-package)
4. After the publication prerequisites pass, publish the tested image privately. Record `ghcr.io/plutoless/bili-watch-party@sha256:<digest>`, the Linux AMD64 image identity, source SHA, `runtime.json` SHA-256 and verifying Actions run. Verify that the digest resolves to the tested image. A build, loader check or package verification failure stops the handoff while production stays RTC-off.

## Owned RTC release gate

After the digest-pull path lands and a protected pull verifies the approved digest, use the existing `production` environment and pinned SSH release identity. Verify the qualified image, manifest and AMD64 playback-receipt gate. Use the existing metadata-only readback or an equivalent private operator receipt for the target ABI and healthy RTC-off App and Caddy identities. Verify the retained configuration digests, volumes, effective media parity and current READY web fallback. Have the credential custodian validate the approved signer. Confirm the qualified trial source and obtain separate approval for the exact activation release before configuring the protected `production` environment secret `BILI_RTC_RELEASE_APPROVAL_SHA256`. The dedicated reader uses the normal release revision. The owner-token exception requires the owner's explicit `reuse_ghcr_publish_token=true` dispatch on current `main`.

Keep the legacy `BILI_RTC_RELEASE_APPROVAL_SHA256` variable absent at both repository and environment scopes. The workflow refuses a legacy variable. Owner-token reuse requires the approval secret and the explicit owner opt-in. Use the approval secret only in `production` and verify that the repository has no same-name secret before dispatch.

The environment secret pins the SHA-256 of the deployment account's mode-0600 `~/.config/bili-watch-party/rtc-release.json` in its mode-0700 directory. Bind `release`, `project`, the full GHCR `imageRef` by digest, the qualified `imageId`, and `manifestSha256` in that approval. Preserve the RTC-off `rollback` record with `release`, `directory`, `image`, `caddyImage`, `composeEnvSha256`, `r2EnvSha256`, `roomsVolume`, `tlsVolume`, and `webDeployment`. Use null for `r2EnvSha256` when using host configuration alone. Keep host and R2 media settings identical during activation.

For the planned locked pull, set the approved reader account in the `production` variable `GHCR_PULL_USERNAME` and use the separate classic PAT secret `GHCR_PULL_TOKEN` scoped to `read:packages`. After the digest-checked GHCR approval requests the reader, the release job verifies the account and exact token scope with GitHub before forwarding it over pinned SSH. Docker reads the password from stdin and uses a private login config only through the verified Linux AMD64 digest and image-ID check. Remove that config before running the receipt-required loader and recreating the service. The production overlay selects the verified image ID, the baked runtime, the approved manifest digest and the existing private 192 MiB scratch tmpfs. Confirm the rendered App and Caddy configuration, retained volumes and signing boundary. Verify that mounts leave `/opt/bili-rtc` visible from the image. Preserve both rollback images and the running RTC-off tag, including during a same-SHA activation. [GHCR authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) · [Docker pull by digest](https://docs.docker.com/reference/cli/docker/image/pull/#pull-an-image-by-digest-immutable-identifier)

Proceed only when all checks pass. Keep the existing Compose health and owned-runtime readback, backend HTTPS revision and CORS checks, then Vercel promotion and web revision checks. Record `Owned RTC verified` for the running image and manifest alongside the HTTPS result. For the approved trial, use the owner and fixed partner on separate devices with a qualified clip, confirm playback and the existing host controls, and keep private room and media details out of the receipt. RTC applies to the pair's eligible rooms. Ordinary public BV/P support remains a separate activation gate. [Issue #44](https://github.com/plutoless/bili-watch-party/issues/44) · [PRD #36](https://github.com/plutoless/bili-watch-party/issues/36)

### Recover the approved RTC-off backend

Pause releases and use the verified private approval record. Enter its `rollback.directory` and run the earlier recovery setup through the construction of `env_files`, using `rollback.release` as `RELEASE_SHA` and the retained host or CI R2 configuration in the record. Verify the configuration digests and volume names against the approval before running Compose. Use the command below in place of the final Compose invocation.

Set `BILI_RTC_ROLLBACK_APP_IMAGE` and `BILI_RTC_ROLLBACK_CADDY_IMAGE` from the record's `image` and `caddyImage` fields. Set `RTC_ROLLBACK_OVERLAY` to the absolute path of `compose.rtc.rollback.yaml` from the release archive prepared for RTC activation. Preserve both exact local images for recovery.

```bash
(
  set +x
  set -euo pipefail
  export BILI_RTC_ROLLBACK_APP_IMAGE BILI_RTC_ROLLBACK_CADDY_IMAGE
  [[ ${RTC_ROLLBACK_OVERLAY:-} == /* && -r $RTC_ROLLBACK_OVERLAY ]] || exit 1
  for image in "${BILI_RTC_ROLLBACK_APP_IMAGE:-}" "${BILI_RTC_ROLLBACK_CADDY_IMAGE:-}"; do
    if [[ ! $image =~ ^sha256:[0-9a-f]{64}$ ||
          $(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null) != "$image" ]]; then
      printf '%s\n' 'An approved RTC rollback image is unavailable.'
      exit 1
    fi
  done
  rollback=(docker compose --project-name "$COMPOSE_PROJECT_NAME" "${env_files[@]}"
    -f compose.yaml -f compose.release.yaml -f "$RTC_ROLLBACK_OVERLAY")
  "${rollback[@]}" config --format json 2>/dev/null |
    jq -e --arg app "$BILI_RTC_ROLLBACK_APP_IMAGE" --arg caddy "$BILI_RTC_ROLLBACK_CADDY_IMAGE" '
      .services.app.image == $app and .services.caddy.image == $caddy and
      (.services.app.environment | has("BILI_RTC_RUNTIME") | not)
    ' >/dev/null 2>&1 || { printf '%s\n' 'RTC rollback Compose identity is invalid.'; exit 1; }
  "${rollback[@]}" up -d --no-build --pull never --force-recreate --wait >/dev/null 2>&1 ||
    { printf '%s\n' 'RTC rollback did not pass Compose health checks.'; exit 1; }
)
```

Verify the backend HTTPS release SHA and confirm that the public web domain serves the approved rollback deployment.

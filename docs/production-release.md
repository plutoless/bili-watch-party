# Managed production release

## Choose the release path

Read the serving web revision from the live homepage's `watch-release` marker and the API revision from `/api/release`. Determine whether the backend already runs RTC. Put this pair and the issue-specific acceptance criteria in the existing delivery record.

| Situation | Procedure and evidence |
| --- | --- |
| Isolated instance or private rehearsal | Follow [split deployment](split-deployment.md) or [first RTC playback](rtc-first-playback.md). An immutable Vercel candidate can serve new bytes while the public alias still serves its predecessor. Its preview origin also differs from the same-site production origin used for session cookies and credentialed CORS. |
| First activation from an RTC-off predecessor | The [successful activation](https://github.com/plutoless/bili-watch-party/actions/runs/48357626245) used workflow `0353f86` to select application `1ca1d5d`. It staged the web, switched and checked the backend, then promoted and checked the live web. Its owner-pull exception pins that application. The RTC-off recovery section below applies to this path. |
| Updating a managed RTC-on pair | Follow [successor admission](rtc-successor-admission.md). Qualify and publish the target, stage the web, place the image, seal predecessor and candidate, and confirm the approved generation and idle window. The writer changes the backend before promoting the web. Preserve the volumes, predecessor and independent preview. |

The [release workflow](../.github/workflows/release.yml) can verify a PR merged into `main`. Production jobs require a manual dispatch and their respective approvals. The [docs-only classifier](../scripts/release-change.js) affects verification. Even a documentation merge advances `main` and can invalidate an exact-head candidate. Coordinate landing with the existing release owner while a candidate is pinned.

### Interpreting release evidence

On December 10, 2026, [private image publication](https://github.com/plutoless/bili-watch-party/actions/runs/48498653706) and [web staging](https://github.com/plutoless/bili-watch-party/actions/runs/48499237102) succeeded for `eb8e3ee`. The latter ran only `stage_successor_web`. Cache, compare and writer were skipped. For live delivery, verify both serving revisions and the originating issue's behavior. For [passwordless access](https://github.com/plutoless/bili-watch-party/issues/88), this includes enrollment, recovery, denial of unauthorized actions and entry through existing Room and Pairing URLs. Real two-seat playback has its own [acceptance scope](https://github.com/plutoless/bili-watch-party/issues/44).

- **Provider and environment.** Private registry reads require package access. Vercel READY metadata, an HTTPS read of the actual deployment bytes, and permission to move its alias answer three separate questions. Verify each in the environment that will perform it.
- **Project safeguards.** Use the reviewed private image, pinned host identity, retained volumes, approved window and paired recovery. Local administrator, protected runner and deployment host have distinct permissions. Approval for staging establishes only that operation.
- **Repository choices.** Exact-current-main admission, fixed commands and separate stage, cache, seal and writer operations constrain this implementation. Reusing the first-activation input can select the historical revision. Reconcile an ambiguous registry write by authenticated readback of the exact target before retrying. See the [readback run](https://github.com/plutoless/bili-watch-party/actions/runs/48498326387).
- **Revision-specific diagnosis.** At [`eb8e3ee`](https://github.com/plutoless/bili-watch-party/blob/eb8e3ee/scripts/rtc_live_checks.py#L24), an approved HTTPS API origin with an explicit nonstandard port passes the [release parser](https://github.com/plutoless/bili-watch-party/blob/eb8e3ee/scripts/release.sh#L873) but fails the writer's authority/hostname comparison before any HTTPS request. The [writer](https://github.com/plutoless/bili-watch-party/blob/eb8e3ee/scripts/write-rtc-successor.py#L46) calls this check after recreation. Check the actual validator and origin shape before a new attempt. A working HTTP read or a portless fixture alone cannot exercise this path.

Recreating the backend can interrupt playback and invalidates process-local host sessions. On a revision supporting enrollment, an enrolled browser can obtain a new session if its device record is preserved. For R2, record upload and public Range access separately as described in [R2 acceptance](r2-media.md#验收).

The web checks compare the homepage, `/index.html`, `/pair`, Room and invitation deep links, and the React entry, RTC and legacy player scripts with the candidate artifact.

At the historical React cutover, the then-serving frontend loads `/app.js` and submits creation to `POST /api/paired-rooms`, as does the React homepage. The saved production backend `61de497824ae8cd20b8d71cfad00be7a8798dd25` supports either homepage. With the RTC-off Compose configuration used at that cutover, both frontends supported paired imports and Room status without paired RTC playback. Authenticated clients can still create ordinary Rooms with `POST /api/rooms`, and existing ordinary Room and invitation links use the existing player and media delivery. The saved frontend also remains compatible with the new backend during a backend-first release or a web-only rollback.

The historical pre-Pairing rollback fixture uses a backend that rejects `POST /api/paired-rooms` for either paired homepage. A paired homepage retains its draft for retry once a compatible backend returns. With its matching historical web entry, the pre-Pairing backend can create and reuse ordinary Rooms by source and serve their invitations and media from the shared volume. Paired Room records, seat bindings, and private sources on that volume become available again when a compatible web and backend revision returns.

## 首次设置

1. 在同一可注册域名下准备两个 HTTPS 子域，例如 `watch.example.org` 和 `api-watch.example.org`。网页域按 Vercel 项目要求配置 DNS，并绑定为项目的生产域名。后台域解析到 Vultr，放行 HTTP 80 和 HTTPS 443，供 Caddy 获取证书和向浏览器提供服务。SSH 地址可以与 HTTPS 地址不同。
2. 在 Vercel 使用专用于此网页的静态项目，解绑现有 Git 集成，停用指向该项目的 Deploy Hooks，并保留上一份生产部署供恢复。仓库的 `git.deploymentEnabled: false` 也会禁用 Git 自动部署。生产域名应直接提供网页。若保护了候选部署，在 Vercel 创建可供自动化使用的 Protection Bypass，并放入对应的 Actions 环境 Secret。
3. 在 Vultr 安装 Docker Engine、Compose v2、`bash`、`tar`、`flock` 和 `jq`。创建具有独立家目录的专用 SSH 账号，允许该账号写入 `~/.local/share/bili-watch-party-deploy/`、读取下面的配置并运行 `docker compose`。能控制 Docker 的账号具有主机级权限。为 Actions 生成专用 SSH 密钥，将公钥加入该账号的 `authorized_keys`。确保部署 runner 可以访问 SSH 端口。仅有私网入口时，需为生产作业准备可信的网络路径或专用 runner。
4. Create `~/.config/bili-watch-party/` under the deployment account with mode 0700. Use mode 0600 for its two files. Put the Compose project name on one line in `compose-project` and set `PUBLIC_ORIGIN=https://api-watch.example.org` and `WEB_ORIGIN=https://watch.example.org` in `compose.env`. For an existing deployment, inspect `docker compose ls` and container mounts to preserve the project name, `WATCH_DATA_VOLUME`, and `WATCH_TLS_VOLUME`. Back up the current data and configuration and retain the previous source checkout for rollback. Preserve the previous backend’s private `HOST_PASSWORD` setting while that revision is a rollback target.
5. 从服务器控制台或其他可信渠道核对 SSH 主机公钥指纹。为实际地址及端口创建对应的 OpenSSH `known_hosts` 记录。默认端口格式为 `ssh.example.org ssh-ed25519 <公钥>`，自定义端口格式为 `[ssh.example.org]:2222 ssh-ed25519 <公钥>`。主机密钥轮换时通过相同渠道核对，再更新环境凭据。
6. 在 GitHub Actions 创建 `production` 环境，只允许来自 `main` 的部署，按下表配置。两个 Origin 均为 HTTPS 地址，末尾省略斜杠。普通 PR 使用 GitHub 托管 runner。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Secret | `DEPLOY_SSH_HOST`、`DEPLOY_SSH_USER` | SSH 主机名或 IP，以及专用账号 |
| Secret | `DEPLOY_SSH_KEY` | Actions 专用私钥，保留多行格式 |
| Secret | `DEPLOY_SSH_KNOWN_HOSTS` | 已核对的服务器主机公钥记录 |
| Variable | `DEPLOY_SSH_PORT` | 可选，默认 `22` |
| Secret | `VERCEL_TOKEN` | 具备目标项目部署、生产切换及查询域名权限的 Vercel token |
| Secret | `VERCEL_AUTOMATION_BYPASS_SECRET` | 可选，供 HTTPS 检查访问受保护的候选网页 |
| Variable | `VERCEL_ORG_ID`、`VERCEL_PROJECT_ID` | Vercel 账号或团队 ID，以及网页项目 ID |
| Variable | `API_ORIGIN`、`WEB_ORIGIN` | Vultr 的后台 HTTPS Origin、Vercel 的正式网页 HTTPS Origin |
| Variable | `MEDIA_ORIGIN` | 可选。R2 公开媒体 HTTPS Origin，用于网页的媒体来源限制。启用 CI 的 R2 后台配置时必填。 |
| Variable | `R2_ACCOUNT_ID`、`R2_BUCKET` | 可选。CI 要配置的 R2 账号 ID 和本应用的成品媒体专用桶。 |
| Secret | `R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY` | 可选。仅限该桶的写入凭据，通过已校验主机身份的 SSH 传给 Vultr，仅 app 容器使用。 |

CI 的 R2 后台配置由两项 R2 Variable 和两项 R2 Secret 组成。四项均留空时，后台沿用主机的 `compose.env`。填写任一项时，四项和 `MEDIA_ORIGIN` 都必填。先按 [R2 公开媒体](r2-media.md#应用配置) 发布支持媒体域的网页，再配置后台。

## 失败与恢复

These procedures apply to the legacy deploy job. For a managed RTC-on successor, reconcile the generation and journal with the [successor recovery procedure](rtc-successor-admission.md#install-and-use-a-sealed-successor-generation) before any retry or rollback.

- **缺少配置、SSH 不可达或主机密钥异常。** 先核对环境变量、专用账号、runner 网络路径及公开主机密钥。SSH 连通和身份探测通过后才传输后台源码。保留严格校验。
- **测试、候选网页或后台镜像构建失败。** 原容器和正式网页继续服务。修正问题后显式运行当前 `main`。Actions 只记录 SHA、阶段和结果。需要细节时在服务器或私有终端重现该阶段。
- **Compose 或后台 HTTPS 失败。** 正式网页仍指向之前的部署。检查服务器上的 Compose 状态、Caddy 证书和本地日志，修正后重试。若需尽快恢复且卷格式兼容，在发布停止时进入上一次健康 SHA 对应的 `~/.local/share/bili-watch-party-deploy/releases/<SHA>.<后缀>/`，使用同一服务器配置和项目名重启保存的镜像。第一次接管旧实例而旧版本没有发布 SHA 时，回到原源码目录，用原项目名、配置和原 Compose 启动命令恢复。

  在执行 Compose 前，确认旧镜像理解现有房间的媒体配置。若当前或失败的发布已启用 R2 并可能发布成品，必须保留可读取这些成品的媒体域、桶和有效凭据。首次启用后的回退可能需要使用新发布的私有配置文件，即使选中的旧版本此前没有该文件。仅在旧发布没有 `.ci-r2` 标记且已确认主机 `compose.env` 与相关房间兼容时，将 `R2_ROLLBACK_CONFIG` 设为 `host`。否则将其设为已核验的私有配置文件绝对路径，再运行下方命令。无法确认兼容性时暂停回退，先核查或恢复兼容配置。

  ```bash
  export COMPOSE_PROJECT_NAME=$(cat "$HOME/.config/bili-watch-party/compose-project")
  export RELEASE_SHA='<上一次健康后台的完整 SHA>'
  env_files=(--env-file "$HOME/.config/bili-watch-party/compose.env")
  # R2_ROLLBACK_CONFIG 由操作者在运行前确认。值为 host 或已验证的私有配置文件绝对路径。
  : "${R2_ROLLBACK_CONFIG:?请先确认兼容现有房间的后台配置}"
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

- **Vercel 切换失败。** 流水线尝试将此前的网页部署重新设为生产，并核对正式域名。通过检查的新后台继续服务旧网页。若恢复未获确认，在 Vercel 查看生产域名的当前指向，将此前兼容的生产部署重新设为生产并验证 HTTPS。首次发布没有旧网页时，检查正式域名是否已切换，修复 DNS、证书或部署后重试。若人工恢复后台，确保它兼容当前正式网页。

CI 的 R2 配置保存在 Vultr 的私有 `r2-config` 目录。发布根目录、`releases` 和 `r2-config` 均由部署账号所有且权限为 `0700`。文件与发布目录同名并加 `.env` 后缀，权限为 `0600`。使用过 CI R2 的发布目录保留 `.ci-r2` 标记。保留恢复所需文件，并确认选中的配置仍能访问现有房间使用的媒体域和桶。发布目录、对应的私有配置和镜像供故障恢复使用。清理前在服务器核对正在运行的 Compose 容器、Caddy 的挂载来源和上一个健康版本，保留对应目录、私有配置及镜像。日常升级和恢复均保留持久卷。

## 隔离验收与首次生产记录

- `npm run check`、`npm test`、`npm run test:release` 验证代码与隔离发布流程。发布夹具使用本地 Git 仓库并替代 SSH、Compose 和 Vercel 的外部命令，覆盖默认与自定义 SSH 端口、缺失配置、主机身份异常、连接失败、构建和健康检查错误、Vercel 切换及回退、同 SHA 重试和旧 SHA 跳过。
- `npm run test:release:compose` 在独立 Linux Docker Engine 上验证首次启用和两次升级。需要回环 TCP 18443 端口、Compose v2、curl 和 jq。夹具创建专用项目和卷，使用 Caddy 本地 CA 检查 HTTPS，并验证应用数据与 CA 卷得以复用。
- Use the existing split HTTPS desktop WebKit fixtures for the React candidate. For historical ordinary Room compatibility, the separate legacy invitation harness covers guest approval, authorized `206`, playback, and seeking. That harness needs the pre-Pairing web checkout and runs only when the project owner explicitly requests Chromium for the current work. [Split deployment validation](split-deployment.md#isolated-desktop-webkit-validation)

实际生产首发由维护者另行启用。核对域名、凭据和既有卷后，运行当前 `main` 的 **Release production**。通过两个正式 HTTPS 域检查网页和后台的 SHA，再用公开片源在独立验收房间测试登录、审批、播放和跳转。记录 Actions 运行链接、日期、两端 SHA、HTTPS 和浏览器验收结果及是否复用原卷。配置、Cookie、邀请、媒体地址、影片及原始日志留在私有位置。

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

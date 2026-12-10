# B 站一起看

Open the homepage in an enrolled host browser and paste a public Bilibili BV link into **Create viewing**. Each new viewing opens a distinct Room URL and starts preparing the selected part. The page shows the import status and offers an in-place retry for recoverable failures.

Use **Pairing management** on the host homepage to create a one-time invitation. Open it in the guest browser and use the request code to approve the pairing as host. The guest browser can bookmark `/pair`, which opens the latest Room assigned to its active Pairing. A new Room gets the Pairing active at creation. Approval can assign the latest viewing if its guest seat has never been assigned. Revoking the pairing removes that browser's access, and rooms already assigned to it keep their original audience.

## Paired viewing and state ownership

The [fixed-pair PRD](https://github.com/plutoless/bili-watch-party/issues/36) defines the host and guest journeys. The December 10, 2026 [host-access decision](https://github.com/plutoless/bili-watch-party/issues/88) replaces interactive password entry with administrator-issued, single-use browser enrollment. This preserves server authorization and existing Room and Pairing links without introducing a separate identity service. [PR #89](https://github.com/plutoless/bili-watch-party/pull/89) implements the change. For any deployed instance, verify its web and API revisions before assuming it supports enrollment.

| What survives a change? | Where it is owned |
| --- | --- |
| Host authorization across reload or a server restart | The [enrollment store](src/host-enrollment.js) persists device digests in the backend data volume. The browser presents its device credential to renew a short-lived host session. The [server](src/server.js) verifies privileged requests. A guest Pairing confers guest access only. |
| A guest's current entry and a particular viewing | The [Room store](src/rooms.js) and [Pairing module](src/admission.js) bind the guest to a seat. The web entry at `/pair` resolves the current Room. A saved Room URL still identifies its original viewing. Knowing that URL grants no seat. |
| Playback when one participant leaves | The Room owns shared intent and seat presence. The [opening controller](src/room-opening.js) coordinates readiness with the [RTC publisher](src/rtc-publisher.js). On an RTC-enabled Room, one absent seat does not stop a healthy publication. After both seats are absent for 60 seconds the Room parks at its acknowledged position. See the [lifecycle decision and limits on crash recovery](docs/adr/0001-room-and-rtc-publication-lifecycle.md). |

Both current seats can show presence while import is still running. [Issue #39](https://github.com/plutoless/bili-watch-party/issues/39) covers the journey through source readiness.

## Legacy Room behavior

The per-room invitation, buffering and playback behavior below applies to legacy Rooms, including those created by the prior web revision during a backend-first update. For paired RTC first playback, use the [isolated staging guide](docs/rtc-first-playback.md).

视频就绪后，两端各点一次「准备好了」。页面显示双方的就绪情况，房主可播放、暂停或拖动进度。访客的播放器自动跟随。跳转时，两端会暂停并等待在目标位置就绪，随后按房主原先的播放状态继续或保持暂停。如果浏览器阻止起播，页面会提示再次点按，房间会等待。

两端都可以进入网页全屏，查看播放时间、进度和缓冲状态。全屏播放时轻点画面会显示控制栏，退出入口会一直显示。影片结束后，房主可以重播或结束房间。

任一端缓冲、掉线或离开观影页面时，房间会暂停。恢复连接、在原标签页刷新或回到前台后，播放器会回到共享位置，双方就绪后才继续。房主在等待期间仍可暂停，即使房主当时掉线，暂停也会在恢复连接后同步。若刷新后的浏览器要求新的手势，原席位会保留，页面会提示再次点按。

邀请有效期为 30 分钟。重复提交、刷新和导入重试保留原房间及其邀请状态。房主可以在「管理房间」里更换或撤销邀请。更换或撤销邀请会使旧链接和未批准申请失效，已批准的访客可继续观看。结束房间会立即撤销邀请、访客会话及本地媒体访问，包括已开始传输的响应，正在运行的导入也会取消。服务保留最小的结束记录和本地成品到清理期限，默认 24 小时。服务启动时和运行中每分钟检查一次清理期限。已分享的 R2 公开媒体链接仍可访问，直到对象按媒体桶的生命周期规则删除。

## 本机运行

准备 Node.js 24、FFmpeg 和 FFprobe。启动服务器的机器需要能访问 B 站公开 API 和媒体 CDN。

```sh
npm ci
npm start
```

In a private administrator terminal, run `node src/host-enrollment.js` with the same data directory and origin settings as the running server. For Compose, run `docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" exec app node src/host-enrollment.js` against the deployment's project. Deliver the printed single-use link privately to the host and open it in the intended browser within 15 minutes. The browser returns to the homepage and can open its existing Room links. An enrolled browser automatically renews its 12-hour session, including after a backend restart. Issue a fresh link for first use, a new browser, or cleared or expired device credentials. Keep enrollment links and the data volume private.

| 环境变量 | 用途 |
| --- | --- |
| `PORT` | 本机端口，默认 3000 |
| `DATA_DIR` | 运行数据目录，默认 `~/.bili-watch-party` |
| `PUBLIC_ORIGIN` | 浏览器访问的 HTTPS 源地址，本机 HTTP 运行时留空 |
| `WEB_ORIGIN` | 拆分部署时允许的正式网页 HTTPS 源地址，单机运行时留空 |
| `ENDED_ROOM_RETENTION_HOURS` | 已结束房间的成品与结束记录保留小时数，默认 24 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 可选，指定程序路径，默认从 PATH 读取 |

HTTPS host and guest cookies use `Secure`, `HttpOnly` and `SameSite=Strict`. Approved guests can refresh and return in the same browser until the Room ends. Keep runtime data, configuration and logs outside the repository. Each data directory belongs to one server process. Imports run sequentially and the server removes temporary files after import and on restart.

## Linux 单机 HTTPS 部署

1. 在一台可访问 B 站公开 API 和媒体 CDN 的 Linux 主机上准备 Docker Engine 和 Docker Compose v2。将部署域名解析到主机，放行 TCP 80 和 443，并确认这两个端口可用。发布 AAAA 记录前确认对应 IPv6 地址也能访问这两个端口。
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

3. 可在该配置中设置 `WATCH_DATA_VOLUME`（默认 `bili-watch-party-rooms`）、`WATCH_TLS_VOLUME`（默认 `bili-watch-party-tls`）和 `ENDED_ROOM_RETENTION_HOURS`。在仓库根目录启动：

   ```sh
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" config --quiet
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" up -d --build
   ```

4. 从配置的 HTTPS 域名打开房主入口。Caddy 为域名申请及续期证书，并在同一个容器网络命名空间内通过回环地址访问应用。对主机只发布代理的 TCP 80 和 443。应用数据卷保存 SQLite、暂存文件和成品，Caddy 数据卷保存证书及其私钥。配置和这些卷仅供服务器管理员访问。
5. 升级应用时使用 `up -d --build --force-recreate` 一起重建两个容器。迁移时先停止服务，再将应用数据卷复制至新主机的对应卷，保留卷内文件的权限和属主。复用域名时也可迁移 Caddy 数据卷。验证新主机的 DNS、HTTPS 和导入后再切换访问。日常停止用 `stop` 保留卷。

## Vercel 网页与 Vultr 后台

分别托管时，房主和访客使用同一个网页域，网页 API 访问同站的后台 HTTPS 域。默认媒体保存在 Vultr 数据卷中，按房间会话授权。也可启用 R2 公开媒体，浏览器从独立的媒体域直读成品。参见 [自动发布与恢复](docs/production-release.md)、[手动拆分部署](docs/split-deployment.md) 和 [R2 公开媒体](docs/r2-media.md)。

## 支持的片源与恢复

- The importer accepts public BV submissions such as `https://www.bilibili.com/video/BV1TDyazeEuY`. Add `?p=2` for part 2. The default is part 1. Retrying a create request returns its original Room. Submitting the same part as a new viewing creates a different Room.
- 导入页显示等待、下载、准备、就绪或失败。网络异常、服务重启导致中断等可恢复错误可在原房间重试。重试请求针对页面上显示的失败尝试，同一请求只会启动一次新尝试。
- 使用可公开获取的 H.264/AAC 分离轨道（至多 480p，每条轨道最大 512 MiB）。支持范围为 BV 投稿及其分 P。

## 验收

```sh
npm run check
npm test
```

The pairing and import browser check uses three fresh desktop WebKit contexts and a controlled local importer.

```sh
npx playwright install webkit
node --test test/pairing-browser.test.js
```

需要浏览器验证时按 [项目验收规则](AGENTS.md#validation) 使用桌面 WebKit。使用 Playwright 时可用 `npx playwright install webkit` 安装所需浏览器。多人流程使用独立会话。

### 明确要求 Chromium 或混合引擎时

The Chromium and mixed-engine commands below describe the legacy viewing flow. Run them against a revision or deployment that still offers that flow from its homepage.

现有 `npm run test:browser` 会启动 Chromium 和 WebKit。仅在项目负责人明确要求本轮使用 Chromium 时，才运行下列命令。

```sh
npx playwright install chromium webkit
SYNTHETIC_VIDEO=1 npm run test:browser
BROWSER_SYNTHETIC_SPLIT=1 SYNTHETIC_VIDEO=1 npm run test:browser
npm run test:browser
SIMULATE_FIRST_FAILURE=1 npm run test:browser
```

HTTP 测试用合成样本覆盖导入和重试、邀请轮换和过期、并发审批、媒体权限、播放命令版本与就绪门控，以及结束房间后的清理。现有 `npm run test:browser` 夹具在桌面以 Chromium 模拟 Pixel 7、以 WebKit 模拟 iPhone 13，覆盖同引擎和混合引擎配对。每次都用独立的房主、访客和第三方会话验证邀请与准入、首页回房、共享播放、就绪与手势反馈、暂停、跳转、纠偏和房间结束。验收环境按 [项目验收规则](AGENTS.md#validation) 选择。

拆分夹具在不同的回环 HTTPS 源分别运行网页和 API。浏览器夹具覆盖两种视口方向、全屏进出、单次点按唤出控制栏、访客手势与快捷键、显式重播以及结束后的媒体拒绝。

默认浏览器测试从网页提交公开投稿 `BV1TDyazeEuY`。用 `SIMULATE_FIRST_FAILURE=1` 注入首次导入断线，再从原房间重试。本地也可以用 `SYNTHETIC_VIDEO=1` 生成临时 H.264/AAC 视频并控制导入时机和邀请过期，两项开关可以同时使用。两种模式都通过服务端提供的视频，在浏览器里读取真实播放器位置。自管测试服务时还用 FFprobe 检查轨道并用 FFmpeg 完整解码一份成品。

同步采样在两端实际进度均通过 0.25 秒后再留出 1.5 秒，随后每 100 毫秒比较一次，共 10 秒、100 个配对采样点。测试用八轮往返中耗时最低的一轮，将各页面的单调时钟对齐到测试进程，再对各播放器读取的 `currentTime` 做线性插值。采样期间无需房主操作，自动纠偏时的采样点也照常计入，要求至少 95% 的绝对进度差严格小于 0.5 秒。访客的播放状态请求加入 80 毫秒单向延迟。测试单独验收手势失败和重试、延迟跳转确认、暂停时跳转、越权命令与纠偏。

恢复验收在独立会话中暂扣实际 MP4 响应以验证缓冲，用浏览器离线模式并中止播放状态请求来触发掉线。覆盖连续跳转时旧就绪迟到、缓冲时暂停、房主离线时请求暂停、访客刷新和前后台切换。输出记录恢复后共同前进 0.25 秒的耗时和两端进度差，并在刷新恢复后再做一次稳定采样。若浏览器模拟无法产生原生标签页可见性变化，测试会注入 `visibilitychange` 并在输出中注明。

在获准用于验收的共享部署上，默认使用为本轮保留的公开片源，按 [R2 验收的房间归属检查](docs/r2-media.md#验收) 手动操作。查看首次 `POST /api/rooms` 的响应，仅在收到 `201` 且确认返回的是本轮新房间后继续。收到 `200`（复用房间）或无法确认归属时立即停止该次验收并离开房间，避免任何后续写操作。

To reuse an approved test address, first [verify the live web and API revisions](docs/production-release.md#隔离验收与首次生产记录) and confirm the expected media mode for that deployment. After the new room is confirmed, check the actual playback request. Protected media uses the backend's `/media/` route with a room session. Public media goes directly to the configured R2 media origin. If the revision, media mode, or room ownership cannot be confirmed, stop that acceptance run.

Sign in to the app as host to create or manage the test room, using the existing browser session if it is still valid. Guests use the invite and host approval. The public web page, release marker, and public R2 reads can be checked without signing in. A provider dashboard sign-in is needed only for authorized dashboard work when an existing session or another authorized interface is unavailable. Importing a supported public Bilibili submission requires no Bilibili login.

Run `npm run test:browser` only when the owner requests Chromium for this work and the environment can create and end Rooms for the configured public source. Set `BROWSER_ORIGIN` to the deployed HTTPS site and supply one fresh host enrollment token per host browser via the space-separated `BROWSER_HOST_ENROLLMENTS` variable. For split deployments, set `BROWSER_API_ORIGIN` to the backend. Protected-media checks verify authorized Range responses and denial for other sessions. For R2, set `BROWSER_MEDIA_ORIGIN` to verify the public media origin, anonymous 206 responses, and protected Room and playback controls. Production lifecycle, deletion and reimport have separate acceptance checks. For isolated Compose, use `WATCH_BIND_IP=127.0.0.1`, `WATCH_HTTPS_PORT=8443`, and `PUBLIC_ORIGIN=https://localhost:8443`. Set `BROWSER_LOCAL_TLS=1` for a loopback test CA and separately verify TLS against that CA. Set `BROWSER_DATA_DIR` for protected-media FFprobe and FFmpeg decode checks. Keep runtime data and logs outside the repository.

# Vercel 网页与 Vultr 后台的手动部署

由 GitHub Actions 管理的生产项目请使用 [自动发布与恢复](production-release.md)。以下手动步骤适用于独立实例。

可选的公开媒体存储见 [R2 公开媒体](r2-media.md)。

| 入口 | 示例 | 用途 |
| --- | --- | --- |
| Vercel 网页 | `https://watch.example.org` | 房主登录、房间和邀请链接 |
| Vultr 后台 | `https://api-watch.example.org` | 房间 API、导入、播放同步和受保护的媒体 |

替换两个示例域名并使用同一可注册域名下的两个 HTTPS 子域。浏览器把两者视为不同 Origin，但仍是同站。房主和访客的 Cookie 由后台签发，仅发往后台主机，保留 `Secure`、`HttpOnly` 和 `SameSite=Strict`。后台只允许正式网页的精确 Origin 发起带凭据的跨源请求。Vercel 的预览域与 `.vercel.app` 地址无法使用生产后台的会话，请从绑定的正式网页域打开应用及分享链接。

## 首次设置 Vultr

1. 在可访问 B 站公开 API 和媒体 CDN 的 Linux 主机上安装 Docker Engine 与 Compose v2。部署账号需要读取源码和服务器配置，并有权运行 Docker Compose。把后台域的 DNS 解析到 Vultr，放行 TCP 80 和 443。确认浏览器可直连该地址。
2. Check out the release commit and keep its configuration outside the repository, readable only by the deployment account. Preserve the existing Compose project name and volume configuration. Set `PUBLIC_ORIGIN` to the backend origin and `WEB_ORIGIN` to the frontend origin. For a new installation with no configuration file, run the following commands.

   ```sh
   mkdir -p "$HOME/.config/bili-watch-party"
   (
     umask 077
     printf 'PUBLIC_ORIGIN=%s\nWEB_ORIGIN=%s\n' \
       'https://api-watch.example.org' 'https://watch.example.org' \
       > "$HOME/.config/bili-watch-party/compose.env"
   )
   ```

3. Validate and start Compose from the repository root. Use the same project and volume names across migrations and upgrades to preserve app data and Caddy certificates. Caddy obtains the certificate for the new backend domain.

   ```sh
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" config --quiet
   docker compose --env-file "$HOME/.config/bili-watch-party/compose.env" up -d --build --force-recreate
   curl -sS -o /dev/null -w '%{http_code}\n' https://api-watch.example.org/api/session
   ```

   未登录的 HTTPS 会话探测预期返回 `401`。运行 `docker compose ps` 时使用同一份 `--env-file` 和项目名。日志留在服务器或私有验收目录。运维和卷配置参见 [Linux 单机 HTTPS 部署](../README.md#linux-单机-https-部署)。

## 手动发布 Vercel 网页

1. Configure a manually deployed Vercel project and verify its production domain, such as `watch.example.org`. Set the public Production variable `API_ORIGIN=https://api-watch.example.org` with no trailing slash.
2. Use Node.js 24 or later and a clean checkout of the same commit. `vercel.json` runs `npm run build:web` to write the React distribution and public API origin to `dist/`. It rewrites `/pair`, `/rooms/:id`, and `/invite/:id` to the static entry. The prebuilt deployment uploads that static output.

   ```sh
   vercel link
   vercel pull --yes --environment=production
   vercel build --prod
   vercel deploy --prebuilt --prod
   ```

   参考 [Vercel 本地构建](https://vercel.com/docs/cli/build) 和 [预构建发布](https://vercel.com/docs/cli/deploy#prebuilt)。
3. Check that the deployment serves the homepage, `/pair`, and Room and invitation deep links with the expected API origin and security policy. Use the isolated desktop WebKit fixtures below to verify sign-in, creation, Pairing, and invitation behavior.

## Isolated desktop WebKit validation

Run the existing candidate fixtures from the candidate checkout. They build the React entry and start isolated HTTPS web and API origins with synthetic data. The host fixture covers sign-in, session refresh, creation, and Room navigation. The Pairing and invitation fixture uses independent browser contexts for guest links, approvals, and refresh.

```sh
npm ci
npx playwright install webkit
npm run test:browser:host
node --test test/pairing-candidate-browser.test.js
```

### Serve the candidate on loopback HTTPS

To serve the candidate through Caddy, use separate loopback HTTPS origins. Set backend `PUBLIC_ORIGIN=https://localhost:8443` and `WEB_ORIGIN=https://localhost:8444`. With Compose, set `WATCH_BIND_IP=127.0.0.1`, `WATCH_HTTPS_PORT=8443`, and use a separate Compose project, data volume, and TLS volume. You can also proxy port 8443 to a local Node.js 24 backend.

```sh
npm ci
API_ORIGIN=https://localhost:8443 npm run build:web
export WATCH_WEB_DIST="$PWD/dist"
```

Add this static site to the isolated Caddy configuration. Use a private temporary directory for Caddy data and configuration, and verify TLS on both origins with the Caddy local CA.

```caddyfile
{
    admin off
    skip_install_trust
    auto_https disable_redirects
}

https://localhost:8444 {
    bind 127.0.0.1
    tls internal
    header Permissions-Policy "microphone=()"
    header Referrer-Policy "no-referrer"
    header Content-Security-Policy "frame-ancestors 'none'"
    header X-Content-Type-Options "nosniff"
    @deep path_regexp ^/(pair|(rooms|invite)/[a-f0-9-]+)$
    rewrite @deep /index.html
    root * {$WATCH_WEB_DIST}
    file_server
}
```

### Legacy invitation harness

`npm run test:browser` launches Chromium and WebKit. Run it and install its browsers only when the project owner explicitly requests Chromium for the current work. The harness creates and ends ordinary Rooms through the old invitation workflow. It needs a pre-Pairing web checkout whose homepage creates Rooms with `POST /api/rooms`, such as revision `9e124d6d52fc9b8da68e3ceb6fa7b058355d8bc6`. The current checkout's `build:web:legacy` still builds a homepage that creates paired Rooms.

For the built-in split harness, set `LEGACY_WEB_SOURCE` to the absolute path to that checkout. The harness builds the historical web source itself. Run these commands from the current checkout with FFmpeg and FFprobe installed.

```sh
(cd "$LEGACY_WEB_SOURCE" && npm ci)
npx playwright install chromium webkit
BROWSER_WEB_SOURCE="$LEGACY_WEB_SOURCE" BROWSER_SYNTHETIC_SPLIT=1 SYNTHETIC_VIDEO=1 npm run test:browser
```

For the Caddy setup above, run the explicit legacy build from the historical checkout and set `WATCH_WEB_DIST` to its `dist/` before starting the static site. Supply one fresh enrollment token per host browser in the space-separated `BROWSER_HOST_ENROLLMENTS` environment variable. `BROWSER_LOCAL_TLS=1` allows the local test certificates. `BROWSER_DATA_DIR` optionally points to readable backend data for FFprobe and full decode checks.

```sh
(cd "$LEGACY_WEB_SOURCE" && API_ORIGIN=https://localhost:8443 npm run build:web)
export WATCH_WEB_DIST="$LEGACY_WEB_SOURCE/dist"
```

```sh
BROWSER_ORIGIN=https://localhost:8444 BROWSER_API_ORIGIN=https://localhost:8443 \
  BROWSER_LOCAL_TLS=1 npm run test:browser
```

### Historical legacy invitation results

The original loopback Caddy run imported public video `BV1TDyazeEuY` in Chromium with Pixel 7 emulation and WebKit with iPhone 13 emulation. Both engines verified sign-in, Room and invitation refresh, guest approval, playback and seeking. Authorized `HEAD` returned `200`, cross-origin video ranges returned `206`, unapproved media access returned `401`, and a foreign Origin received `403`. The 818.79-second H.264 480p and AAC output decoded in full. That run covered the legacy Room and invitation rewrites and the isolated single-host and split Compose configurations.

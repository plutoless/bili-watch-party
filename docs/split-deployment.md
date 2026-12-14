# Manual split deployment on Vercel and Vultr

Use this procedure for an independent instance. For a GitHub Actions deployment, follow the [production release guide](production-release.md).

| Endpoint | Example | Purpose |
| --- | --- | --- |
| Vercel frontend | `https://watch.example.org` | Host sign-in, Pairing and Room links |
| Vultr backend | `https://api-watch.example.org` | Room API, imports, seat authorization and RTC playback |

Use two HTTPS subdomains under the same registrable domain. They are distinct origins but same-site. The backend issues host-only Secure, HttpOnly, SameSite=Strict cookies and permits credentialed requests from the exact production frontend origin. Open and share links on the production domain. Preview and vercel.app domains cannot use production sessions.

## Set up Vultr

1. Install Docker Engine and Compose v2 on a Linux host that can reach the Bilibili API and media CDN. Give the deployment account access to source, configuration and Docker Compose. Point backend DNS at Vultr, allow TCP ports 80 and 443, and verify browser connectivity.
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

   An unauthenticated HTTPS probe should return `401`. Use the same env file and project name for `docker compose ps`. Keep logs private. See [single-host HTTPS](../README.md#single-host-https-on-linux) for volume management.

## Deploy the Vercel frontend

1. Configure a manually deployed Vercel project and verify its production domain, such as `watch.example.org`. Set the public Production variable `API_ORIGIN=https://api-watch.example.org` with no trailing slash.
2. Use Node.js 24 or later and a clean checkout of the same commit. `vercel.json` runs `npm run build:web` to write the React distribution and public API origin to `dist/`. It rewrites `/pair` and `/rooms/:id` to the static entry. The prebuilt deployment uploads that static output.

   ```sh
   vercel link
   vercel pull --yes --environment=production
   vercel build --prod
   vercel deploy --prebuilt --prod
   ```

   See [Vercel local builds](https://vercel.com/docs/cli/build) and [prebuilt deployments](https://vercel.com/docs/cli/deploy#prebuilt).
3. Check that the deployment serves the homepage, `/pair`, and Room deep links with the expected API origin and security policy. Use the isolated desktop WebKit fixtures below to verify sign-in, creation, and Pairing.

## Isolated desktop WebKit validation

Run the existing candidate fixtures from the candidate checkout. They build the React entry and start isolated HTTPS web and API origins with synthetic data. The host fixture covers sign-in, session refresh, creation, and Room navigation. The Pairing fixture uses independent browser contexts for guest links, approvals, and refresh.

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
    @deep path_regexp ^/(pair|rooms/[a-f0-9-]+)$
    rewrite @deep /index.html
    root * {$WATCH_WEB_DIST}
    file_server
}
```

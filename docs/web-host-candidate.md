# Host frontend candidate

Issue #48 adds a React host homepage to an opt-in static build. Build the candidate in a dedicated checkout for isolated validation. The default `npm run build:web` command and production release use the legacy entry. Both builds replace `dist/`.

```sh
npm ci
API_ORIGIN=https://api-watch.example.org RELEASE_SHA="$(git rev-parse HEAD)" npm run build:web:host
```

Set `API_ORIGIN` to the isolated backend HTTPS origin and configure that backend with the matching `PUBLIC_ORIGIN` and the isolated frontend's `WEB_ORIGIN`. Serve `dist/` with the existing `vercel.json` headers and rewrites. The build uses the same API-origin, release-marker, media-origin and optional RTC SDK settings as the default build. Its route entry mounts React at `/` and loads the legacy app for the existing Room, invitation and guest Pairing URLs. The host Pairing button opens the legacy dialog and returns to the candidate homepage on close. #49 owns the Pairing and invitation migration, #50 owns the Room migration, and #51 owns the production switch.

The homepage uses TanStack Router for the route and document navigation, and TanStack Query for the session probe, sign-in and Room creation. The legacy stylesheet preserves the released layout. Tailwind utilities and the adapted shadcn Button and Input primitives live in `web/src/`. Tailwind Preflight is omitted while the candidate shares the legacy stylesheet.

## Local acceptance

```sh
npm ci
npx playwright install webkit
npm run lint:web
npm run typecheck:web
npm run test:browser:host
```

The browser check uses desktop WebKit at 1280 × 800, a temporary backend data directory, a synthetic host password, and two dynamically allocated loopback HTTPS origins. It tests the built static files against the real backend with a synthetic importer. It covers the release marker and security policy, sign-in feedback, cookie flags and credentialed refresh, rejection of a foreign Origin, host layout parity, keyboard access to Pairing, expired-session draft retry, and the Room URL returned by creation. It cleans up its data and local TLS material. It requires Node.js 24, OpenSSL and an available Playwright WebKit installation. This check uses neither Docker nor an RTC provider.

The host check builds from the checkout that supplies its release marker. Run `BROWSER_WEB_SOURCE=/dev/null npm run test:browser:host` to exercise it with an unusable legacy source override. The mixed-engine fixture retains its existing source override behavior.

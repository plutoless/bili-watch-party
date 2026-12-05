# Host frontend candidate

Issues #48–#50 add the React host homepage, Pairing management, guest entrypoints, and paired Room. Issue #51 selects that build for the production workflow. Use a dedicated checkout for isolated validation. `npm run build:web:legacy` builds the previous frontend for compatibility checks. Both builds replace `dist/`.

```sh
npm ci
API_ORIGIN=https://api-watch.example.org RELEASE_SHA="$(git rev-parse HEAD)" npm run build:web
```

Set `API_ORIGIN` to the isolated backend HTTPS origin and configure that backend with the matching `PUBLIC_ORIGIN` and the isolated frontend's `WEB_ORIGIN`. Serve `dist/` with the existing `vercel.json` headers and rewrites. Both builds accept the same API origin, release marker and optional media origin. The React build bundles one Agora Web SDK through `agora-rtc-react` and loads it when a paired Room attaches a receiver. `RTC_WEB_SDK_FILE` configures the standalone SDK for the legacy build.

The candidate mounts React at `/`, `/pair`, `/invite/:id` and paired `/rooms/:id`. Pairing management is a dialog on the homepage. A returning paired guest follows the Room URL chosen by the backend. An approved guest using a legacy invitation stays at `/invite/:id` and uses the released player. Unpaired legacy Rooms and direct `/index.html` visits use the incumbent view. The compatibility link `/index.html?manage=pairing` opens the React homepage and its Pairing dialog.

The candidate uses TanStack Router for routing and TanStack Query for homepage and Pairing server state. The existing Room workflow owns Room requests and receiver lifecycle. The legacy stylesheet preserves the released layout. Tailwind utilities and the adapted shadcn Button and Input primitives live in `web/src/`. Tailwind Preflight is omitted while the candidate shares the legacy stylesheet.

## Local acceptance

```sh
npm ci
npx playwright install webkit
npm run lint:web
npm run typecheck:web
npm run test:browser:host
node --test test/pairing-candidate-browser.test.js
```

Both browser checks use desktop WebKit at 1280 × 800, a temporary backend data directory, a synthetic host password, and two dynamically allocated loopback HTTPS origins. They test the built static files against the real backend with a synthetic importer and clean up their data and local TLS material. They require Node.js 24, OpenSSL and Playwright WebKit, and run without Docker or an RTC provider.

The host check covers the release marker and security policy, sign-in feedback, cookie flags and credentialed refresh, rejection of a foreign Origin, host layout parity, keyboard access to Pairing, expired-session draft retry, and the Room URL returned by creation.

The Pairing check uses separate host and guest browser contexts. It covers obsolete and revoked fragments, a reload after the server commits a redemption whose reply is lost, pending and approved feedback, the guest's return to the latest Room after leaving, and Room and media denial after Pairing revocation. It also covers legacy invitation refresh, rotation, approval, admission after revoking a used invitation, and media denial after ending the Room. Synthetic media bytes exercise the protected endpoint and player handoff.

The host check builds from the checkout that supplies its release marker. Run `BROWSER_WEB_SOURCE=/dev/null npm run test:browser:host` to exercise it with an unusable legacy source override. The mixed-engine fixture retains its existing source override behavior.

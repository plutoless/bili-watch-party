# React frontend

The host enrolls and manages Pairing at `/`. The guest redeems their Pairing invitation and returns to the latest viewing at `/pair`. Both seats can open the stable `/rooms/:id` URL directly. Each Room uses the bundled Agora Web SDK when an RTC receiver attaches.

For a single-host installation, run `npm ci` and `npm start`. The startup script builds the same-origin frontend in `dist-local/` before starting the server. In Compose the image builds that frontend during packaging.

For a split deployment, set `API_ORIGIN` to the backend HTTPS origin and run `npm run build:web`. Serve `dist/` on the frontend origin and configure the backend's `WEB_ORIGIN` accordingly. Set `RELEASE_SHA` to include the release marker. See the [split deployment guide](split-deployment.md) for HTTPS configuration and desktop WebKit validation.

With Playwright WebKit installed, run `npm run test:browser:room` to verify the mounted Room with local media. The check presents two generated color markers in order and follows the selected audio track to the receiver's playback element. After normal rollout, verify actual opening video and audible audio on the host and paired guest using a qualified RTC source.

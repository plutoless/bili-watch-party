# App stage appended to the pinned RTC toolchain Dockerfile.
FROM runtime AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY web ./web
COPY public ./public
COPY scripts/build-web.js ./scripts/build-web.js
COPY src/rtc-web.js src/cover.js ./src/
RUN npm run build:web:local

FROM runtime AS app
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY --from=frontend /app/dist-local ./dist-local
COPY native/opening/startup-profile.mjs ./native/opening/startup-profile.mjs
COPY bundle /opt/bili-rtc/
RUN chmod 0555 /opt/bili-rtc

ARG RELEASE_SHA
LABEL org.opencontainers.image.revision=$RELEASE_SHA
ENV RELEASE_SHA=$RELEASE_SHA
ENV DATA_DIR=/data
USER 1000:1000
CMD ["node", "src/server.js"]

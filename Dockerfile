FROM node:24-bookworm-slim AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY web ./web
COPY public ./public
COPY scripts/build-web.js ./scripts/build-web.js
COPY src/rtc-web.js src/cover.js ./src/
RUN npm run build:web:local

FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /data

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY --from=frontend /app/dist-local ./dist-local
COPY native/opening/startup-profile.mjs ./native/opening/startup-profile.mjs
USER node
ENV DATA_DIR=/data
ARG RELEASE_SHA
ENV RELEASE_SHA=${RELEASE_SHA}
CMD ["node", "src/server.js"]

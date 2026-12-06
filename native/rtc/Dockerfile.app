# App stage appended to the pinned RTC toolchain Dockerfile.
FROM runtime AS app
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY native/opening/startup-profile.mjs ./native/opening/startup-profile.mjs
COPY bundle /opt/bili-rtc/
RUN chmod 0555 /opt/bili-rtc

ARG RELEASE_SHA
LABEL org.opencontainers.image.source=https://github.com/plutoless/bili-watch-party \
      org.opencontainers.image.revision=$RELEASE_SHA
ENV RELEASE_SHA=$RELEASE_SHA
ENV DATA_DIR=/data
USER 1000:1000
CMD ["node", "src/server.js"]

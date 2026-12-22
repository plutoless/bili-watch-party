FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node
FROM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && apt-get -o APT::Update::Error-Mode=any update && apt-get install -y --no-install-recommends ffmpeg libavformat-dev libavcodec-dev libavutil-dev libswresample-dev && ffmpeg -version | head -1
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/include/node /usr/local/include/node
WORKDIR /input
COPY sdk sdk
COPY inputs/ .
COPY production-pins.mjs publisher.go.mod mac/compile.sh mac/lease.go.txt mac/progress.patch ./
RUN --network=none bash compile.sh
FROM build AS check
COPY audio_continuity_test.go neutral_test.go sdk_test.go publisher/
COPY stats.go.txt sdk/go_sdk/rtc/comparison_stats.go
RUN --network=none cd publisher && go test -tags agora_native,raw_opening_trial,bili_decoded_production -c -o /tmp/compare.test . && LD_LIBRARY_PATH=/output/bundle SCENARIO=normal /tmp/compare.test -test.v -test.run '^(TestAudioContinuityRoom.*|TestOffline)$' && touch /passed
FROM node
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=check /passed /opt/checked
COPY --from=build /output/bundle/ /opt/bili-rtc/
WORKDIR /opt/worker
COPY package.json ./
COPY src src
RUN chmod -R a+rX /opt/worker && chmod 555 /opt/bili-rtc
RUN install -d -o node -g node -m 700 /var/lib/bwp-mac
USER node
ENTRYPOINT ["node","src/mac/worker.js"]
COPY --chmod=444 mac/check-reader.mjs fixture.sh ./
RUN --network=none node src/mac/worker.js --check && bash fixture.sh /tmp/fixture.mp4 && node check-reader.mjs && rm /tmp/fixture.mp4

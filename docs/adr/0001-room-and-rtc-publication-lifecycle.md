# Keep the room URL stable across RTC publications

A room keeps its URL across RTC publications so the host and guest can return to the same viewing. Deliberately starting a new viewing creates a new room and leaves playback in an occupied previous room running.

An occupied seat keeps a playing RTC publication running. After both seats have been continuously absent for 60 seconds, stop the publication and save the acknowledged source position in the room.

For 24 hours from that stop, the host can use the original URL and the same media to start a new RTC publication from the saved position. Once that window expires, the original URL shows the room as expired.

Periodic checkpoints and recovery of active playback after an unclean crash are out of scope for v1.

[PRD #36](https://github.com/plutoless/bili-watch-party/issues/36)

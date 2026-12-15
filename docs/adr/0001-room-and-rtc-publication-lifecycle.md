# Keep the room URL stable across RTC publications

A Room keeps both its management and viewing links across RTC publications so the host and guest can return to the same viewing. Deliberately starting a new viewing creates a new room and leaves playback in an occupied previous room running.

A healthy RTC publication remains allocated while either seat is occupied, including when either seat pauses. Losing a seat preserves the current playback intent, so paused media stays paused. After both seats have been continuously absent for 60 seconds, stop the publication and save the acknowledged source position where playback actually stopped.

For 24 hours from that stop, the manager can open the management link and explicitly choose **Resume** to start a new RTC publication of the same media from the saved position. Once that window expires, the original URL shows the room as expired.

Periodic checkpoints and recovery of active playback after an unclean crash are out of scope for v1.

[PRD #36](https://github.com/plutoless/bili-watch-party/issues/36)

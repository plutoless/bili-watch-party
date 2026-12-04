# Bili Watch Party Glossary

**首次开播意图**

The current host’s intent to start playback after approving the visitor. The room can hold that intent while media or either participant is still waiting.

**房间播放控制**

The room owns participant authorization, readiness, the host’s playback intent, and the shared target for seek and recovery. The host controls playback and can explicitly end the room.

**RTC room and publisher lifetime**

The room owns the publisher. Pause, Resume, same-video Seek and receiver reconnection keep the healthy publisher and its RTC channel. The publisher owns the authored source position. A returning admitted seat rejoins and subscribes without changing the host’s intent.

Authenticated room activity renews a five-second presence lease. The room ends and retires its publisher after both leases have been expired for 60 continuous seconds. Either admitted seat returning before expiry cancels that interval.

**RTC 媒体同步**

Agora RTC owns alignment of audio and video playback across participants. Network jitter can cause temporary differences in what each participant sees or hears.

**RTC 播放验收**

Issue #23 verifies approval, automatic opening once both seats are Ready, visible video and audible audio at both seats, same-publisher reconnection after either seat refreshes, same-publisher host playback controls, and exact retirement on End or after continuous absence. Timing differences between participants are outside this acceptance test.

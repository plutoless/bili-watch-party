# Bilibili Watch Party glossary

A host and a guest watch the same film together. They can return to the same viewing across separate playback sessions.

## Language

**Room**:
One viewing of a particular video, with one seat for the host and one for the guest.

**Management link**:
The private, reusable address for the host seat of a **Room**. Its holder can share the **Viewing link**, initiate **Resume** and end playback.

**Viewing link**:
The private, reusable address for the guest seat of a **Room**. Either seat can choose **Pause**, **Continue** or Seek during playback.

**RTC Publication**:
One session that delivers synchronized sound and picture to both seats of a **Room**.

**Pause**:
A deliberate stop requested by either seat that keeps the current **RTC Publication** open. Playback stays paused until a participant chooses **Continue**.
_Avoid_: Buffering

**Continue**:
Returning to playback after **Pause** within the same **RTC Publication**. Either seat can choose it.
_Avoid_: Resume

**Parked Room**:
A **Room** retained for **Resume** with a **Saved position** after both seats have been continuously absent for 60 seconds and the **RTC Publication** has stopped.

**Interrupted Room**:
A **Room** retained for recovery after its **RTC Publication** stopped unexpectedly. The source may need repair before **Resume** is available.

**Resume**:
A host-initiated return to a **Parked Room** or **Interrupted Room** through a new **RTC Publication**. Both seats confirm before playback starts again.
_Avoid_: Continue

**Displayed position**:
The place in the film shown on the **Room** progress bar. It estimates where playback is now.

**Saved position**:
The place in the film retained for **Resume**, based on a confirmed position on the current timeline. After an interruption without a reliable position, the proposed start is the beginning of the film.
_Avoid_: Displayed position

**Room chat**:
The private text history of one **Room**, available to either current seat even while alone. It survives visits and **Resume** until the film finishes, the host ends the **Room** or the **Room** expires.

**Live sharing**:
Voice or video a participant independently enables in a **Room**, even while alone. The current partner can receive it without answering, and changes at the other seat leave the participant’s choices intact.

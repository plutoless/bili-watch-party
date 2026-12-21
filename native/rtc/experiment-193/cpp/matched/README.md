# Matched unforced sender comparison

This disconnected comparison replaces the earlier timing replay with two
small senders driven by the same input. It compares the SDK paths under
natural load. Neither sender runs the Room state machine. Each uses a
fresh process, a 1.1 s neutral lead-in, the E picture gate, the same audio
profile, the same video encoder settings and the original deadlines.
Both submit one 10 ms block per audio call. The independent witness runs
throughout each trial. No credential, live connection or seek is supported.

Build with the [C++ experiment prerequisites](../README.md), empty writable
directories at `/build` and `/out`, and the pinned Go compiler.
Run `bash /rtc/experiment-193/cpp/matched/build.sh`. In a network-disabled
Linux runtime with FFmpeg, the pinned SDK on the library path, and a writable
temporary working directory, mount the output as `/bench` and a continuous
720p24 clip of at least 51 seconds as `/media.mp4`, both read-only.
Use only approved input that starts at zero and has no authored gaps.

Run `sh /bench/run gosend` and `sh /bench/run cppsend`, then reverse the
order. Start with a fresh working directory each time. Keep each successful
run's stdout in its own private file and use `python3 analyze.py file1 file2`
on the host. Preserve failures separately. A valid trial has 5,000 audio
calls, 1,200 picture calls and complete local PCM drain. The runner decodes
audio up front, then pipes pictures through FFmpeg at the same 24 fps
cadence in both arms. The script records readiness after each read so input
delays are visible. Picture input may back up while waiting on PCM.

A gap is the time between successive call starts on one lane. Count gaps
above 100 ms separately from calls lasting over 50 ms. The longest gap is
split into the previous SDK push, work up to the following input read
(including stats), and subsequent waiting. Independent wake lateness over
40 ms can overlap any of those. These are diagnostics, not acceptance
targets. The two lanes and the witness can stall together. Do not add
their durations or infer browser freezes or lip sync from these counts.

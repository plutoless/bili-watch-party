# Throwaway PCM interruption probe for #178

Can a Room pause an existing RTC Publication just by stopping submissions, disabling the track or clearing a prefetched PCM queue? Can the sender deduce the first sample to use on Continue?

Use the project's pinned AMD64 toolchain image and verified SDK directory. From this directory run `./run.sh /path/to/sdk <local-toolchain-image>`. The script checks all 156 input hashes, builds in a scratch copy with the existing toolchain recipe and runs three processes in a container without networking. No RTC credentials, Connect call, receiver, private media or running Room are involved. Keep this probe outside production builds.

The real Go v2.4.20 wrapper uses the default audio scenario, standard music profile and the native Linux AMD64 4.4.32.179 library. The probe calls PublishAudio locally to exercise the PCM consumer. Omitting this step in an initial control left the counters at zero despite successful pushes. Each block contains 480 mono PCM16 samples tagged with a block-specific amplitude. A private diagnostic file adds access to the existing local track and its native counters in the scratch copy. The counters do not expose audio content.

## How to interpret a row

Each process runs four operations across seven inputs. The main input has 18 blocks with requested delays of 0, 50, 110 and 220 ms after submission. Additional short inputs have 1, 2 and 5 blocks. Actual elapsed time includes submission overhead. The operations are stopping pushes, directly calling ClearSenderBuffer, calling InterruptAudio and disabling then re-enabling the track. No further blocks are pushed during observation.

Read each snapshot as queued / sent / pushed / dropped / missed. Snapshots occur before the trial, before the control, immediately afterward, 260 ms later, and after optional re-enable. The 260 ms interval exists only to measure subsequent changes. It is never a proposed Pause delay. Snapshots and the control call are separate operations. Compare sent deltas against the initial snapshot for each row.

## Result

The initial three runs produced 84 rows. In the nine nonempty 18-block cases per operation, stopping submissions and disabling the track both let the sender count reach all 18. Direct clear left one queued frame at the first subsequent observation in nine cases. InterruptAudio returned zero throughout and left one visible in seven of nine. In one direct-clear row, 11 of 18 were already counted as sent, the clear returned 7, and the final count reached 12. Treating the return as the exact number of discarded original blocks is unsafe. The 220 ms controls were already empty.

Sender counters cannot establish whether the residual frame contains original audio, a fade or silence. They cannot prove what the audience received or identify the first safely replayable sample. Do not derive a restart rule from a fixed one-block correction. Verify with distinguishable content on two isolated receivers before enabling prebuffering.

## Playback continuity takes priority

A small reserve helped the real SDK consumer through brief sender delays. This focused check measures sender starvation only. It does not measure a full Room, network playback, receiver audibility, or video synchronization.

The offline probe compared a one-block target checked every 10 ms with an 18-block target checked every 50 ms. Both used the same native library and 48 kHz mono 10 ms synthetic PCM. After 150 ms of warm-up, the sender delayed its next scheduled refill by a specified extra interval while the SDK consumer kept running. Each arm ran three times per delay with alternating order. The table reports the median increase in the SDK missed-frame counter during that gap, converted at 10 ms per slot.

| Extra wake delay | One block | Up to 18 blocks |
|---:|---:|---:|
| 0 ms | 0 ms | 0 ms |
| 50 ms | 60 ms | 0 ms |
| 100 ms | 100 ms | 0 ms |
| 150 ms | 160 ms | 30 ms |
| 250 ms | 250 ms | 130 ms |

The injected delay is additional to the scheduled interval. The actual gap includes wake jitter. A 180 ms reserve checked 50 ms later has about 130 ms of headroom left against a delayed wake. Queue depth and wake times vary. All 30 trials accounted for the submitted blocks after playback and showed no increment in the drop counter.

Run the same command as above with a third argument of `continuity`. The baseline models just-in-time delivery. It does not run the deployed Room scheduler. Use this result to prioritize a playback comparison in the real Room path. Avoid inferring an acceptable Pause delay or a guarantee of smooth playback from this experiment.

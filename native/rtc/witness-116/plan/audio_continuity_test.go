package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

func ffmpegFixture(t *testing.T, args ...string) []byte {
	t.Helper()
	cmd := exec.Command("/usr/bin/ffmpeg", append([]string{"-nostdin", "-v", "error"}, args...)...)
	var errors bytes.Buffer
	cmd.Stderr = &errors
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("ffmpeg: %v: %s", err, errors.String())
	}
	return out
}

func TestAudioContinuity(t *testing.T) {
	checkAudioSteps(t, "30.003", []int64{0, 240000}, []int{0, 1, -1})
}

func TestAudioContinuitySeekOnStep(t *testing.T) {
	// The next resampled span begins at 278624 or 278622 instead of
	// 278623. Preserve its first sample across both kinds of step.
	checkAudioSteps(t, "6.003", []int64{278623}, []int{1, -1})
}

func TestAudioContinuityLong(t *testing.T) {
	// 54 authored timestamp steps accumulate to 59 samples at 48 kHz.
	checkAudioSteps(t, "630.334", []int64{0, 616 * 48000}, []int{1})
}

func checkAudioSteps(t *testing.T, duration string, starts []int64, steps []int) {
	t.Helper()
	regular := filepath.Join(t.TempDir(), "regular.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=440:r=44100:d="+duration, "-c:a", "aac", regular)
	for _, start := range starts {
		want := indexedReference(t, regular, start)
		for _, step := range steps {
			t.Run(fmt.Sprintf("start_%d/step_%d", start, step), func(t *testing.T) {
				path := filepath.Join(t.TempDir(), "source.m4a")
				// AAC packet zero carries encoder priming. Change only the timestamps.
				ffmpegFixture(t, "-i", regular, "-c", "copy", "-bsf:a",
					fmt.Sprintf("setts=ts=PTS+%d*floor((N+249)/500)", step), path)
				checkDecodedPCM(t, path, start, want)
			})
		}
	}
}

// An indexed AAC decoder can restart perceptual noise substitution with a
// different noise sequence. Give the regular reference the same decoder entry.
func indexedReference(t *testing.T, path string, start int64) []byte {
	t.Helper()
	args := []string{"-copyts"}
	if start > 2*48000 {
		args = append(args, "-seek_timestamp", "1", "-ss", fmt.Sprintf("%.6f", float64(start)/48000-2), "-noaccurate_seek")
	}
	filter := fmt.Sprintf("aresample=48000:osf=s16:ochl=mono,asettb=1/48000,atrim=start_pts=%d", start)
	return ffmpegFixture(t, append(args, "-i", path, "-af", filter, "-f", "s16le", "-")...)
}

func checkDecodedPCM(t *testing.T, path string, start int64, want []byte) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	frames := make(chan frame, 1)
	var tail *rawPartial
	go func() {
		defer close(frames)
		if start == 0 {
			tail, err = readRawAudio(context.Background(), file, frames)
		} else {
			tail, err = readRecoveryAudio(context.Background(), file, frames, start)
		}
	}()
	n := 0
	mismatch := false
	for f := range frames {
		sample := start + int64(n/2)
		if f.kind != 'A' || f.aux != sample || f.pts != (sample*1000000+24000)/48000 || len(f.payload) != 960 {
			t.Errorf("unexpected PCM block at sample %d: kind %c sample %d pts %d bytes %d", sample, f.kind, f.aux, f.pts, len(f.payload))
		}
		end := min(n+len(f.payload), len(want))
		if n >= len(want) || !bytes.Equal(f.payload[:end-n], want[n:end]) ||
			f.padding != (960-(end-n))/2 || !bytes.Equal(f.payload[end-n:], make([]byte, 960-(end-n))) {
			mismatch = true
		}
		n = end
	}
	if err != nil {
		t.Fatalf("decoder stopped at sample %d: %v", start+int64(n/2), err)
	}
	if mismatch || n != len(want) {
		t.Fatal("PCM blocks differ from regular source")
	}
	n = len(want) / 960 * 960
	last := rawPartial{start + int64(n/2), (len(want) - n) / 2, digest(want[n:])}
	if last.count == 0 || tail == nil || *tail != last {
		t.Fatalf("final short block %v, want %v", tail, last)
	}
	t.Logf("%d full blocks, %d final samples, reference PCM SHA-256 %s", n/960, last.count, digest(want))
}

func TestAudioContinuityOpeningReader(t *testing.T) {
	base := filepath.Join(t.TempDir(), "opening.mp4")
	ffmpegFixture(t, "-f", "lavfi", "-i", "color=blue:s=852x480:r=30:d=1", "-f", "lavfi", "-i", "sine=r=48000:d=1",
		"-c:v", "libx264", "-bf", "0", "-threads:v", "1", "-c:a", "aac", base)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var reference []byte
	for _, step := range []int{0, 48, -48, 120, -120, 121, -121, 480, -480} {
		path := filepath.Join(t.TempDir(), "remux.mp4")
		ffmpegFixture(t, "-i", base, "-c", "copy", "-bsf:a", fmt.Sprintf("setts=ts=PTS+%d*gte(N\\,2)", step), path)
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(filepath.Join(filepath.Dir(exe), "reader"))
		cmd.ExtraFiles = []*os.File{f}
		cmd.Stdin = bytes.NewBufferString("NNNNNN")
		out, err := cmd.Output()
		f.Close()
		if step > 120 || step < -120 {
			if err == nil {
				t.Errorf("opening reader admitted %+d samples", step)
			}
			continue
		}
		if err != nil || len(out) == 0 {
			t.Fatalf("opening step %+d: %v, %d bytes", step, err, len(out))
		}
		if step == 0 {
			reference = out
		} else if !bytes.Equal(out, reference) {
			t.Errorf("step %+d changed opening records", step)
		}
	}
}

func TestAudioContinuityPacketStep(t *testing.T) {
	base := filepath.Join(t.TempDir(), "regular.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=440:r=48000:d=4.002", "-c:a", "aac", base)
	want := ffmpegFixture(t, "-i", base, "-af", "aresample=48000:osf=s16:ochl=mono", "-f", "s16le", "-")
	for _, step := range []int{0, 1, 2, 3, 4, 48, 120, -1, -2, -3, -4, -48, -120} {
		t.Run(fmt.Sprint(step), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "stepped.m4a")
			ffmpegFixture(t, "-i", base, "-c", "copy", "-bsf:a",
				fmt.Sprintf("setts=ts=PTS+%d*gte(N\\,100)", step), path)
			checkDecodedPCM(t, path, 0, want)
		})
	}
}

func TestAudioContinuityPacketStepSeek(t *testing.T) {
	// Disable AAC perceptual noise substitution so a decoder started on an
	// indexed packet has the same waveform as the sequential reference.
	base := filepath.Join(t.TempDir(), "regular.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=440:r=48000:d=6.002", "-c:a", "aac", "-aac_pns", "0", base)
	want := ffmpegFixture(t, "-i", base, "-af", "aresample=48000:osf=s16:ochl=mono", "-f", "s16le", "-")
	const boundary = 99 * 1024 // Packet zero holds AAC priming.
	for _, step := range []int{-48, 48} {
		path := filepath.Join(t.TempDir(), "stepped.m4a")
		ffmpegFixture(t, "-i", base, "-c", "copy", "-bsf:a",
			fmt.Sprintf("setts=ts=PTS+%d*gte(N\\,100)", step), path)
		for _, start := range []int64{boundary - 1, boundary, boundary + 1, boundary + 1000, 5 * 48000} {
			t.Run(fmt.Sprintf("step_%d/start_%d", step, start), func(t *testing.T) {
				checkDecodedPCM(t, path, start, want[start*2:])
			})
		}
	}
}

func TestAudioContinuitySeekWithPerceptualNoise(t *testing.T) {
	base := filepath.Join(t.TempDir(), "regular.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=440:r=48000:d=7.002", "-c:a", "aac", base)
	for _, step := range []int{-48, 48} {
		path := filepath.Join(t.TempDir(), "stepped.m4a")
		ffmpegFixture(t, "-i", base, "-c", "copy", "-bsf:a", fmt.Sprintf("setts=ts=PTS+%d*gte(N\\,100)", step), path)
		for _, start := range []int64{72000, 101376, 240000} {
			t.Run(fmt.Sprintf("step_%d/start_%d", step, start), func(t *testing.T) {
				checkDecodedPCM(t, path, start, indexedReference(t, base, start))
			})
		}
	}
}

func TestAudioContinuitySeekPastLargeOpeningPicture(t *testing.T) {
	// The first video packet alone exhausts the normal stream probe before
	// the AAC decoder can establish the number of samples per packet.
	path := filepath.Join(t.TempDir(), "large-opening.mp4")
	ffmpegFixture(t, "-f", "lavfi", "-i",
		"color=s=1280x720:r=10:d=0.1,noise=alls=100:allf=u:all_seed=42,tpad=stop_mode=clone:stop_duration=5",
		"-f", "lavfi", "-i", "sine=r=44100:d=5.003", "-c:v", "libx264", "-threads:v", "1",
		"-qp", "1", "-g", "10", "-c:a", "aac", "-movflags", "+faststart", path)
	first := ffmpegFixture(t, "-i", path, "-map", "0:v:0", "-frames:v", "1", "-c", "copy", "-f", "data", "-")
	if len(first) <= 262144 {
		t.Fatalf("opening packet of %d bytes must exceed the stream probe budget", len(first))
	}
	const start = 4 * 48000
	checkDecodedPCM(t, path, start, indexedReference(t, path, start))
}

func TestAudioContinuityRefusals(t *testing.T) {
	for _, start := range []int64{0, 29568000} {
		for _, tc := range []struct {
			name      string
			offsets   []int
			omitBytes int
		}{
			{"missing block", []int{0, 480}, 0},
			{"repeated block", []int{0, -480}, 0},
			{"truncated PCM", []int{0, 0}, 1},
		} {
			t.Run(fmt.Sprintf("start_%d/%s", start, tc.name), func(t *testing.T) {
				var log bytes.Buffer
				for i, offset := range tc.offsets {
					fmt.Fprintf(&log, "[ashowinfo@recoveryPCM] n:%d pts:%d fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:480\n", i, start+int64(i*480+offset))
				}
				data := bytes.NewReader(make([]byte, len(tc.offsets)*960-tc.omitBytes))
				blocks := 0
				_, err := reblockRecoveryPCM(data, &log, start, func(int64, string) (int64, error) { return start, nil }, func(frame) bool { blocks++; return true })
				want := invalidRaw
				if tc.omitBytes != 0 {
					want = io.ErrUnexpectedEOF
				}
				if err != want || blocks != 1 {
					t.Fatalf("emitted %d blocks, error %v, want one block then %v", blocks, err, want)
				}
			})
		}
	}
}

func checkDamagedAudio(t *testing.T, path string) {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	for _, start := range []int64{0, 48000, 5 * 48000} {
		frames := make(chan frame, 610)
		_, err := readRecoveryAudio(context.Background(), f, frames, start)
		if err != invalidRaw {
			t.Fatalf("start %d: emitted %d blocks, error %v", start, len(frames), err)
		}
		if start == 0 && len(frames) == 0 {
			t.Fatal("expected playback through the intact prefix")
		}
		t.Logf("start %d: refused after %d blocks", start, len(frames))
	}
}

func TestAudioContinuityDamagedAAC(t *testing.T) {
	base := filepath.Join(t.TempDir(), "regular.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=440:r=48000:d=6", "-c:a", "aac", base)
	for _, change := range []string{"setts=ts=PTS+max(0\\,N-99)", "setts=ts=PTS-max(0\\,N-99)", "noise=drop=eq(n\\,100)"} {
		t.Run(change, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "damaged.m4a")
			ffmpegFixture(t, "-i", base, "-c", "copy", "-bsf:a", change, path)
			checkDamagedAudio(t, path)
		})
	}
	t.Run("repeated packet", func(t *testing.T) {
		// Packet 100 occurs in both halves. Keep its second copy one tick
		// after the first and preserve every following packet's time.
		copyPackets := func(drop string) []byte {
			return ffmpegFixture(t, "-i", base, "-c:a", "copy", "-bsf:a", "noise=drop="+drop, "-f", "adts", "-")
		}
		adts := filepath.Join(t.TempDir(), "repeated.aac")
		if err := os.WriteFile(adts, append(copyPackets("gt(n\\,100)"), copyPackets("lt(n\\,100)")...), 0600); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(t.TempDir(), "repeated.m4a")
		ffmpegFixture(t, "-i", adts, "-c", "copy", "-bsf:a", "setts=ts=(N-gte(N\\,101))*1024+eq(N\\,101):time_base=1/48000", path)
		checkDamagedAudio(t, path)
	})
}

func TestAudioContinuitySeekIntoGap(t *testing.T) {
	const start = 278623
	log := bytes.NewBufferString(
		"[ashowinfo@recoveryPCM] n:0 pts:278621 fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:2\n" +
			"[ashowinfo@recoveryPCM] n:1 pts:279103 fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:480\n")
	data := bytes.NewReader(make([]byte, 964))
	_, err := reblockRecoveryPCM(data, log, start, func(int64, string) (int64, error) { return start - 2, nil }, func(frame) bool { t.Fatal("emitted PCM across a gap"); return false })
	if err != invalidRaw {
		t.Fatalf("error %v, want %v", err, invalidRaw)
	}
}

// Read the test process's byte count, including the decoder pipe. This
// measures preroll traffic without timing the runner or instrumenting playback.
func readBytes(t *testing.T) int64 {
	t.Helper()
	stats, err := os.ReadFile("/proc/self/io")
	if err != nil {
		t.Fatal(err)
	}
	var n int64
	if _, err := fmt.Sscanf(string(stats), "rchar: %d", &n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestAudioContinuitySeekVideoPreroll(t *testing.T) {
	path := filepath.Join(t.TempDir(), "preroll.mp4")
	ffmpegFixture(t, "-f", "lavfi", "-i", "testsrc2=s=640x480:r=25:d=2.08",
		"-c:v", "libx264", "-threads:v", "1", "-preset", "veryfast", "-g", "100", "-bf", "3", path)
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	plan := rawVideoPlan{aspect: "1:1", endPTS: 2080000, rawSize: rawSize{640, 480}}
	want := ffmpegFixture(t, "-threads", "1", "-i", path, "-vf", "trim=start_frame=49",
		"-threads:v", "1", "-f", "rawvideo", "-")
	video := make(chan frame, 52)
	before := readBytes(t)
	if err := readRawVideo(context.Background(), file, video, plan, 1970000, 970000); err != nil {
		t.Fatal(err)
	}
	traffic := readBytes(t) - before
	if len(video) != 3 || len(want) != 3*plan.bytes() {
		t.Fatal("expected covering picture and two successors")
	}
	for i := 0; i < 3; i++ {
		f := <-video
		if f.pts != int64(1960000+i*40000) || !bytes.Equal(f.payload, want[i*plan.bytes():(i+1)*plan.bytes()]) {
			t.Fatalf("picture %d differs from sequential decode at %d", i, f.pts)
		}
	}
	t.Logf("read %d bytes for three pictures after seek", traffic)
	if traffic > int64(10*plan.bytes()) {
		t.Fatal("seek transferred the distant keyframe and intervening raw pictures")
	}
}

func TestAudioContinuitySeekHeldPicture(t *testing.T) {
	path := filepath.Join(t.TempDir(), "held.mp4")
	ffmpegFixture(t, "-f", "lavfi", "-i", "testsrc2=s=320x240:r=2:d=2.5",
		"-c:v", "libx264", "-threads:v", "1", "-g", "20", path)
	plan := rawVideoPlan{aspect: "1:1", endPTS: 2500000, displayEndPTS: 3000000, rawSize: rawSize{320, 240}}
	want := ffmpegFixture(t, "-threads", "1", "-i", path, "-threads:v", "1", "-f", "rawvideo", "-")
	for _, target := range []int64{1800000, 2300000, 2700000} {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		video := make(chan frame, 6)
		err = readRawVideo(context.Background(), file, video, plan, target, min(target, plan.endPTS)-1000000)
		file.Close()
		index := min(int(target/500000), 4)
		if err != nil || len(video) != 5-index {
			t.Fatalf("held picture at %d: %d frames, %v", target, len(video), err)
		}
		for ; index < 5; index++ {
			f := <-video
			if f.pts != int64(index*500000) || !bytes.Equal(f.payload, want[index*plan.bytes():(index+1)*plan.bytes()]) {
				t.Fatalf("seek to %d lost held picture %d", target, index)
			}
		}
	}
}

// Exercise the paused control loop with a virtual clock and a delayed decoder.
// A refused replacement must leave the old cursor and its decoder usable.
func TestAudioContinuitySeekBudget(t *testing.T) {
	for _, tc := range []struct {
		name               string
		delay, wantElapsed time.Duration
		returnAtCutoff     bool
		wantEvent          string
		wantPTS            int64
	}{
		{"slow", 5600 * time.Millisecond, 5600 * time.Millisecond, false, "controlled", 12_000_000},
		{"ready at cutoff", 6 * time.Second, 6 * time.Second, true, "control-refused", 500_000},
		{"timeout", 7 * time.Second, 6 * time.Second, false, "control-refused", 500_000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				media := func(pts int64) *rawMedia {
					ctx, cancel := context.WithCancel(context.Background())
					m := &rawMedia{ctx: ctx, cancel: cancel, done: make(chan struct{})}
					m.staged[0] = frame{kind: 'V', pts: pts}
					close(m.done)
					return m
				}
				original := media(500_000)
				r := newRawRoomPlayback(context.Background(), original, rawVideoPlan{})
				defer r.cancel()
				r.prepare = func(_ context.Context, ctx context.Context, _ *os.File, _ rawVideoPlan, target *rawRecovery) (*rawMedia, error) {
					if tc.returnAtCutoff {
						time.Sleep(tc.delay)
						return media(target.PTS), nil
					}
					select {
					case <-ctx.Done():
						return nil, invalidRaw
					case <-time.After(tc.delay):
						return media(target.PTS), nil
					}
				}
				reader, writer := io.Pipe()
				defer reader.Close()
				defer writer.Close()
				p := &peer{roomPlayback: r, control: writer, native: &nativePublisher{owner: &preparedNativeConnection{}},
					clock: func() (clockSample, error) { return clockSample{ns: uint64(time.Since(start))}, nil }}
				replies := json.NewDecoder(reader)
				send := func(c command) {
					c.ExpiryNS = fmt.Sprint(time.Since(start).Nanoseconds() + 8_000_000_000)
					r.commands <- c
				}
				receive := func(want string, pts int64) {
					t.Helper()
					var reply struct {
						Event string
						PTS   int64
					}
					if err := replies.Decode(&reply); err != nil || reply.Event != want || reply.PTS != pts {
						t.Fatalf("want %s at %d, got %+v, error %v", want, pts, reply, err)
					}
				}
				send(command{Op: "pause"})
				go p.playRawRoom(0, 0)
				receive("controlled", 500_000)
				pts, sample := int64(12_000_000), int64(576_000)
				send(command{Op: "seek", PTS: &pts, Sample: &sample})
				if tc.wantEvent == "controlled" {
					receive("controlled", pts)
				} else {
					receive("control-refused", 500_000)
				}
				if elapsed := time.Since(start); elapsed != tc.wantElapsed {
					t.Fatalf("seek settled after %s, want %s", elapsed, tc.wantElapsed)
				}
				if (original.ctx.Err() == nil) != (tc.wantEvent == "control-refused") {
					t.Fatal("wrong predecessor lifetime")
				}
				send(command{Op: "pause"})
				receive("controlled", tc.wantPTS)
			})
		})
	}
}

// Each child inherits the production read-only FD 9 and delays only FFmpeg
// startup. Picture PTS bracket the requested cursor and PCM begins there.
func TestAudioContinuityOpeningDeadline(t *testing.T) {
	if mode := os.Getenv("BWP_TEST_OPENING"); mode != "" {
		rawDecoderPath = os.Getenv("BWP_TEST_DECODER")
		var position *rawRecovery
		var pts, sample int64
		if mode == "resume" {
			pts, sample = 3025000, 145200
			position = &rawRecovery{pts, sample}
		}
		startup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		plan := rawVideoPlan{aspect: "1:1", endPTS: 6000000, rawSize: rawSize{640, 480}}
		m, err := openRawMedia(context.Background(), startup, plan, position)
		if err != nil {
			t.Fatal(err)
		}
		defer m.source.Close()
		if m.staged[0].pts > pts || m.staged[3].pts <= pts ||
			m.staged[1].aux != sample || m.staged[2].aux != sample+480 {
			t.Errorf("unexpected picture interval or PCM at %d us", pts)
		}
		closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if !m.close(closeCtx) {
			t.Fatal("decoder closure unconfirmed")
		}
		return
	}
	dir := t.TempDir()
	source := filepath.Join(dir, "opening.mp4")
	ffmpegFixture(t, "-f", "lavfi", "-i", "testsrc2=s=640x480:r=25:d=6", "-f", "lavfi", "-i", "sine=r=48000:d=6",
		"-c:v", "libx264", "-threads:v", "1", "-preset", "ultrafast", "-g", "25", "-bf", "2",
		"-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "aac", source)
	decoder := filepath.Join(dir, "ffmpeg")
	if err := os.WriteFile(decoder, []byte("#!/bin/sh\nsleep 2.25\nexec /usr/bin/ffmpeg \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"first", "resume"} {
		t.Run(mode, func(t *testing.T) {
			f, err := os.Open(source)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			cmd := exec.Command(exe, "-test.run", "^TestAudioContinuityOpeningDeadline$")
			cmd.ExtraFiles = make([]*os.File, rawSourceFD-2)
			cmd.ExtraFiles[rawSourceFD-3] = f
			cmd.Env = append(os.Environ(), "BWP_TEST_OPENING="+mode, "BWP_TEST_DECODER="+decoder)
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, output)
			}
		})
	}
}

func TestAudioContinuityShortGaps(t *testing.T) {
	// Real samples are nonzero and distinct on either side of each gap.
	spans := []struct{ at, count int64 }{{0, 1098}, {4840, 2230}, {10000, 1999}}
	for _, start := range []int64{0, 1000, 1098, 2100, 4840, 5000, 8000, 11000} {
		var data, log bytes.Buffer
		var want []frame
		for i, span := range spans {
			kind := "PCM"
			if i > 0 {
				kind = "SPAN"
			}
			fmt.Fprintf(&log, "%s %d %d %d\n", kind, i, span.at, span.count)
			source := bytes.Repeat([]byte{byte(i + 1), byte(i + 7)}, int(span.count))
			data.Write(source)
			for at := max(start, span.at); at < span.at+span.count; at += 480 {
				buf := make([]byte, 960)
				copy(buf, source[(at-span.at)*2:])
				want = append(want, frame{aux: at, payload: buf})
			}
		}
		var got []frame
		tail, err := reblockRecoveryPCM(&data, &log, start, func(int64, string) (int64, error) { return 0, nil }, func(f frame) bool { got = append(got, f); return true })
		if err != nil || data.Len() != 0 || len(got) != len(want) || tail == nil {
			t.Fatalf("start %d, got %d blocks want %d, tail %v, error %v", start, len(got), len(want), tail, err)
		}
		for i, f := range got {
			pts, _ := pcmPTS(want[i].aux)
			if f.kind != 'A' || f.aux != want[i].aux || f.pts != pts || !bytes.Equal(f.payload, want[i].payload) {
				t.Fatalf("start %d, block %d, got sample %d want %d or invalid padding", start, i, f.aux, want[i].aux)
			}
		}
	}
}

func TestAudioContinuityPauseInGap(t *testing.T) {
	cursor := rawRoomCursor{pts: 3_274_000}
	pause := cursor.controlPosition(3_320_000, 3_000_000, 1_000_000_000, 1_300_000_000, true)
	resume := cursor.controlPosition(3_320_000, pause, 1_320_000_000, 9_000_000_000, false)
	epoch := sourceEpoch{resume, 9_000_000_000}
	due, ok := epoch.deadlineAt(3_352_000)
	if !ok || pause != 3_300_000 || resume != pause || due != 9_052_000_000 {
		t.Fatalf("gap shifted: pause=%d resume=%d due=%d", pause, resume, due)
	}
}

// Cut before conversion. A continuous resampler retains ~17 samples which
// otherwise cross the gap and advance the next onset by its filter delay.
func TestAudioContinuityResamplerBoundary(t *testing.T) {
	base := filepath.Join(t.TempDir(), "regular.m4a")
	path := filepath.Join(t.TempDir(), "gaps.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=997:r=44100:d=13.82", "-c:a", "aac", "-aac_pns", "0", base)
	ffmpegFixture(t, "-i", base, "-c", "copy", "-bsf:a", "setts=ts=PTS+3438*gte(N\\,2)+2700*gte(N\\,142)+3100*gte(N\\,235)+82*gte(N\\,270)", path)
	type span struct {
		at  int64
		pcm []byte
	}
	var spans []span
	for _, s := range []struct{ from, to, delta int64 }{{0, 1, 0}, {1, 141, 3438}, {141, 234, 6138}, {234, 1000, 9238}} {
		filter := fmt.Sprintf("atrim=start_sample=%d:end_sample=%d,aresample=48000:osf=s16:ochl=mono", s.from*1024, s.to*1024)
		pcm := ffmpegFixture(t, "-i", base, "-af", filter, "-f", "s16le", "-")
		spans = append(spans, span{((s.from*1024+s.delta)*48000 + 22050) / 44100, pcm})
	}
	for _, start := range []int64{0, 1080, 2400, 4857, 3 * 48000, 161760, 6 * 48000, 12 * 48000} {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		ch := make(chan frame, 1500)
		_, err = readRecoveryAudio(context.Background(), file, ch, start)
		file.Close()
		close(ch)
		if err != nil {
			t.Fatalf("at %d: %v", start, err)
		}
		for _, s := range spans {
			for at := max(start, s.at); at < s.at+int64(len(s.pcm)/2); at += 480 {
				want := make([]byte, 960)
				copy(want, s.pcm[(at-s.at)*2:])
				f := <-ch
				if f.aux != at || !bytes.Equal(want, f.payload) {
					t.Fatalf("start %d: expected PCM at %d, got sample %d padding %d", start, at, f.aux, f.padding)
				}
			}
		}
		if len(ch) != 0 {
			t.Fatal("unexpected audio after end")
		}
	}
}

func TestAudioContinuityJitterBeforeGap(t *testing.T) {
	for _, tc := range []struct{ jitter, gap int64 }{{2, 4800}, {-10, 1440}} {
		path := filepath.Join(t.TempDir(), "jitter.m4a")
		steps := fmt.Sprintf("setts=ts=PTS+(%d)*gte(N\\,2)+%d*gte(N\\,3)", tc.jitter, tc.gap)
		ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=997:r=48000:d=1", "-c:a", "aac", "-bsf:a", steps, path)
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		blocks := make(chan frame, 120)
		_, err = readRecoveryAudio(context.Background(), file, blocks, 0)
		file.Close()
		close(blocks)
		if err != nil {
			t.Fatalf("%+v: %v", tc, err)
		}
		for i, want := range []int64{0, 480, 960, 1440, 1920, 2048 + tc.jitter + tc.gap} {
			if f := <-blocks; f.aux != want || i == 4 && f.padding != 352 {
				t.Fatalf("%+v: expected %d, got %d padding %d", tc, want, f.aux, f.padding)
			}
		}
	}
}

func TestAudioContinuityRoomDelay(t *testing.T) {
	const start = uint64(10_000_000_000)
	now := start
	p := peer{clock: func() (clockSample, error) { return clockSample{ns: now}, nil },
		paceTimer: func(d uint64, _ func()) error { now = d; return nil }}
	raw := &rawMedia{authoredPacing: true, nextVideo: frame{kind: 'V', pts: 40_000, payload: []byte{1}}}
	records := []frame{{kind: 'V'}, {kind: 'A', payload: make([]byte, 960)}, {kind: 'A', pts: 10_000, aux: 480, payload: make([]byte, 960)}, {kind: 'E'}}
	next := func(i int) (frame, bool) {
		if i == 1 {
			now += 200_000_000
		}
		return records[i-1], true
	}
	var sent []string
	if !p.paceMedia(next, nil, raw, start, 0, &counts{}, func(f frame, due uint64) {
		sent = append(sent, fmt.Sprintf("%c:%d@%d", f.kind, f.pts, (due-start)/1e6))
	}, nil) || fmt.Sprint(sent) != "[V:0@200 A:0@200 A:10000@210]" {
		t.Fatalf("expected all source records on a single shifted clock, got %v", sent)
	}
}

// The synchronous sender is deliberately stuck past the cutoff. The
// interruption must be observable before it returns, without a second send.
func TestAudioContinuityRoomSender(t *testing.T) {
	for _, delay := range []time.Duration{7999 * time.Millisecond, 8 * time.Second, 9 * time.Second} {
		t.Run(delay.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				const base = uint64(1_000_000_000)
				now := func() uint64 { return base + uint64(time.Since(start)) }
				raw := &rawMedia{authoredPacing: true}
				r := newRawRoomPlayback(context.Background(), raw, rawVideoPlan{})
				defer r.cancel()
				var out bytes.Buffer
				calls := 0
				n := &nativePublisher{opening: command{ID: 12}, settled: true, videoAccepted: true, audioAccepted: true,
					calls: sdkCalls{disconnect: func() int { return 0 }, audio: func(f frame) int {
						calls++
						time.Sleep(delay)
						return 0
					}}}
				p := peer{roomPlayback: r, control: &out, native: n, outcome: "sent",
					clock:     func() (clockSample, error) { return clockSample{ns: now()}, nil },
					paceTimer: func(d uint64, _ func()) error { time.Sleep(time.Duration(d - now())); return nil }}
				finished := make(chan bool, 1)
				go func() {
					finished <- p.paceMedia(func(i int) (frame, bool) {
						if i > 2 {
							return frame{kind: 'E'}, true
						}
						return frame{kind: 'A', pts: int64(i-1) * 10_000, aux: int64(i-1) * 480, payload: make([]byte, 960)}, true
					}, nil, raw, base, 0, &counts{}, func(frame, uint64) {}, nil)
				}()
				time.Sleep(8 * time.Second)
				synctest.Wait()
				term := []byte(`"event":"playback-terminal"`)
				if delay < 8*time.Second {
					if !<-finished || bytes.Contains(out.Bytes(), term) || calls != 2 {
						t.Fatalf("separate stalls: calls=%d %s", calls, &out)
					}
				} else {
					if bytes.Count(out.Bytes(), term) != 1 {
						t.Fatalf("missing interruption at 8s: %s", &out)
					}
					if <-finished || calls != 1 || bytes.Count(out.Bytes(), term) != 1 {
						t.Fatalf("late SDK success advanced playback: %s", &out)
					}
				}
			})
		})
	}
}

func TestAudioContinuityRoomReadAhead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		for _, tc := range []struct {
			limit readAhead
			step  int64
			want  int
		}{
			{readAhead{8, 250000}, 10000, 8},
			{readAhead{12, 400000}, 33333, 12},
			{readAhead{18, 600000}, 33333, 18},
			{readAhead{30, 1000000}, 33333, 30},
			{readAhead{30, 1000000}, 41667, 25},
			{readAhead{30, 1000000}, 40000, 26},
			{readAhead{30, 1000000}, 1100000, 2},
			{readAhead{100, 1000000}, 10000, 100},
		} {
			step := tc.step
			input, output := make(chan frame), make(chan frame)
			read := 0
			go func() {
				defer close(input)
				for i := range 110 {
					input <- frame{pts: int64(i) * step}
					read++
				}
			}()
			go bufferRaw(ctx, input, output, tc.limit)
			synctest.Wait()
			if read != tc.want {
				t.Fatalf("read %d at step %d", read, step)
			}
			n := 0
			for f := range output {
				if f.pts != int64(n)*step {
					t.Fatalf("reordered at %d", n)
				}
				n++
			}
			if n != 110 {
				t.Fatalf("lost records: %d", n)
			}
		}
	})
}

func TestAudioContinuityRoomBlockedPicture(t *testing.T) {
	for _, op := range []string{"", "pause", "seek"} {
		synctest.Test(t, func(t *testing.T) {
			start := time.Now()
			const base = uint64(1_000_000_000)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			m := &rawMedia{authoredPacing: true, ctx: ctx, cancel: cancel, done: make(chan struct{}), video: rawLane{frames: make(chan frame)}}
			close(m.done)
			m.staged[0] = frame{kind: 'V', pts: 500_000, aux: 500_000}
			r := newRawRoomPlayback(ctx, m, rawVideoPlan{})
			var out bytes.Buffer
			p := peer{released: true, outcome: "sent", control: &out, raw: m, roomPlayback: r,
				native: &nativePublisher{opening: command{ID: 12}, settled: true, videoAccepted: true, audioAccepted: true,
					calls: sdkCalls{disconnect: func() int { return 0 }}, owner: &preparedNativeConnection{prepared: true, stopping: make(chan struct{})}},
				clock: func() (clockSample, error) { return clockSample{ns: base + uint64(time.Since(start))}, nil }}
			go p.playRawRoom(base, 500_000)
			time.Sleep(2 * time.Second)
			synctest.Wait()
			p.mu.Lock()
			if !bytes.Contains(out.Bytes(), []byte(`"holding":true`)) {
				t.Errorf("display ran ahead: %s", &out)
			}
			p.mu.Unlock()
			if op != "" {
				p.mu.Lock()
				p.queueRoomControl(command{ID: 13, Op: op, ExpiryNS: "5000000000"})
				p.mu.Unlock()
				synctest.Wait()
				if op == "pause" && !bytes.Contains(out.Bytes(), []byte(`"event":"controlled"`)) {
					t.Errorf("pause blocked: %s", &out)
				}
			}
			time.Sleep(7 * time.Second)
			synctest.Wait()
			if bytes.Contains(out.Bytes(), []byte(`"event":"playback-terminal"`)) == (op == "pause") {
				t.Errorf("wrong terminal: %s", &out)
			}
			p.mu.Lock()
			p.retired = true
			p.cancelRawPlayback()
			p.mu.Unlock()
			<-r.done
		})
	}
}

// A slow accepted picture may still be inside its own long display slot.
// The display resume must use the later receipt, even when no PCM is due.
func TestAudioContinuityRoomHeldPicture(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		const base = uint64(1_000_000_000)
		raw := &rawMedia{authoredPacing: true, nextVideo: frame{kind: 'V', pts: 12_000_000, payload: []byte{1}}, audio: rawLane{eof: true}}
		r := newRawRoomPlayback(context.Background(), raw, rawVideoPlan{})
		defer r.cancel()
		var out bytes.Buffer
		n := &nativePublisher{opening: command{ID: 12}, settled: true, videoAccepted: true, audioAccepted: true,
			calls: sdkCalls{video: func(f frame) int {
				if f.pts == 0 {
					time.Sleep(60 * time.Millisecond)
				}
				return 1
			}}}
		p := peer{roomPlayback: r, control: &out, native: n, outcome: "sent", lastNS: base,
			clock:     func() (clockSample, error) { return clockSample{ns: base + uint64(time.Since(start))}, nil },
			paceTimer: func(d uint64, _ func()) error { t.Fatal("unexpected short wait"); return nil }}
		if !p.paceMedia(func(i int) (frame, bool) {
			if i == 3 {
				return frame{kind: 'E'}, true
			}
			pts := int64(i-1) * 12_000_000
			raw.nextVideo.pts = pts + 12_000_000
			return frame{kind: 'V', pts: pts, aux: pts, payload: make([]byte, 4)}, true
		}, nil, raw, base, 0, &counts{}, func(frame, uint64) {}, nil) {
			t.Fatal("held picture interrupted")
		}
		p.endRoomWait()
		if time.Since(start) != 12*time.Second+60*time.Millisecond {
			t.Fatalf("wrong elapsed %v", time.Since(start))
		}
		dec := json.NewDecoder(&out)
		for _, expected := range []struct {
			Holding bool
			AtNS    string
		}{{true, "1040000000"}, {false, "1060000000"}} {
			var row struct {
				Holding bool
				AtNS    string
			}
			if dec.Decode(&row) != nil || row != expected {
				t.Fatalf("clock %+v, want %+v", row, expected)
			}
		}
		if dec.More() {
			t.Error("unexpected stall during authored hold")
		}
	})
}

// An SDK accepting every block can still run out of audio. Consume the
// submitted PCM in real time, independently of the publisher's timestamps.
type playbackSink struct {
	start                    time.Time
	covered, longest, silent time.Duration
	gaps, blocks             int
	peak, spacing, last      time.Duration
	t                        *testing.T
}

func (s *playbackSink) audio(f frame) int {
	if f.aux != int64(s.blocks)*480 {
		s.t.Fatalf("block %d received sample %d", s.blocks, f.aux)
	}
	now := time.Since(s.start)
	if now > s.covered {
		gap := now - s.covered
		s.longest = max(s.longest, gap)
		s.silent += gap
		s.gaps++
		s.covered = now
	}
	s.covered += 10 * time.Millisecond
	s.peak = max(s.peak, s.covered-now)
	if s.blocks == 1 || s.blocks > 1 && now-s.last < s.spacing {
		s.spacing = now - s.last
	}
	s.last = now
	s.blocks++
	return 0
}
func (s *playbackSink) publisher(m *rawMedia, video func(frame) int) *peer {
	const base = 1_000_000_000
	r := newRawRoomPlayback(m.ctx, m, rawVideoPlan{})
	n := &nativePublisher{opening: command{ID: 12}, settled: true, videoAccepted: true, audioAccepted: true,
		calls: sdkCalls{video: video, audio: s.audio}}
	return &peer{roomPlayback: r, outcome: "sent", control: io.Discard, native: n, raw: m,
		clock:     func() (clockSample, error) { return clockSample{ns: base + uint64(time.Since(s.start))}, nil },
		paceTimer: func(d uint64, _ func()) error { time.Sleep(time.Duration(d-base) - time.Since(s.start)); return nil }}
}

func TestAudioContinuityRoomPendingPixels(t *testing.T) {
	for _, delay := range []time.Duration{90 * time.Millisecond, 140 * time.Millisecond} {
		t.Run(delay.String(), func(t *testing.T) { checkPendingPixels(t, delay) })
	}
}

func checkPendingPixels(t *testing.T, delay time.Duration) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		video, audio := make(chan frame, 3), make(chan frame, 16)
		m := &rawMedia{ctx: ctx, authoredPacing: true, video: rawLane{frames: video}, audio: rawLane{frames: audio}, videoEndPTS: 160000}
		var log bytes.Buffer
		for i, pts := range []int{0, 40000, 120000} {
			fmt.Fprintf(&log, "showinfo@raw n: %d pts: %d fmt:yuv420p sar:1/1 s:2x2\nshowinfo@raw color_range:tv color_space:bt709 color_primaries:bt709 color_trc:bt709\n", i, pts)
		}
		rd, wr := io.Pipe()
		go func() {
			defer close(video)
			m.video.err = decodeRawVideo(ctx, rd, &log, video, rawVideoPlan{aspect: "1:1", rawSize: rawSize{2, 2}}, 0, 0, 0)
		}()
		go func() {
			defer wr.Close()
			wr.Write(make([]byte, 12))
			// The second picture is valid through 120 ms. Its successor's
			// timestamp precedes the actual pixels.
			time.Sleep(delay)
			wr.Write(make([]byte, 6))
		}()
		for i := range 16 {
			audio <- frame{kind: 'A', pts: int64(i) * 10000, aux: int64(i) * 480, payload: make([]byte, 960)}
		}
		close(audio)
		m.staged[0], m.nextVideo = <-video, <-video
		m.color = *m.staged[0].color
		m.staged[1], m.nextAudio = <-audio, <-audio
		sink := playbackSink{start: time.Now(), t: t}
		var pictures []int64
		p := sink.publisher(m, func(f frame) int { pictures = append(pictures, f.pts); return 1 })
		defer p.endRoomWait()
		// Both SDK calls are instantaneous. Time outside the timer
		// covers waiting for headers and payloads, including paceEndPTS.
		var timerTime time.Duration
		wait := p.paceTimer
		p.paceTimer = func(d uint64, armed func()) error {
			start := time.Now()
			err := wait(d, armed)
			timerTime += time.Since(start)
			return err
		}
		if !p.paceMedia(m.next, nil, m, 1_000_000_000, 0, &counts{}, func(frame, uint64) {}, nil) || sink.blocks != 16 || fmt.Sprint(pictures) != "[0 40000 120000]" {
			t.Fatalf("lost media: %d blocks, pictures %v", sink.blocks, pictures)
		}
		want := max(0, delay-120*time.Millisecond)
		t.Logf("source=160ms total=%v longest=%v duration=%v dataWait=%v minSpacing=%v peakPCM=%v", sink.silent, sink.longest, sink.covered, time.Since(sink.start)-timerTime, sink.spacing, sink.peak)
		if sink.silent != want || sink.longest != want || sink.spacing < 10*time.Millisecond {
			t.Errorf("all %d blocks arrived but audio starved for %v, want %v", sink.blocks, sink.silent, want)
		}
	})
}

// Stage the same two records per track as the production opening.
func roomFixture(t *testing.T, pictures, blocks int, interval int64, delayLast bool) *rawMedia {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	v, a := make(chan frame, pictures), make(chan frame, blocks)
	color := rawColor{rawSize: rawSize{2, 2}}
	for i := range pictures {
		pts := int64(i) * interval
		v <- frame{kind: 'V', pts: pts, aux: pts, color: &color, payload: make([]byte, 6)}
	}
	close(v)
	go func() {
		defer close(a)
		for i := range blocks {
			if delayLast && i == blocks-1 {
				time.Sleep(90 * time.Millisecond)
			}
			a <- frame{kind: 'A', pts: int64(i) * 10000, aux: int64(i) * 480, payload: make([]byte, 960)}
		}
	}()
	m := &rawMedia{ctx: ctx, cancel: cancel, done: make(chan struct{}), authoredPacing: true, color: color, video: rawLane{frames: v}, audio: rawLane{frames: a}, videoEndPTS: int64(blocks) * 10000}
	close(m.done)
	m.staged[0], m.nextVideo = <-v, <-v
	m.staged[1], m.nextAudio = <-a, <-a
	return m
}

// The first picture still opens the publication. Once playing, a coincident
// picture must not consume the entire time budget of a ready sound block.
func TestAudioContinuityRoomJitter(t *testing.T) {
	for _, mode := range []string{"video", "audio", "wake", "near"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const base = 1_000_000_000
				const ms = time.Millisecond
				m := roomFixture(t, 6, 24, 40000, false)
				s := playbackSink{start: time.Now(), t: t}
				pictures := 0
				var sendTime, separation time.Duration
				p := s.publisher(m, func(f frame) int {
					if f.pts != int64(pictures)*40000 {
						t.Fatal("picture order")
					}
					pictures++
					start := time.Since(s.start)
					// Compare at each actual picture entry, excluding the initial opener.
					if f.pts > 0 {
						delta := time.Duration(f.pts)*time.Microsecond - time.Duration(s.blocks)*10*ms
						separation = max(separation, delta, -delta)
					}
					if mode == "near" && f.pts == 40000 {
						time.Sleep(19 * ms)
					}
					if mode == "video" && f.pts > 0 {
						time.Sleep(12 * ms)
					}
					sendTime += time.Since(s.start) - start
					return 1
				})
				defer p.endRoomWait()

				p.native.calls.audio = func(f frame) int {
					now := time.Since(s.start)
					code := s.audio(f)
					if mode == "audio" && f.pts%40000 == 10000 {
						time.Sleep(12 * ms)
					}
					sendTime += time.Since(s.start) - now
					return code
				}
				if mode == "wake" {
					delay := true
					p.paceTimer = func(d uint64, _ func()) error {
						time.Sleep(time.Duration(d-base) - time.Since(s.start))
						if delay {
							time.Sleep(35 * ms)
							delay = false
						}
						return nil
					}
				}
				if !p.paceMedia(m.next, nil, m, base, 0, &counts{}, func(frame, uint64) {}, nil) || s.blocks != 24 || pictures != 6 {
					t.Fatal("missing media")
				}
				t.Logf("gaps=%d total=%v longest=%v duration=%v minSpacing=%v peakPCM=%v maxSeparation=%v inCalls=%v", s.gaps, s.silent, s.longest, s.covered, s.spacing, s.peak, separation, sendTime)
				if s.spacing < 8*ms || s.peak > 12*ms || separation > 10*ms {
					t.Error("burst or unbounded track separation")
				}
				switch mode {
				case "video":
					if s.silent > 2*ms || s.longest > 2*ms {
						t.Error("coincident video stalled audio")
					}
				case "audio":
					if s.silent > 12*ms || s.longest > 2*ms {
						t.Error("spent the same PCM slot twice")
					}
				case "near":
					if s.gaps != 1 || s.silent != 9*ms {
						t.Error("incorrect recovery after late entry")
					}
				case "wake":
					if s.gaps != 1 || s.silent != 35*ms {
						t.Error("lost the common hold")
					}
				}
			})
		})
	}
}

// Inject Pause at the connection reservation clock sample, or from inside
// the SDK. In both cases the next unsent record must survive Continue.
func TestAudioContinuityRoomPauseAdmission(t *testing.T) {
	for _, tc := range []struct {
		name   string
		target int
		step   int64
	}{
		{"picture", 0, 30000},
		{"sound", 1, 30000},
		// A40 spans the next picture. A50 is not available at Pause.
		{"straddle", 5, 41667},
		{"tie", 5, 40000},
	} {
		for _, inside := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/entered=%t", tc.name, inside), func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					m := roomFixture(t, 2, 6, tc.step, tc.target == 5)
					sink := playbackSink{start: time.Now(), t: t}
					var replies bytes.Buffer
					p := sink.publisher(m, nil)
					p.control = &replies
					var stop [2]int
					if err := syscall.Pipe2(stop[:], syscall.O_NONBLOCK); err != nil {
						t.Fatal(err)
					}
					defer syscall.Close(stop[0])
					defer syscall.Close(stop[1])
					p.neutral = &neutralAuthority{stopFD: stop[0]}
					p.released = true
					owner := &preparedNativeConnection{prepared: true, stopping: make(chan struct{})}
					p.native.owner = owner
					commandAt := func(op string, id int) {
						p.mu.Lock()
						defer p.mu.Unlock()
						p.queueRoomControl(command{ID: id, Op: op, ExpiryNS: "9000000000"})
					}
					calls := 0
					target := tc.target
					paused := false
					pause := func() {
						if !paused && calls == target {
							paused = true
							commandAt("pause", 13)
						}
					}
					clock := p.clock
					p.clock = func() (clockSample, error) {
						if !inside && owner.sendDone != nil && !owner.sendEntered {
							pause()
						}
						return clock()
					}
					send := func(f frame) int {
						if inside {
							pause()
						}
						calls++
						if f.kind == 'A' {
							return sink.audio(f)
						}
						return 1
					}
					p.native.calls = sdkCalls{video: send, audio: send}
					go p.playRawRoom(1_000_000_000, 0)
					time.Sleep(100 * time.Millisecond)
					synctest.Wait()
					want := target
					if inside {
						want++
					}
					if calls != want || !bytes.Contains(replies.Bytes(), []byte(`"playing":false`)) {
						t.Errorf("calls at pause %d, want %d: %s", calls, want, &replies)
					}
					stopPTS := int64(40000)
					if inside {
						stopPTS = tc.step
					}
					if target == 5 && !bytes.Contains(replies.Bytes(), []byte(fmt.Sprintf(`"pts":%d`, stopPTS))) {
						t.Errorf("pause moved past outstanding content: %s", &replies)
					}
					commandAt("resume", 14)
					time.Sleep(100 * time.Millisecond)
					synctest.Wait()
					if target == 5 {
						end := 1_100_000_000 + (60000-stopPTS)*1000
						if !bytes.Contains(replies.Bytes(), []byte(fmt.Sprintf(`"atNs":"%d"`, end))) {
							t.Errorf("wrong end: %s", &replies)
						}
					}
					if calls != 8 || sink.blocks != 6 || !bytes.Contains(replies.Bytes(), []byte(`"outcome":"finished"`)) {
						t.Errorf("after Continue %d calls, %d audio: %s", calls, sink.blocks, &replies)
					}
				})
			})
		}
	}
}

// Consume on the mixer clock independently of the two sender loops.
type mixer struct {
	mu            sync.Mutex
	last          time.Time
	queue, played []int64
	sent          uint32
	peak          int
}

func (s *mixer) tick() {
	for len(s.queue) > 0 && time.Since(s.last) >= 10*time.Millisecond {
		s.last = s.last.Add(10 * time.Millisecond)
		s.played = append(s.played, s.queue[0])
		s.queue = s.queue[1:]
		s.sent++
	}
}
func (s *mixer) push(f frame) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tick()
	if len(s.queue) == 0 {
		s.last = time.Now()
	}
	s.queue = append(s.queue, f.aux)
	s.peak = max(s.peak, len(s.queue))
	return 0
}
func (s *mixer) state() (pcmState, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tick()
	return pcmState{sent: s.sent, queued: len(s.queue)}, true
}
func reserveWorker(t *testing.T, m *rawMedia, s *mixer, out *bytes.Buffer) *peer {
	t.Helper()
	sink := playbackSink{start: time.Now(), t: t}
	p := sink.publisher(m, func(frame) int { return 1 })
	p.native.calls.audio = s.push
	p.native.calls.pcmState = s.state
	p.control = out
	authorizeReserveWorker(t, p)
	return p
}

func authorizeReserveWorker(t *testing.T, p *peer) {
	t.Helper()
	var stop [2]int
	if err := syscall.Pipe2(stop[:], syscall.O_NONBLOCK); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { syscall.Close(stop[0]); syscall.Close(stop[1]) })
	p.neutral = &neutralAuthority{stopFD: stop[0]}
	p.released = true
	p.native.owner = &preparedNativeConnection{prepared: true, stopping: make(chan struct{})}
}
func reserveCommand(p *peer, cmd command) {
	p.mu.Lock()
	defer p.mu.Unlock()
	cmd.ExpiryNS = "22000000000"
	p.queueRoomControl(cmd)
}

// The watchdog can acquire the clock between sampling and admission.
func TestAudioContinuityRoomConcurrentClock(t *testing.T) {
	for _, admission := range []bool{true, false} {
		t.Run(fmt.Sprintf("admission=%t", admission), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const base = uint64(1_000_000_000)
				start := time.Now()
				owner := &preparedNativeConnection{prepared: true, stopping: make(chan struct{})}
				r := newRawRoomPlayback(context.Background(), nil, rawVideoPlan{})
				defer r.cancel()
				p := &peer{control: io.Discard, native: &nativePublisher{owner: owner}, roomPlayback: r, outcome: "sent"}
				defer p.endRoomWait()
				var delay atomic.Bool
				p.clock = func() (clockSample, error) {
					stamp := base + uint64(time.Since(start))
					if delay.Swap(false) {
						time.Sleep(45 * time.Millisecond)
					}
					return clockSample{ns: stamp}, nil
				}
				if !p.watchRoom(base, 0) {
					t.Fatal("could not arm timer")
				}
				p.mu.Lock()
				delay.Store(true)
				var got uint64
				var ok bool
				if admission {
					got, ok = p.admissionSample(owner)
					owner.mu.Unlock()
				} else {
					got, ok = p.openingNow()
				}
				advanced := p.lastNS
				p.mu.Unlock()
				if !ok || got < advanced {
					t.Error("watchdog invalidated a concurrent read")
				}
			})
		})
	}
}

func TestAudioContinuityRoomRegressionsRemainInvalid(t *testing.T) {
	for _, c := range []clockSample{{ns: 9}, {ns: 12, domain: "changed"}} {
		p := &peer{native: &nativePublisher{owner: &preparedNativeConnection{}}, lastNS: 10, clock: func() (clockSample, error) { return c, nil }}
		p.mu.Lock()
		_, ok := p.openingNow()
		p.mu.Unlock()
		if ok || p.lastNS != 10 {
			t.Fatal("accepted invalid sample")
		}
	}
}

func TestAudioContinuityRoomBlockedQuery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 2, 40, 200000, false)
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		p.native.calls.pcmState = func() (pcmState, bool) { time.Sleep(9 * time.Second); return pcmState{}, true }
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(8 * time.Second)
		synctest.Wait()
		if bytes.Count(out.Bytes(), []byte("playback-terminal")) != 1 {
			t.Errorf("no independent interruption: %s", &out)
		}
		p.cancelRawPlayback()
		<-p.roomPlayback.done
	})
}

func TestAudioContinuityRoomDualWatch(t *testing.T) {
	for _, ms := range []int{7999, 8000} {
		t.Run(fmt.Sprint(ms), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := roomFixture(t, 25, 100, 40000, false)

				var out bytes.Buffer
				p := reserveWorker(t, m, new(mixer), &out)
				p.native.calls.video = func(f frame) int {
					if f.pts == 40000 {
						time.Sleep(time.Duration(ms) * time.Millisecond)
					}
					return 1
				}
				p.playRawRoom(1_000_000_000, 0)
				if bytes.Count(out.Bytes(), []byte("playback-terminal")) != 1 || bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) != (ms < 8000) {
					t.Fatalf("cutoff %s", &out)
				}
			})
		})
	}
}

// Block a reservation, before the call is allowed into the SDK. The original
// picture must remain first when the admission clock returns.
func TestAudioContinuityRoomDualBeforeEntry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)

		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		old := p.clock
		start := time.Now()
		var held bool
		owner := p.native.owner
		p.clock = func() (clockSample, error) {
			owner.mu.Lock()
			block := !held && owner.pictureSlot.sendDone != nil && !owner.pictureSlot.sendEntered && time.Since(start) >= 40*time.Millisecond
			if block {
				held = true
			}
			owner.mu.Unlock()
			if block {
				time.Sleep(300 * time.Millisecond)
			}
			return old()
		}
		var pictures []int64
		p.native.calls.video = func(f frame) int { pictures = append(pictures, f.pts); return 1 }
		p.playRawRoom(1_000_000_000, 0)
		if !held || len(pictures) < 3 || pictures[1] != 40000 || len(s.played) != 100 {
			t.Fatalf("out-of-order reservation: %v %s", pictures, &out)
		}
	})
}

func TestAudioContinuityRoomLatePause(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)

		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		start := time.Now()
		var resumed time.Duration
		p.native.calls.video = func(f frame) int {
			if f.pts == 40000 {
				time.Sleep(400 * time.Millisecond)
			}
			return 1
		}
		p.native.calls.audio = func(f frame) int {
			if time.Since(start) >= 500*time.Millisecond && resumed == 0 {
				resumed = time.Since(start)
			}
			return s.push(f)
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(340 * time.Millisecond)
		reserveCommand(p, command{ID: 13, Op: "pause"})
		time.Sleep(160 * time.Millisecond)
		reserveCommand(p, command{ID: 14, Op: "resume"})
		<-p.roomPlayback.done
		if resumed != 500*time.Millisecond || len(s.played) != 100 {
			t.Fatalf("Continue sent first audio at %v %s", resumed, &out)
		}
	})
}

func TestAudioContinuityRoomPauseDuringHandoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 2, 40, 200000, false)
		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		start := time.Now()
		p.native.calls.pcmState = func() (pcmState, bool) {
			state, ok := s.state()
			// A mixer tick has dequeued block zero. Its counter advances at 10 ms.
			if time.Since(start) >= time.Millisecond && state.sent == 0 && state.queued > 0 {
				state.queued--
			}
			return state, ok
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(time.Millisecond)
		reserveCommand(p, command{ID: 13, Op: "pause"})
		time.Sleep(20 * time.Millisecond)
		reserveCommand(p, command{ID: 14, Op: "resume"})
		<-p.roomPlayback.done
		if len(s.played) != 40 || !bytes.Contains(out.Bytes(), []byte("finished")) {
			t.Fatalf("unconfirmed audio %v %s", s.played, &out)
		}
		for i, n := range s.played {
			if n != int64(i*480) {
				t.Fatalf("duplicate %d", n)
			}
		}
	})
}

// A mixer running a fraction behind the Room clock should cost at most
// another mixer observation, never a full 50 ms refill or a skipped frame.
func TestAudioContinuityRoomMixerPhase(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)

		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		p.native.calls.audio = func(f frame) int {
			code := s.push(f)
			if f.aux == 0 {
				s.last = s.last.Add(12 * time.Millisecond)
			}
			return code
		}
		var count int
		start := time.Now()
		var worst time.Duration
		p.native.calls.video = func(f frame) int {
			count++
			worst = max(worst, time.Since(start)-time.Duration(f.pts)*time.Microsecond)
			return 1
		}
		p.playRawRoom(1_000_000_000, 0)
		if count != 25 || worst > 20*time.Millisecond || len(s.played) != 100 {
			t.Fatalf("pictures=%d worst=%v %s", count, worst, &out)
		}
	})
}

func TestAudioContinuityRoomPositionedTail(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 2, 40, 200000, false)
		// A positioned opening can stage just the final covering picture.
		m.video.eof = true
		m.nextVideo = frame{}
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		calls := 0
		p.native.calls.video = func(f frame) int { calls++; return 1 }
		p.playRawRoom(1_000_000_000, 0)
		if calls != 1 || len(s.played) != 40 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
			t.Fatalf("pictures=%d audio=%d terminal=%s", calls, len(s.played), &out)
		}
	})
}

func TestAudioContinuityRoomIndependentPictureRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		held := m.video.frames
		v := make(chan frame)
		m.video.frames = v
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(500 * time.Millisecond)
		played := playedBlocks(s)
		go func() {
			defer close(v)
			for f := range held {
				v <- f
			}
		}()
		<-p.roomPlayback.done
		if played < 49 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
			t.Fatalf("played %d of 50 audio blocks while picture read blocked, replies %s", played, &out)
		}
	})
}

func TestAudioContinuityRoomIndependentVideoReturn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		count := 0
		p.native.calls.audio = func(f frame) int {
			if f.sdkTimestamp != 0 {
				t.Errorf("PCM timestamp %d", f.sdkTimestamp)
			}
			return s.push(f)
		}
		p.native.calls.video = func(f frame) int {
			if f.sdkTimestamp != 0 {
				t.Errorf("video timestamp %d", f.sdkTimestamp)
			}
			if f.pts != int64(count)*40000 {
				t.Errorf("picture %d arrived at source pts %d", count, f.pts)
			}
			count++
			if count == 2 {
				time.Sleep(500 * time.Millisecond)
			}
			return 1
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(400 * time.Millisecond)
		played := playedBlocks(s)
		<-p.roomPlayback.done
		if count != 25 || played != 40 || s.peak > 1 {
			t.Fatalf("video calls %d, audio during hold %d, peak queued %d", count, played, s.peak)
		}
	})
}

func TestAudioContinuityRoomIndependentAudioRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		held := m.audio.frames
		a := make(chan frame, 100)
		m.audio.frames = a
		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		count := 0
		p.native.calls.video = func(f frame) int { count++; return 1 }
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(500 * time.Millisecond)
		synctest.Wait()
		if count != 13 {
			t.Errorf("only %d pictures during PCM read", count)
		}
		for f := range held {
			a <- f
		}
		close(a)
		<-p.roomPlayback.done
		s.tick()
		if len(s.played) != 100 || count != 25 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
			t.Fatalf("premature EOF with %d consumed blocks, %d pictures, replies %s", len(s.played), count, &out)
		}
	})
}

func TestAudioContinuityRoomIndependentControls(t *testing.T) {
	for _, op := range []string{"pause", "seek", "refuse", "retire"} {
		t.Run(op, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := roomFixture(t, 25, 100, 40000, false)
				s := new(mixer)
				var out bytes.Buffer
				p := reserveWorker(t, m, s, &out)
				p.roomPlayback.cancel()
				r := newRawRoomPlayback(context.Background(), m, rawVideoPlan{})
				p.roomPlayback = r
				defer r.cancel()
				r.prepare = func(context.Context, context.Context, *os.File, rawVideoPlan, *rawRecovery) (*rawMedia, error) {
					if op == "refuse" {
						return nil, invalidRaw
					}
					return roomFixture(t, 2, 40, 200000, false), nil
				}
				entered, release := make(chan struct{}), make(chan struct{})
				var video []int64
				p.native.calls.video = func(f frame) int {
					video = append(video, f.pts)
					if len(video) == 2 {
						close(entered)
						<-release
					}
					return 1
				}
				go p.playRawRoom(1_000_000_000, 0)
				<-entered
				time.Sleep(25 * time.Millisecond)
				if op == "retire" {
					p.mu.Lock()
					p.retired = true
					p.stopNative("retired")
					p.mu.Unlock()
				} else {
					zero := int64(0)
					cmd := command{ID: 13, Op: "seek", PTS: &zero, Sample: &zero}
					if op == "pause" {
						cmd.Op = op
					}
					reserveCommand(p, cmd)
				}
				time.Sleep(100 * time.Millisecond)
				synctest.Wait()
				if bytes.Contains(out.Bytes(), []byte(`"event":"controlled"`)) {
					t.Fatal("acknowledged before video returned")
				}
				close(release)
				synctest.Wait()
				if op == "pause" {
					time.Sleep(200 * time.Millisecond)
					if !bytes.Contains(out.Bytes(), []byte(`"playing":false`)) || len(video) != 2 || len(s.played) != 7 {
						t.Fatalf("pause did not hold both tracks %s, pictures=%v, samples=%v", &out, video, s.played)
					}
					reserveCommand(p, command{ID: 14, Op: "resume"})
				}
				<-r.done
				if op == "retire" {
					if len(video) != 2 || p.native.inFlight || p.native.pictureInFlight {
						t.Fatal("retired with outstanding calls")
					}
					return
				}
				if !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
					t.Fatalf("replies %s", &out)
				}
				want := 100
				if op == "seek" {
					if len(video) != 4 || video[2] != 0 || len(s.played) != 47 {
						t.Fatalf("old frames after seek %v %v", video, s.played)
					}
					s.played = s.played[7:]
					want = 40
				}
				if len(s.played) != want {
					t.Fatalf("consumed %d/%d", len(s.played), want)
				}
				for i, sample := range s.played {
					if sample != int64(480*i) {
						t.Fatalf("unexpected sample at %d: %d", i, sample)
					}
				}
			})
		})
	}
}

func TestAudioContinuityRoomIndependentPauseInSilence(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 150, 3, 40000, false)
		gap := make(chan frame, 1)
		gap <- frame{kind: 'A', pts: 5000000, aux: 240000, payload: make([]byte, 960)}
		close(gap)
		m.audio.frames = gap
		m.videoEndPTS = 6000000
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		start := time.Now()
		var onset time.Duration
		p.native.calls.audio = func(f frame) int {
			if f.pts == 5000000 {
				onset = time.Since(start)
			}
			return s.push(f)
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(3010 * time.Millisecond)
		reserveCommand(p, command{ID: 13, Op: "pause"})
		time.Sleep(time.Second)
		reserveCommand(p, command{ID: 14, Op: "resume"})
		<-p.roomPlayback.done
		if onset != 6*time.Second || !bytes.Contains(out.Bytes(), []byte(`"pts":3010000`)) {
			t.Fatalf("gap moved to %v: %s", onset, &out)
		}
	})
}

func playedBlocks(s *mixer) int {
	synctest.Wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tick()
	return len(s.played)
}

func TestAudioContinuityRoomLateRefusal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 250, 1000, 40000, false)
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(9*time.Second + time.Millisecond)
		reserveCommand(p, command{ID: 13, Op: "seek"})
		<-p.roomPlayback.done
		if len(s.played) != 1000 || !bytes.Contains(out.Bytes(), []byte("control-refused")) || !bytes.Contains(out.Bytes(), []byte("finished")) {
			t.Fatalf("played=%d replies=%s", len(s.played), &out)
		}
	})
}

func TestAudioContinuityRoomRefusalDuringRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		m.video.frames = make(chan frame)
		var out bytes.Buffer
		p := reserveWorker(t, m, new(mixer), &out)
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(7 * time.Second)
		reserveCommand(p, command{ID: 13, Op: "seek"})
		// The video worker starts reading the third picture after sending the second at 40 ms.
		time.Sleep(1039 * time.Millisecond)
		synctest.Wait()
		p.mu.Lock()
		early := bytes.Clone(out.Bytes())
		p.mu.Unlock()
		if !bytes.Contains(early, []byte("control-refused")) || bytes.Contains(early, []byte("playback-terminal")) {
			t.Fatalf("early interruption %s", early)
		}
		time.Sleep(time.Millisecond)
		synctest.Wait()
		if bytes.Count(out.Bytes(), []byte("playback-terminal")) != 1 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"failed"`)) {
			t.Errorf("missing interruption on original deadline %s", &out)
		}
		p.cancelRawPlayback()
		<-p.roomPlayback.done
	})
}

func TestAudioContinuityRoomLatePictureTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		held := m.video.frames
		delayed := make(chan frame, 25)
		m.video.frames = delayed
		var out bytes.Buffer
		p := reserveWorker(t, m, new(mixer), &out)
		p.native.calls.video = func(f frame) int {
			if f.pts == 80000 {
				time.Sleep(9 * time.Second)
			}
			return 1
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(time.Second)
		for f := range held {
			delayed <- f
		}
		close(delayed)
		time.Sleep(7080 * time.Millisecond)
		synctest.Wait()
		p.mu.Lock()
		if !bytes.Contains(out.Bytes(), []byte("playback-terminal")) || !bytes.Contains(out.Bytes(), []byte(`"pts":0`)) {
			t.Errorf("wrong timeout or unconfirmed recovery position %s", &out)
		}
		p.mu.Unlock()
		<-p.roomPlayback.done
	})
}

package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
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
	// The first resampled span after the forward step begins at 278624;
	// the selected sample is precisely the omitted timestamp tick.
	checkAudioSteps(t, "6.003", []int64{278623}, []int{1})
}

func TestAudioContinuityLong(t *testing.T) {
	// 54 authored timestamp steps accumulate to 59 samples at 48 kHz.
	checkAudioSteps(t, "630.334", []int64{0}, []int{1})
}

func checkAudioSteps(t *testing.T, duration string, starts []int64, steps []int) {
	t.Helper()
	regular := filepath.Join(t.TempDir(), "regular.m4a")
	ffmpegFixture(t, "-f", "lavfi", "-i", "sine=f=440:r=44100:d="+duration, "-c:a", "aac", regular)
	for _, start := range starts {
		// Match the indexed preroll and decode the reference without reblocking.
		args := []string{"-copyts"}
		if start != 0 {
			args = append(args, "-seek_timestamp", "1", "-ss", fmt.Sprintf("%.6f", float64(start)/48000-2), "-noaccurate_seek")
		}
		filter := fmt.Sprintf("aresample=48000:osf=s16:ochl=mono,asettb=1/48000,atrim=start_pts=%d", start)
		want := ffmpegFixture(t, append(args, "-i", regular, "-af", filter, "-f", "s16le", "-")...)
		for _, step := range steps {
			t.Run(fmt.Sprintf("start_%d/step_%d", start, step), func(t *testing.T) {
				path := filepath.Join(t.TempDir(), "source.m4a")
				// AAC packet zero carries encoder priming. Change only the timestamps.
				ffmpegFixture(t, "-i", regular, "-c", "copy", "-bsf:a",
					fmt.Sprintf("setts=ts=PTS+%d*floor((N+249)/500)", step), path)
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
					end := n + len(f.payload)
					if end > len(want) || !bytes.Equal(f.payload, want[n:end]) {
						mismatch = true
					}
					n = end
				}
				if err != nil {
					t.Fatalf("decoder stopped at sample %d: %v", start+int64(n/2), err)
				}
				if mismatch || n != len(want)/960*960 {
					t.Fatal("full PCM blocks differ from regular source")
				}
				last := rawPartial{start + int64(n/2), (len(want) - n) / 2, digest(want[n:])}
				if last.count == 0 || tail == nil || *tail != last {
					t.Fatalf("final short block %v, want %v", tail, last)
				}
				t.Logf("%d full blocks, %d final samples, reference PCM SHA-256 %s", n/960, last.count, digest(want))
			})
		}
	}
}

func TestAudioContinuityRefusals(t *testing.T) {
	for _, start := range []int64{0, 29568000} {
		for _, tc := range []struct {
			name      string
			offsets   []int
			omitBytes int
		}{
			{"wrong anchor", []int{1}, 0},
			{"missing block", []int{0, 480}, 0},
			{"repeated block", []int{0, -480}, 0},
			{"forward jump", []int{0, 32}, 0},
			{"backward jump", []int{0, -32}, 0},
			{"sustained fast drift", []int{0, 1, 2, 3}, 0},
			{"sustained slow drift", []int{0, -1, -2, -3}, 0},
			{"truncated PCM", []int{0, 0}, 1},
		} {
			t.Run(fmt.Sprintf("start_%d/%s", start, tc.name), func(t *testing.T) {
				marker := "Parsed_ashowinfo_3"
				if start != 0 {
					marker = "ashowinfo@recoveryPCM"
				}
				var log bytes.Buffer
				for i, offset := range tc.offsets {
					fmt.Fprintf(&log, "[%s] n:%d pts:%d fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:480\n", marker, i, start+int64(i*480+offset))
				}
				data := bytes.NewReader(make([]byte, len(tc.offsets)*960-tc.omitBytes))
				var err error
				if start == 0 {
					_, err = decodeRawAudio(context.Background(), data, &log, make(chan frame, len(tc.offsets)))
				} else {
					_, err = reblockRecoveryPCM(data, &log, start, func(frame) bool { return true })
				}
				want := invalidRaw
				if tc.omitBytes != 0 {
					want = io.ErrUnexpectedEOF
				}
				if err != want {
					t.Fatalf("error %v, want %v", err, want)
				}
			})
		}
	}
}

func TestAudioContinuityTotalLimit(t *testing.T) {
	// A one-sample correction every 5.12 s fits the local and rate bounds.
	// Even this gentle drift must stop at the absolute 64-sample envelope.
	const start, span, last = 240000, 8192, 65 * 30
	for _, sign := range []int{1, -1} {
		var log bytes.Buffer
		for i := 0; i <= last; i++ {
			fmt.Fprintf(&log, "[ashowinfo@recoveryPCM] n:%d pts:%d fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:%d\n",
				i, start+i*span+sign*(i/30), span)
		}
		data, err := os.Open("/dev/zero")
		if err != nil {
			t.Fatal(err)
		}
		blocks := 0
		_, err = reblockRecoveryPCM(data, &log, start, func(frame) bool { blocks++; return true })
		data.Close()
		if err != invalidRaw || blocks != last*span/480 {
			t.Fatalf("direction %d: emitted %d blocks, error %v", sign, blocks, err)
		}
	}
}

func TestAudioContinuitySeekIntoGap(t *testing.T) {
	const start = 278623
	// The last two samples before the selected position are present, but
	// the following span starts three samples late, beyond a rounding step.
	log := bytes.NewBufferString(
		"[ashowinfo@recoveryPCM] n:0 pts:278621 fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:2\n" +
			"[ashowinfo@recoveryPCM] n:1 pts:278626 fmt:s16 channels:1 chlayout:mono rate:48000 nb_samples:480\n")
	data := bytes.NewReader(make([]byte, 964))
	_, err := reblockRecoveryPCM(data, log, start, func(frame) bool { t.Fatal("emitted PCM across a gap"); return false })
	if err != invalidRaw {
		t.Fatalf("error %v, want %v", err, invalidRaw)
	}
}

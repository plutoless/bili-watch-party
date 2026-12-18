package main

import (
	"bufio"
	"context"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var audioPacketPos = regexp.MustCompile(`\bpos:(\d+)\b`)

// The sibling reader is part of the same verified runtime snapshot.
func indexedAudioStart(ctx context.Context, source *os.File, pts int64, line string) (int64, error) {
	pos := audioPacketPos.FindStringSubmatch(line)
	executable, err := os.Executable()
	if err != nil || len(pos) != 2 {
		return 0, invalidRaw
	}
	cmd := exec.CommandContext(ctx, filepath.Join(filepath.Dir(executable), "reader"), "--audio-preroll-offset", pos[1], strconv.FormatInt(pts, 10))
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.ExtraFiles = []*os.File{source}
	rawDecoderLifetime(cmd)
	out, err := cmd.Output()
	if err != nil {
		return 0, err
	}
	offset, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
	if err != nil || offset < -rawAudioTolerance || offset > rawAudioTolerance || pts < offset || (offset < 0 && pts > math.MaxInt64+offset) {
		return 0, invalidRaw
	}
	return pts - offset, nil
}

func readRecoveryAudio(ctx context.Context, source *os.File, output chan<- frame, start int64) (*rawPartial, error) {
	pts, ok := pcmPTS(start)
	if !ok {
		return nil, invalidRaw
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	spans := exec.CommandContext(ctx, filepath.Join(filepath.Dir(executable), "reader"), "--audio-spans", strconv.FormatInt(start, 10))
	spans.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	spans.ExtraFiles = []*os.File{source}
	rawDecoderLifetime(spans)
	var partial *rawPartial
	err = runRawDecoder(ctx, spans, func(data, log io.Reader) error {
		var err error
		partial, err = reblockRecoveryPCM(data, log, start, func(pts int64, _ string) (int64, error) {
			return pts, nil
		}, func(f frame) bool { return putRaw(ctx, output, f) })
		return err
	})
	// Only an explicit continuous-track verdict can switch decoders.
	if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 3 {
		return partial, err
	}
	seek := max(int64(0), pts-2_000_000)
	cmd := rawDecoder(ctx, source, seek, "-vn", "-sn", "-dn", "-map", "0:a:0", "-af",
		"aresample=48000:osf=s16:ochl=mono,asettb=1/48000,ashowinfo@recoveryPCM", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1")
	err = runRawDecoder(ctx, cmd, func(data, log io.Reader) error {
		var err error
		partial, err = reblockRecoveryPCM(data, log, start, func(pts int64, line string) (int64, error) {
			if seek == 0 || pts == 0 {
				return 0, nil
			}
			return indexedAudioStart(ctx, source, pts, line)
		}, func(f frame) bool { return putRaw(ctx, output, f) })
		return err
	})
	return partial, err
}

func reblockRecoveryPCM(data, log io.Reader, start int64, anchor func(int64, string) (int64, error), emit func(frame) bool) (*rawPartial, error) {
	lines := bufio.NewScanner(log)
	var expected, previousEnd int64
	blockStart := start
	var ordinal, size int
	var block [nativePCMBytes]byte
	// Flush only real data. A short block is a transport boundary, never
	// a reason to consume samples from the far side of a gap.
	flush := func() error {
		if size == 0 {
			return nil
		}
		pts, ok := pcmPTS(blockStart)
		if !ok {
			return invalidRaw
		}
		payload := make([]byte, nativePCMBytes)
		copy(payload, block[:size])
		if !emit(frame{kind: 'A', pts: pts, aux: blockStart, payload: payload, padding: nativeSamples - size/2}) {
			return context.Canceled
		}
		blockStart += int64(size / 2)
		size = 0
		return nil
	}
	for lines.Scan() {
		line := lines.Text()
		var fields []string
		switch {
		case strings.HasPrefix(line, "PCM "):
			fields = strings.Fields(line)
		case strings.Contains(line, "ashowinfo@recoveryPCM"):
			fields = audioInfo.FindStringSubmatch(line)
		default:
			continue
		}
		if len(fields) != 4 || fields[1] != strconv.Itoa(ordinal) {
			return nil, invalidRaw
		}
		pts, valid := rawAudioPTS(fields[2])
		samples, err := strconv.Atoi(fields[3])
		if !valid || err != nil || samples <= 0 || samples > 8192 || pts > math.MaxInt64-int64(samples) {
			return nil, invalidRaw
		}
		if ordinal == 0 {
			expected, err = anchor(pts, line)
			if err != nil {
				return nil, err
			}
			if expected < 0 || expected > start || expected == 0 && pts != 0 {
				return nil, invalidRaw
			}
		}
		// Measure a jump against the preceding frame, not the counting
		// cursor. Tiny clock errors must not accumulate into a false gap.
		if ordinal > 0 && pts > previousEnd && shortAudioGap(pts-previousEnd) {
			if err := flush(); err != nil {
				return nil, err
			}
			expected = pts
			blockStart = max(start, pts)
		}
		previousEnd = pts + int64(samples)
		ordinal++
		if !rawAudioAligned(pts, expected) || expected > math.MaxInt64-int64(samples) {
			return nil, invalidRaw
		}
		// Trim once by decoded sample count, including steps on either side
		// of the target. Source timestamps only validate the counting cursor.
		if expected < start {
			skip := min(int64(samples), start-expected)
			if _, err := io.CopyN(io.Discard, data, 2*skip); err != nil {
				if err == io.EOF {
					err = io.ErrUnexpectedEOF
				}
				return nil, err
			}
			expected += skip
			samples -= int(skip)
		}
		expected += int64(samples)
		for remaining := samples * 2; remaining > 0; {
			n := min(len(block)-size, remaining)
			if _, err := io.ReadFull(data, block[size:size+n]); err != nil {
				return nil, err
			}
			size += n
			remaining -= n
			if size == len(block) {
				if err := flush(); err != nil {
					return nil, err
				}
			}
		}
	}
	if err := lines.Err(); err != nil {
		return nil, err
	}
	if size != 0 {
		tail := &rawPartial{blockStart, size / 2, digest(block[:size])}
		return tail, flush()
	}
	return nil, nil
}

// Mirrors the 30–100 ms AAC interval in timed-reader and the importer.
// The resampler rounds both ends onto the 48 kHz clock.
const maxAudioGap = 100*48 + 1

func shortAudioGap(samples int64) bool {
	return samples >= 30*48-1 && samples <= maxAudioGap
}

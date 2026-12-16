package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
)

// Retain two samples of lookbehind to distinguish a timestamp step at the
// selected position from a seek into a material gap.
func readRecoveryAudio(ctx context.Context, source *os.File, output chan<- frame, start int64) (*rawPartial, error) {
	filter := fmt.Sprintf("aresample=48000:osf=s16:ochl=mono,asettb=1/48000,atrim=start_pts=%d,ashowinfo@recoveryPCM", max(int64(0), start-rawAudioStep))
	// Seek the MOV index with decoder preroll before trimming in source time.
	pts, ok := pcmPTS(start)
	if !ok {
		return nil, invalidRaw
	}
	cmd := rawDecoder(ctx, source, max(int64(0), pts-2_000_000), "-vn", "-sn", "-dn", "-map", "0:a:0", "-af", filter, "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1")
	var partial *rawPartial
	err := runRawDecoder(ctx, cmd, func(data, log io.Reader) error {
		var err error
		partial, err = reblockRecoveryPCM(data, log, start, func(f frame) bool { return putRaw(ctx, output, f) })
		return err
	})
	return partial, err
}

func reblockRecoveryPCM(data, log io.Reader, start int64, emit func(frame) bool) (*rawPartial, error) {
	lines := bufio.NewScanner(log)
	clock := rawAudioClock{start: start}
	expected, blockStart := start, start
	var lookbehindEnd int64 = -1
	var ordinal, size int
	var block [nativePCMBytes]byte
	for lines.Scan() {
		line := lines.Text()
		if !strings.Contains(line, "ashowinfo@recoveryPCM") {
			continue
		}
		fields := audioInfo.FindStringSubmatch(line)
		if len(fields) != 4 || fields[1] != strconv.Itoa(ordinal) {
			return nil, invalidRaw
		}
		pts, valid := rawAudioPTS(fields[2])
		samples, err := strconv.Atoi(fields[3])
		if !valid || err != nil || samples <= 0 || samples > 8192 || pts > math.MaxInt64-int64(samples) || expected > math.MaxInt64-int64(samples) {
			return nil, invalidRaw
		}
		ordinal++
		if expected == start {
			// Count the lookbehind once. A verified step between its spans
			// changes their timestamps, not how much PCM remains to trim.
			position := pts
			if lookbehindEnd >= 0 {
				step := pts - lookbehindEnd
				if step < -rawAudioStep || step > rawAudioStep {
					return nil, invalidRaw
				}
				position = lookbehindEnd
			}
			if position < start-rawAudioStep || position > start {
				return nil, invalidRaw
			}
			skip := min(int64(samples), start-position)
			if skip > 0 {
				if _, err := io.ReadFull(data, block[:2*skip]); err != nil {
					return nil, err
				}
				pts += skip
				samples -= int(skip)
				lookbehindEnd = position + skip
				if samples == 0 {
					continue
				}
			}
			clock.offset = pts - start
		}
		if !clock.accepts(pts, expected) {
			return nil, invalidRaw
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
				pts, ok := pcmPTS(blockStart)
				if !ok {
					return nil, invalidRaw
				}
				if !emit(frame{kind: 'A', pts: pts, aux: blockStart, payload: append([]byte(nil), block[:]...)}) {
					return nil, context.Canceled
				}
				size = 0
				blockStart += nativeSamples
			}
		}
	}
	if err := lines.Err(); err != nil {
		return nil, err
	}
	if size != 0 {
		return &rawPartial{blockStart, size / 2, digest(block[:size])}, nil
	}
	return nil, nil
}

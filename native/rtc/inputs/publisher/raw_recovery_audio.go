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

// The trim selects by authored timestamp. Read and validate its original
// spans before grouping them into the sender's fixed 480-sample blocks.
func readRecoveryAudio(ctx context.Context, source *os.File, output chan<- frame, start int64) (*rawPartial, error) {
	filter := fmt.Sprintf("aresample=48000:osf=s16:ochl=mono,asettb=1/48000,atrim=start_pts=%d,ashowinfo@recoveryPCM", start)
	// Seek the MOV index with decoder preroll; atrim still selects the exact authored sample.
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
	var ordinal, size int
	var block [nativePCMBytes]byte
	for lines.Scan() {
		line := lines.Text()
		if !strings.Contains(line, "ashowinfo@recoveryPCM") {
			continue
		}
		fields := audioInfo.FindStringSubmatch(line)
		if len(fields) != 4 || fields[1] != strconv.Itoa(ordinal) || !clock.accepts(fields[2], expected) {
			return nil, invalidRaw
		}
		samples, err := strconv.Atoi(fields[3])
		if err != nil || samples <= 0 || samples > 8192 || expected > math.MaxInt64-int64(samples) {
			return nil, invalidRaw
		}
		expected += int64(samples)
		ordinal++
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

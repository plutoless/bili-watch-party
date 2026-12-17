package main

import (
	"syscall"
	"testing"
	"time"
)

// Drive the production neutral loop with a deterministic clock at its SDK
// boundary. Keep the control pipe open without granting any source permit.
func TestNeutralOpening(t *testing.T) {
	const ms = uint64(time.Millisecond)
	for _, tc := range []struct {
		name      string
		delay     uint64
		firstCode int
		lateReady bool
		want      neutralStop
		qualified bool
	}{
		{"slow first picture", 14, 1, false, "neutral-pacing", true},
		{"second picture needed", 0, 0, false, "neutral-pacing", true},
		{"delayed retry near grid boundary", 26, 0, false, "neutral-pacing", true},
		{"refused picture", 0, -1, false, "neutral-send", false},
		{"slow SDK accepts the first picture", 650, 1, false, "neutral-pacing", true},
		{"send after deadline", 10001, 1, false, "neutral-pacing", false},
		{"ready at cutoff", 0, 1, true, "neutral-readiness", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var pipe [2]int
			if err := syscall.Pipe2(pipe[:], syscall.O_NONBLOCK); err != nil {
				t.Fatal(err)
			}
			defer syscall.Close(pipe[0])
			defer syscall.Close(pipe[1])
			const start = 1000 * ms
			now := start
			n := newNeutralAuthority(func() (clockSample, error) {
				return clockSample{domain: "test", ns: now}, nil
			}, "test", pipe[0])
			n.raw = &rawColor{rawSize: rawSize{rawWidth, rawHeight}}
			stalled := false
			n.waitUntil = func(due uint64) bool {
				now = max(now, due)
				if tc.lateReady && due >= start+60*ms {
					now = start + 10000*ms
				}
				if !stalled && due >= start+100*ms {
					now += 28 * ms
					stalled = true
				}
				return true
			}
			owner := &preparedNativeConnection{ready: make(chan struct{})}
			close(owner.ready)
			var pictures, blocks int
			var lastAudio uint64
			var lastVideo int64
			reason := n.emit(owner, sdkCalls{
				video: func(f frame) int {
					if f.kind != 'N' || now >= start+neutralLimit {
						t.Fatal("unexpected picture or expired grant")
					}
					if f.sdkTimestamp-lastVideo < 33 {
						t.Fatalf("pictures too close at %d and %d ms", lastVideo, f.sdkTimestamp)
					}
					lastVideo = f.sdkTimestamp
					pictures++
					if pictures == 1 {
						now += tc.delay * ms
						return tc.firstCode
					}
					return 1
				},
				audio: func(f frame) int {
					if f.kind != 'A' || len(f.payload) != 960 || now >= start+neutralLimit || now <= lastAudio {
						t.Fatal("unexpected, expired or burst audio")
					}
					lastAudio = now
					blocks++
					return 0
				},
			})
			if reason != tc.want {
				t.Fatalf("stop=%s after %d ms, want %s", string(reason), (now-start)/ms, string(tc.want))
			}
			if tc.qualified {
				if !n.qualified || !stalled || now < start+neutralLimit-10*ms || blocks < 450 || pictures < 130 {
					t.Fatalf("hold ended after %d ms with %d pictures and %d blocks", (now-start)/ms, pictures, blocks)
				}
			} else if n.qualified || (!tc.lateReady && blocks != 0) || (tc.lateReady && blocks != 5) {
				t.Fatal("failed opening admitted unexpected media or qualified")
			}
		})
	}
}

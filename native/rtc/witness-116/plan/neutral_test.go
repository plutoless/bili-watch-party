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
		want      neutralStop
	}{
		{"slow first picture", 14, 1, "neutral-pacing"},
		{"second picture needed", 0, 0, "neutral-pacing"},
		{"refused picture", 0, -1, "neutral-send"},
		{"readiness expired", 501, 1, "neutral-pacing"},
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
			n.raw = &rawColor{}
			stalled := false
			n.waitUntil = func(due uint64) bool {
				now = max(now, due)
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
			reason := n.emit(owner, sdkCalls{
				video: func(f frame) int {
					if f.kind != 'N' || now >= start+neutralLimit {
						t.Fatal("unexpected picture or expired grant")
					}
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
			if tc.want == "neutral-pacing" && tc.delay < 500 {
				if !n.qualified || !stalled || now < start+neutralLimit-10*ms || blocks < 450 || pictures < 130 {
					t.Fatalf("hold ended after %d ms with %d pictures and %d blocks", (now-start)/ms, pictures, blocks)
				}
			} else if n.qualified || blocks != 0 {
				t.Fatal("failed opening advanced to silence or qualified")
			}
		})
	}
}

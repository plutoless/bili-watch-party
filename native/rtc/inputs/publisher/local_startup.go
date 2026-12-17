package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const localStartupEnv = "BILI_NATIVE_STARTUP"
const localStartupStopFD = 8

var errLocalStartup = errors.New("local startup authority unavailable")

// Profiled startup IDs retain a distinct type if a claim is lost in transit.
const localProfilePrefix = "profile:"

var localStartupID = regexp.MustCompile("^(" + localProfilePrefix + ")?[a-f0-9]{64}$")

type localStartupInput struct {
	ID         string          `json:"id"`
	Generation int             `json:"generation"`
	Domain     string          `json:"domain"`
	ExpiryNS   string          `json:"expiryNs"`
	Profile    json.RawMessage `json:"profile,omitempty"`
}

type localStartupGate struct {
	input        localStartupInput
	clock        openingClock
	ctx          context.Context
	sourceLife   context.Context
	cancel       context.CancelFunc
	mu           sync.Mutex
	last, cutoff uint64
	stopFD       int
	firstStop    *startupStopTrace
	report       func(string)
	lossOnce     sync.Once
}

func readLocalStartup(raw string, scope nativeConnectionScope, sample clockSample, clock openingClock, bound time.Duration,
	diagnosticClock func() (uint64, error), diagnostics chan<- message) (*localStartupGate, *os.File, error) {
	var input localStartupInput
	parser := json.NewDecoder(strings.NewReader(raw))
	parser.DisallowUnknownFields()
	if len(raw) > 1024 || parser.Decode(&input) != nil || parser.Decode(new(any)) != io.EOF ||
		!localStartupID.MatchString(input.ID) || input.Generation != scope.generation || input.Domain != sample.domain {
		return nil, nil, errLocalStartup
	}
	cutoff, err := strconv.ParseUint(input.ExpiryNS, 10, 64)
	if err != nil || strconv.FormatUint(cutoff, 10) != input.ExpiryNS ||
		validatePublisherPipe(localStartupStopFD, false) != nil || syscall.SetNonblock(localStartupStopFD, true) != nil {
		return nil, nil, errLocalStartup
	}
	remaining := time.Duration(0)
	if cutoff > sample.ns {
		remaining = time.Duration(min(cutoff-sample.ns, uint64(bound)))
	}
	sourceLife, revoke := context.WithCancel(context.Background())
	ctx, cancel := context.WithTimeout(sourceLife, remaining)
	gate := &localStartupGate{input: input, clock: clock, ctx: ctx, sourceLife: sourceLife,
		cancel: func() { cancel(); revoke() }, last: sample.ns, cutoff: cutoff, stopFD: localStartupStopFD}
	gate.firstStop = startStartupStopTrace(input, scope, diagnosticClock, diagnostics)
	stop := os.NewFile(localStartupStopFD, "local startup stop")
	go func() {
		// Only the exact launch owner has the other end, and no messages
		// are exchanged. EOF, data or transport loss each revokes startup.
		var unused [1]byte
		_, _ = stop.Read(unused[:])
		gate.firstStop.finish("local", "fd8")
		gate.cancel()
	}()
	return gate, stop, nil
}

func (g *localStartupGate) admit() bool {
	_, live := g.admittedTime()
	return live
}

func (g *localStartupGate) admittedTime() (uint64, bool) {
	for {
		if g.ctx.Err() != nil {
			g.firstStop.finish("local", "startup-admission")
			return 0, false
		}
		sample, err := g.clock()
		if !g.mu.TryLock() {
			g.mu.Lock()
			g.mu.Unlock()
			continue
		}
		// EOF remains visible even if the asynchronous wake has not run.
		var unused [1]byte
		_, stopErr := syscall.Read(g.stopFD, unused[:])
		pipeLive := stopErr == syscall.EAGAIN || stopErr == syscall.EWOULDBLOCK
		live := pipeLive && g.ctx.Err() == nil && err == nil && sample.domain == g.input.Domain &&
			sample.ns >= g.last && sample.ns < g.cutoff
		if live {
			g.last = sample.ns
		} else {
			if pipeLive {
				g.firstStop.finish("local", "startup-admission")
			} else {
				g.firstStop.finish("local", "fd8")
			}
			g.cancel()
		}
		g.mu.Unlock()
		return sample.ns, live
	}
}

func (g *localStartupGate) guard(ops nativeConnectionOps, scope nativeConnectionScope) nativeConnectionOps {
	if register := ops.register; register != nil {
		ops.register = func(emit func(nativeConnectionScope, nativeConnectionEvent)) error {
			if !g.admit() {
				return errLocalStartup
			}
			return register(func(actual nativeConnectionScope, event nativeConnectionEvent) {
				if reason := event.lossKind(); actual == scope && reason != "" {
					g.lossOnce.Do(func() {
						if g.report != nil && g.ctx.Err() == nil && (event == nativeConnectionLost || event == nativeReconnecting) {
							g.report("connection-interrupted")
						}
					})
					g.firstStop.finish("sdk", reason)
					g.cancel()
				}
				emit(actual, event)
			})
		}
	}
	if register := ops.registerLocal; register != nil {
		ops.registerLocal = func() error {
			if !g.admit() {
				return errLocalStartup
			}
			return register()
		}
	}
	guard := func(call func() int) func() int {
		if call == nil {
			return nil
		}
		return func() int {
			if !g.admit() {
				return -1
			}
			return call()
		}
	}
	ops.admitConnect = g.admit
	ops.publishVideo, ops.publishAudio = guard(ops.publishVideo), guard(ops.publishAudio)
	return ops
}

func (g *localStartupGate) closeReceipt(output io.Writer, kind string) {
	_ = json.NewEncoder(output).Encode(message{"event": "startup-close", "startupId": g.input.ID,
		"generation": g.input.Generation, "domain": g.input.Domain, "nativeCleanup": kind})
}

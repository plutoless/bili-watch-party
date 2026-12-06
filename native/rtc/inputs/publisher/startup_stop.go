package main

import (
	"strconv"
	"sync"
)

// Exactly one arm and one terminal observation on the existing lossy queue.
// The clock is the fast BOOTTIME sampler from this already verified process.
type startupStopTrace struct {
	mu         sync.Mutex
	input      localStartupInput
	scope      nativeConnectionScope
	clock      func() (uint64, error)
	output     chan<- message
	terminal   bool
	pending    bool
	neutral    message
	creditOpen bool
	creditStop message
}

func startStartupStopTrace(input localStartupInput, scope nativeConnectionScope,
	clock func() (uint64, error), output chan<- message) *startupStopTrace {
	if clock == nil || output == nil {
		return nil
	}
	trace := &startupStopTrace{input: input, scope: scope, clock: clock, output: output}
	trace.write(trace.record("armed", 1, "", ""))
	return trace
}

func (trace *startupStopTrace) finish(source, reason string) {
	if trace == nil {
		return
	}
	trace.mu.Lock()
	defer trace.mu.Unlock()
	if trace.terminal {
		return
	}
	if trace.pending {
		// The neutral observation has not committed to stopping. A
		// competing stop in this interval prevents either attribution.
		trace.neutral = nil
		return
	}
	trace.terminal = true
	trace.writeStop(trace.record("terminal", 2, source, reason))
}

// The interval starts before the final admission sample. Exact startup
// callbacks can arrive independently of the owner lock during the FD 4 write.
func (trace *startupStopTrace) beginCredit() {
	if trace == nil {
		return
	}
	trace.mu.Lock()
	defer trace.mu.Unlock()
	trace.creditOpen = !trace.terminal
}

func (trace *startupStopTrace) endCredit(issued bool) {
	if trace == nil {
		return
	}
	trace.mu.Lock()
	defer trace.mu.Unlock()
	if !trace.creditOpen {
		return
	}
	trace.creditOpen = false
	if issued {
		if !trace.terminal && !trace.pending {
			trace.write(trace.record("terminal", 2, "handoff", "initial-source-credit"))
		}
		// A stop inside a successful credit interval has no known order.
		trace.terminal = true
		trace.pending = false
		trace.neutral = nil
	} else {
		trace.write(trace.creditStop)
	}
	trace.creditStop = nil
}

// A neutral exit can still lose the existing handoff race. Reserve its
// position, but certify it only when the worker commits to stopping.
func (trace *startupStopTrace) reserveNeutral(reason neutralStop, fact neutralPacingFact) {
	trace.mu.Lock()
	defer trace.mu.Unlock()
	if trace.terminal || trace.pending {
		return
	}
	trace.pending = true
	trace.neutral = trace.record("terminal", 2, "neutral", string(reason))
	if trace.neutral != nil && fact.check != "" {
		trace.neutral["pacingPhase"] = fact.phase
		trace.neutral["pacingLane"] = fact.lane
		trace.neutral["pacingCheck"] = fact.check
	}
}

func (trace *startupStopTrace) settleNeutral(stopping bool) {
	if trace == nil {
		return
	}
	trace.mu.Lock()
	defer trace.mu.Unlock()
	if !trace.pending {
		return
	}
	trace.pending = false
	trace.terminal = true
	if stopping {
		trace.writeStop(trace.neutral)
	}
	// Handoff or a competing stop leaves an armed-only receipt.
	trace.neutral = nil
}

func (trace *startupStopTrace) writeStop(row message) {
	if trace.creditOpen {
		trace.creditStop = row
		return
	}
	trace.write(row)
}

func (trace *startupStopTrace) record(phase string, sequence int, source, reason string) message {
	ns, err := trace.clock()
	if err != nil || ns == 0 {
		return nil
	}
	return message{"kind": "native-startup-stop", "phase": phase, "sequence": sequence,
		"startupId": trace.input.ID, "generation": trace.scope.generation, "incarnation": trace.scope.incarnation,
		"domain": trace.input.Domain, "atNs": strconv.FormatUint(ns, 10), "source": source, "reason": reason}
}

func (trace *startupStopTrace) write(row message) {
	if row == nil {
		return
	}
	select {
	case trace.output <- row:
	default:
	}
}

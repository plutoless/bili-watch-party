package main

import (
	"strconv"
	"sync"
)

type continuationWrite struct {
	Track   string `json:"track"`
	Ordinal int    `json:"ordinal"`
	PTS     int64  `json:"pts"`
	AtNS    string `json:"atNs"`
}

// Only the isolated same-track path enables this recorder. The owner and
// sender can observe events independently. Neither calls into the other from
// this lock, and no receipt waits for a pipe consumer.
type nativeContinuation struct {
	mu                                              sync.Mutex
	stamp                                           func() (uint64, error)
	output                                          chan<- message
	cmd                                             command
	sequence, attemptsV, attemptsA                  int
	lastNS                                          uint64
	lastV, lastA, pending, picturePending           *continuationWrite
	stopped, callback, failed, incomplete, finished bool
}

// Called only after the command loop admits the exact Release.
func (p *peer) observeReleaseEntry(cmd command) {
	if p.continuationClock == nil || p.native == nil || p.native.owner == nil {
		return
	}
	owner := p.native.owner
	owner.mu.Lock()
	defer owner.mu.Unlock()
	c := &nativeContinuation{stamp: p.continuationClock, output: p.diagnostics, cmd: cmd}
	c.emit("release-entry", "", nil)
	p.continuation, owner.continuation = c, c
}

func (c *nativeContinuation) sample() string {
	ns, err := c.stamp()
	if err != nil || ns == 0 || ns < c.lastNS {
		c.incomplete = true
		return ""
	}
	c.lastNS = ns
	return strconv.FormatUint(ns, 10)
}

func (c *nativeContinuation) emit(stage, reason string, fields message) {
	c.sequence++
	pending := c.pending
	if pending == nil {
		pending = c.picturePending
	}
	row := message{"kind": "native-continuation", "stage": stage, "reason": reason, "nativeSequence": c.sequence,
		"id":         c.cmd.ID,
		"generation": c.cmd.Generation, "domain": c.cmd.Domain, "incarnation": c.cmd.Incarnation, "permitId": c.cmd.PermitID,
		"atNs": c.sample(), "video": c.lastV, "audio": c.lastA, "pending": pending}
	for key, value := range fields {
		row[key] = value
	}
	row["completePrefix"] = !c.incomplete
	select {
	case c.output <- row:
	default:
		c.incomplete = true
	}
}

func (c *nativeContinuation) enter(f frame) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished {
		return
	}
	ordinal := &c.attemptsV
	if f.kind == 'A' {
		ordinal = &c.attemptsA
	}
	*ordinal = *ordinal + 1
	pending := c.slot(f.kind)
	*pending = &continuationWrite{Track: string(f.kind), Ordinal: *ordinal, PTS: f.pts, AtNS: c.sample()}
}

func (c *nativeContinuation) slot(track byte) **continuationWrite {
	if track == 'V' {
		return &c.picturePending
	}
	return &c.pending
}

func (c *nativeContinuation) outcome(track byte, code int, accepted, returned, refused bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	pending := c.slot(track)
	if c.finished || *pending == nil {
		return
	}
	write := **pending
	write.AtNS = c.sample()
	*pending = nil
	if accepted {
		if write.Track == "V" {
			c.lastV = &write
		} else {
			c.lastA = &write
		}
	} else if !c.failed {
		c.failed = true
		outcome := "indeterminate"
		if !returned {
			outcome = "no-normal-return"
		} else if refused {
			outcome = "refused"
		}
		fields := message{"write": &write, "returned": returned}
		if returned {
			fields["code"] = code
		}
		c.emit("sdk-outcome", outcome, fields)
	}
}

func (c *nativeContinuation) stop(reason string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished || c.stopped {
		return
	}
	c.stopped = true
	c.emit("local-stop", reason, nil)
}

func (c *nativeContinuation) loss(reason string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished || c.callback {
		return
	}
	c.callback = true
	c.emit("sdk-callback", reason, nil)
}

func (c *nativeContinuation) finish(closed bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.finished = true
	if !closed || c.pending != nil || c.picturePending != nil {
		c.incomplete = true
	}
	c.emit("seal", "", message{"ownerClosed": closed})
}

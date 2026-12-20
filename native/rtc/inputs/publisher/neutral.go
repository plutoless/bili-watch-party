package main

import (
	"context"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const openingPreparationLimit = 10 * time.Second
const neutralLimit = uint64(openingPreparationLimit)
const neutralPCMPeriod = uint64(10 * time.Millisecond)
const neutralDelayLimit = uint64(5 * time.Millisecond)

type neutralStop string

func (neutralStop) Error() string { return "neutral authority ended" }

type neutralPacingFact struct {
	phase string
	lane  string
	check string
}

const skippedNeutralSlot neutralStop = "skipped-neutral-slot"

// The private and synthetic fixtures have independent send limits. The
// approved decoded source follows the existing owned generation lifetime.
func (p *peer) withinFixtureSource(now uint64, f frame) bool {
	limit := uint64(15 * time.Second)
	if p.raw != nil {
		if rawProfile.usesGenerationLifetime() {
			return true
		}
		limit = uint64(rawWindow)
	}
	if p.p1Trial != nil {
		limit = p.p1Trial.WindowMS * uint64(time.Millisecond)
	}
	return (p.sourceStart == 0 || now >= p.sourceStart && now-p.sourceStart < limit) &&
		(f.kind == 'V' && p.sourceVideo < 360 || f.kind == 'A' && p.sourceAudio < 1500)
}

func (p *peer) retireSameTrack(cmd command) {
	p.mu.Lock()
	if cmd.ID <= 0 || !p.hello || p.retired || p.native == nil || p.native.owner == nil ||
		cmd.Generation != p.generation || cmd.Domain != p.domain || cmd.Incarnation != p.incarnation ||
		p.permit == "" || cmd.PermitID != p.permit {
		p.mu.Unlock()
		return
	}
	p.retired = true
	if p.stopPacing != nil {
		p.stopPacing()
	}
	p.stopNative("retired")
	owner := p.native.owner
	p.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rawClosed := p.closeRawPlayback(ctx)
	_, _ = owner.waitClosed(ctx)
	if !rawClosed {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.retireNative(cmd)
}

type neutralAuthority struct {
	clock                    openingClock
	waitUntil                func(uint64) bool
	p1Trial                  *p1TrialProfile
	raw                      *rawColor
	domain                   string
	stopFD                   int
	mu                       sync.Mutex
	cutoff, startNS, lastNS  uint64
	video, audio, videoBytes int
	handedOff, stopped       bool
	qualified, failed        bool
	owner                    *preparedNativeConnection
	stop, done               chan struct{}
}

func newNeutralAuthority(clock openingClock, domain string, fd int) *neutralAuthority {
	return &neutralAuthority{clock: clock, domain: domain, stopFD: fd, stop: make(chan struct{}), done: make(chan struct{})}
}

func (n *neutralAuthority) sample() (uint64, bool) {
	reading, err := n.clock()
	return reading.ns, err == nil && reading.domain == n.domain
}

func (n *neutralAuthority) pipeLive() bool {
	var value [1]byte
	_, err := syscall.Read(n.stopFD, value[:])
	return err == syscall.EAGAIN || err == syscall.EWOULDBLOCK
}

func (n *neutralAuthority) cancel() {
	n.mu.Lock()
	if !n.stopped && !n.handedOff {
		n.stopped = true
		close(n.stop)
	}
	n.mu.Unlock()
}

func (n *neutralAuthority) observeExit(o *preparedNativeConnection, reason neutralStop) {
	if o.firstStop == nil {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.observeExitLocked(o, reason, neutralPacingFact{})
}

func (n *neutralAuthority) observeExitLocked(o *preparedNativeConnection, reason neutralStop, fact neutralPacingFact) {
	if o.firstStop != nil && !n.handedOff && !n.stopped {
		o.firstStop.reserveNeutral(reason, fact)
	}
}

func (n *neutralAuthority) pacingExit(o *preparedNativeConnection, phase, lane, check string) neutralStop {
	if o.firstStop != nil {
		n.mu.Lock()
		defer n.mu.Unlock()
		n.observeExitLocked(o, "neutral-pacing", neutralPacingFact{phase, lane, check})
	}
	return "neutral-pacing"
}

// Reserve only existing calls on the owned connection. The reservation is
// visible to its cleanup worker and does not authorize source or consume it.
func (n *neutralAuthority) send(o *preparedNativeConnection, f frame, call func(frame) int, due, limit uint64, phase, lane string) (int, neutralStop) {
	for {
		now, valid := n.sample()
		video := f.kind == 'N'
		late := now >= due && now-due > neutralDelayLimit
		switch {
		case !valid:
			return 0, n.pacingExit(o, phase, lane, "clock")
		case now < due:
			return 0, n.pacingExit(o, phase, lane, "before-due")
		case now >= limit:
			return 0, n.pacingExit(o, phase, lane, "sample-cutoff")
		case n.raw != nil && phase == "warmup":
			// Raw warmup has no source timestamps or reference dependencies.
			// Send at the actual admission time, never backdate a late call.
			due, late = now, false
		case late && n.raw == nil && (video || now-due >= neutralPCMPeriod):
			return 0, n.pacingExit(o, phase, lane, "missed-slot")
		}
		if !n.pipeLive() {
			o.firstStop.finish("local", "fd8")
			return 0, "fd8"
		}
		if !n.mu.TryLock() {
			n.mu.Lock()
			n.mu.Unlock()
			continue
		}
		if !o.mu.TryLock() {
			n.mu.Unlock()
			o.mu.Lock()
			o.mu.Unlock()
			continue
		}
		if n.handedOff || n.stopped || n.failed || now < n.lastNS || o.stopErr != nil || o.sendDone != nil ||
			(video && !n.validVideo(f)) ||
			(!video && (n.audio >= int(neutralLimit/neutralPCMPeriod) || len(f.payload) != 960)) {
			n.observeExitLocked(o, "neutral-admission", neutralPacingFact{})
			o.mu.Unlock()
			n.mu.Unlock()
			return 0, "neutral-admission"
		}
		if late {
			// Omit stale silence and independent raw hold pictures. Neither
			// needs catch-up sends or changes to the original clock grid.
			if n.qualified {
				n.lastNS = now
				o.mu.Unlock()
				n.mu.Unlock()
				return 0, skippedNeutralSlot
			}
			n.observeExitLocked(o, "neutral-pacing", neutralPacingFact{phase, lane, "missed-slot"})
			o.mu.Unlock()
			n.mu.Unlock()
			return 0, "neutral-pacing"
		}
		if n.startNS == 0 {
			n.startNS = now
		}
		n.lastNS = now
		firstVideo := video && n.video == 0
		if video {
			n.video++
			n.videoBytes += len(f.payload)
		} else {
			n.audio++
		}
		o.sendDone = make(chan struct{})
		o.sendEntered = true
		o.mu.Unlock()
		n.mu.Unlock()
		f.sdkTimestamp = int64(due / 1_000_000)
		code, returned := invokeSDK(func() int { return call(f) })
		lost := o.finishSend(&o.sendSlot)
		accepted := returned && !lost && ((!video && code == 0) || (video && (code == 1 || (firstVideo && code == 0))))
		if !accepted {
			n.mu.Lock()
			o.firstStop.finish("neutral", "neutral-send")
			n.failed = true
			n.mu.Unlock()
			return code, "neutral-send"
		}
		return code, ""
	}
}

func (n *neutralAuthority) start(o *preparedNativeConnection, calls sdkCalls) {
	n.mu.Lock()
	n.owner = o
	n.mu.Unlock()
	go func() {
		defer close(n.done)
		reason := n.emit(o, calls)
		n.mu.Lock()
		handed := n.handedOff
		o.firstStop.settleNeutral(!handed)
		n.mu.Unlock()
		if !handed {
			o.requestStop(reason)
		}
	}()
}

func (n *neutralAuthority) wait(o *preparedNativeConnection, due uint64) string {
	if n.waitUntil != nil {
		if !n.waitUntil(due) {
			return "wait-ended"
		}
		return ""
	}
	now, valid := n.sample()
	if !valid {
		return "clock"
	}
	if now >= due {
		return ""
	}
	timer := time.NewTimer(time.Duration(due - now))
	defer timer.Stop()
	select {
	case <-n.stop:
		return "wait-cancelled"
	case <-o.stopping:
		return "wait-owner-stop"
	case <-timer.C:
		return ""
	}
}

func (n *neutralAuthority) validVideo(f frame) bool {
	if n.raw != nil {
		return n.video < rawFPS*int(openingPreparationLimit/time.Second) && f.color == n.raw && len(f.payload) == n.raw.bytes()
	}
	return n.video < 120 && len(f.payload) <= 1024 && n.videoBytes+len(f.payload) <= 8192
}

func (n *neutralAuthority) end(start uint64) uint64 {
	if n.cutoff != 0 {
		return n.cutoff
	}
	return start + neutralLimit
}

func (n *neutralAuthority) emit(o *preparedNativeConnection, calls sdkCalls) (reason neutralStop) {
	if o.firstStop != nil {
		defer func() { n.observeExit(o, reason) }()
	}
	warm, steady, offsets, pcm, fps := n.neutralMedia()
	if fps == 0 {
		return "neutral-admission"
	}
	start, valid := n.sample()
	if !valid {
		return n.pacingExit(o, "warmup", "none", "clock")
	}
	silence := frame{kind: 'A', payload: pcm}
	black := frame{kind: 'N', key: true, payload: warm, color: n.raw}
	end := n.end(start)
	code, reason := n.send(o, black, calls.video, start, end, "warmup", "video")
	if reason != "" {
		return reason
	}
	videoAccepted := code == 1
	n.mu.Lock()
	start = n.startNS
	n.mu.Unlock()
	// A slow initial SDK call must not turn five silence blocks into a
	// burst. Keep the same absolute readiness deadline for the whole warmup.
	warmupEnd := start + 60_000_000
	if n.raw != nil {
		warmupEnd = end
	}
	nextAudioDue := start
	for i := uint64(0); i < 5; i++ {
		if failure := n.wait(o, nextAudioDue); failure != "" {
			return n.pacingExit(o, "warmup", "audio", failure)
		}
		if _, reason = n.send(o, silence, calls.audio, nextAudioDue, warmupEnd, "warmup", "audio"); reason != "" {
			return reason
		}
		if n.raw != nil {
			n.mu.Lock()
			nextAudioDue = n.lastNS
			n.mu.Unlock()
		}
		nextAudioDue += neutralPCMPeriod
	}
	nextVideoDue := start
	if !videoAccepted {
		due := start + uint64(time.Second)/fps
		if failure := n.wait(o, due); failure != "" {
			return n.pacingExit(o, "warmup", "video", failure)
		}
		if code, reason = n.send(o, black, calls.video, due, warmupEnd, "warmup", "video"); reason != "" || code != 1 {
			if reason == "" {
				return "neutral-send"
			}
			return reason
		}
		if n.raw != nil {
			n.mu.Lock()
			nextVideoDue = n.lastNS + uint64(time.Second)/fps
			n.mu.Unlock()
		}
	}
	if failure := n.wait(o, start+60_000_000); failure != "" {
		return n.pacingExit(o, "warmup", "none", failure)
	}
	readinessTime := func() (uint64, bool) {
		now, valid := n.sample()
		return now, valid && now >= start && now < end
	}
	now, valid := readinessTime()
	if !valid {
		return "neutral-readiness"
	}
	callback := time.NewTimer(time.Duration(end - now))
	defer callback.Stop()
	select {
	case <-o.ready:
	case <-o.stopping:
		return "neutral-admission"
	case <-n.stop:
		return "neutral-admission"
	case <-callback.C:
		return "neutral-readiness"
	}
	now, valid = readinessTime()
	if !valid {
		return "neutral-readiness"
	}
	n.mu.Lock()
	n.qualified = true
	n.mu.Unlock()
	// Keep the original grid. Encoded fixtures still require IDR order.
	videoSlot := (now-start)*fps/uint64(time.Second) + 1
	audioSlot := (now-start)/neutralPCMPeriod + 1
	if n.raw != nil {
		// Leave a full period after each actual warmup send. A retry can
		// land less than a millisecond before the next video grid slot.
		second := uint64(time.Second)
		videoSlot = max(videoSlot, ((nextVideoDue-start)*fps+second-1)/second)
		audioSlot = max(audioSlot, (nextAudioDue-start+neutralPCMPeriod-1)/neutralPCMPeriod)
	}
	for index := 0; ; {
		videoDue := start + videoSlot*uint64(time.Second)/fps
		audioDue := start + audioSlot*neutralPCMPeriod
		due := min(videoDue, audioDue)
		lane := "audio"
		if videoDue <= audioDue {
			lane = "video"
		}
		if due >= end {
			return n.pacingExit(o, "steady", lane, "grid-end")
		}
		if failure := n.wait(o, due); failure != "" {
			return n.pacingExit(o, "steady", lane, failure)
		}
		if lane == "video" {
			frame := frame{kind: 'N', key: index == 0, payload: steady[offsets[index]:offsets[index+1]], color: n.raw}
			code, reason := n.send(o, frame, calls.video, due, end, "steady", lane)
			videoSlot++
			if reason == skippedNeutralSlot {
				continue
			}
			if reason != "" || code != 1 {
				if reason == "" {
					return "neutral-send"
				}
				return reason
			}
			index = (index + 1) % (len(offsets) - 1)
		} else {
			if _, reason := n.send(o, silence, calls.audio, due, end, "steady", lane); reason != "" && reason != skippedNeutralSlot {
				return reason
			}
			audioSlot++
		}
	}
}

// Stop admission first, then let the exact entered call finish. Source
// Issue is separately checked against its original post-Ready cutoff.
func (n *neutralAuthority) handoff(expiry string) bool {
	cutoff, err := strconv.ParseUint(expiry, 10, 64)
	var now uint64
	var valid bool
	for {
		now, valid = n.sample()
		if n.mu.TryLock() {
			break
		}
		n.mu.Lock()
		n.mu.Unlock()
	}
	if err != nil || !valid || cutoff <= now || n.startNS == 0 || now < n.lastNS ||
		now >= n.end(n.startNS) || n.stopped || n.handedOff || n.failed || !n.qualified || !n.pipeLive() {
		n.mu.Unlock()
		return false
	}
	n.handedOff = true
	neutralEnd := n.end(n.startNS)
	close(n.stop)
	n.mu.Unlock()
	timer := time.NewTimer(time.Duration(min(cutoff, neutralEnd) - now))
	defer timer.Stop()
	select {
	case <-n.done:
		now, valid = n.sample()
		n.mu.Lock()
		failed := n.failed
		n.mu.Unlock()
		return valid && now < cutoff && now < neutralEnd && !failed && n.pipeLive() && n.owner.available()
	case <-timer.C:
		return false
	}
}

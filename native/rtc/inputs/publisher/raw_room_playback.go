package main

import (
	"context"
	"io"
	"math"
	"os"
	"strconv"
	"time"
)

type rawRoomPlayback struct {
	ctx             context.Context
	cancel          context.CancelFunc
	commands        chan command
	pictureExpired  bool // guarded by peer.mu until the next picture is dispatched
	pendingControls int  // guarded by peer.mu, includes an active command
	pictures        chan func()
	wake            chan struct{}
	done            chan struct{}
	started         bool      // guarded by peer.mu
	closed          bool      // published by done
	lastID          int       // guarded by peer.mu
	terminal        bool      // guarded by peer.mu
	wait            *roomWait // guarded by peer.mu
	cursorID        int       // worker-owned
	source          *rawMedia
	plan            rawVideoPlan
	prepare         func(context.Context, context.Context, *os.File, rawVideoPlan, *rawRecovery) (*rawMedia, error)
}

func newRawRoomPlayback(parent context.Context, source *rawMedia, plan rawVideoPlan) *rawRoomPlayback {
	ctx, cancel := context.WithCancel(parent)
	return &rawRoomPlayback{ctx: ctx, cancel: cancel, commands: make(chan command, 1), wake: make(chan struct{}, 1),
		done: make(chan struct{}), source: source, plan: plan, prepare: prepareRawMedia}
}

func (p *peer) cancelRawPlayback() {
	if p.roomPlayback != nil {
		p.roomPlayback.cancel()
	}
	if p.raw != nil {
		p.raw.cancel()
	}
}

func (p *peer) closeRawPlayback(ctx context.Context) bool {
	p.cancelRawPlayback()
	rawClosed := p.raw == nil || p.raw.close(ctx)
	r := p.roomPlayback
	if r == nil {
		return rawClosed
	}
	p.mu.Lock()
	started := r.started
	p.mu.Unlock()
	if !started {
		return rawClosed
	}
	select {
	case <-r.done:
		return rawClosed && r.closed
	case <-ctx.Done():
		return false
	}
}

// The command loop already verified the domain, incarnation, permit and generation.
func (p *peer) queueRoomControl(cmd command) {
	r := p.roomPlayback
	if r == nil || r.terminal || !p.released || p.retired || p.native == nil || !p.native.settled ||
		p.native.stopping || cmd.ID <= r.lastID {
		p.reply(cmd, "control-refused", message{"op": cmd.Op})
		return
	}
	now, valid := p.roomControlNow(r)
	if !valid {
		p.reply(cmd, "control-refused", message{"op": cmd.Op})
		return
	}
	cmd.receivedNS = now
	r.lastID = cmd.ID
	select {
	case r.commands <- cmd:
		r.pendingControls++
		select {
		case r.wake <- struct{}{}:
		default:
		}
	default:
		p.reply(cmd, "control-refused", message{"op": cmd.Op})
	}
}

func expiryRemaining(cmd command, now uint64) uint64 {
	expiry, err := strconv.ParseUint(cmd.ExpiryNS, 10, 64)
	if err != nil || now >= expiry {
		return 0
	}
	return expiry - now
}

// The caller holds p.mu and must recheck after any decoder wait.
func (p *peer) roomControlNow(r *rawRoomPlayback) (uint64, bool) {
	now, valid := p.openingNow()
	return now, valid && !p.retired && !p.native.stopping && r.ctx.Err() == nil
}

type rawRoomCursor struct {
	media     *rawMedia
	id        int
	index     int
	next      frame
	submitted counts
	buffer    *roomBuffer
	pts       int64
}

func (c *rawRoomCursor) peek() bool {
	if c.next.kind != 0 {
		return true
	}
	f, ok := c.media.next(c.index + 1)
	if ok {
		c.index++
	}
	c.next = f
	return ok
}

func (c *rawRoomCursor) take() (frame, bool) {
	ok := c.peek()
	f := c.next
	c.next = frame{}
	return f, ok
}

// The Room clock owns controls and decoder transitions. Buffered playback
// delegates picture reads and submissions to a single video worker.
func (p *peer) playRawRoom(at uint64, origin int64) {
	r := p.roomPlayback
	p.mu.Lock()
	if p.retired || r.ctx.Err() != nil {
		p.mu.Unlock()
		return
	}
	r.started = true
	p.mu.Unlock()

	cursor := rawRoomCursor{media: r.source, id: p.native.opening.ID, pts: origin}
	if p.native.calls.pcmState != nil && cursor.media.authoredPacing {
		r.pictures = make(chan func(), 1)
		go r.runPictures()
	}
	var prepared *rawMedia
	preparationClosed := true
	defer func() {
		p.endRoomWait()
		if r.pictures != nil {
			close(r.pictures)
			if b := cursor.buffer; b != nil && b.flight != nil {
				<-b.flight.done
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), decoderCloseLimit)
		defer cancel()
		if prepared != nil {
			prepared.cancel()
		}
		currentClosed := cursor.media.close(ctx)
		r.closed = (prepared == nil || prepared.close(ctx)) && currentClosed && preparationClosed
		close(r.done)
	}()
	var lastDue uint64
	playing := true
	for {
		if playing {
			r.cursorID = cursor.id
			cursor.media.wake = r.wake
			cursor.media.interrupted = false
			interrupted := false
			var drained bool
			if p.native.calls.pcmState != nil && cursor.media.authoredPacing {
				if cursor.buffer == nil {
					cursor.buffer = newRoomBuffer(cursor.media)
				}
				drained, interrupted = p.playBuffered(&cursor, &at, origin, &lastDue)
			} else {
				drained = p.paceMedia(func(_ int) (frame, bool) {
					if len(r.commands) != 0 {
						// The last SDK call may have returned with a command
						// waiting. Inspect the cursor before yielding to it.
						if !cursor.peek() {
							return frame{}, false
						}
						if cursor.next.kind != 'E' {
							interrupted = true
							return frame{}, false
						}
						// Leave the command queued for the clean terminal
						// fence to refuse before publishing completion.
					}
					return cursor.take()
				}, nil, cursor.media, at, origin, &cursor.submitted, func(f frame, due uint64) {
					lastDue = due
					// The shared epoch may have moved since the last control.
					at = due - uint64(max(0, f.pts-origin))*1000
					cursor.pts = cursor.media.confirmedPosition(cursor.pts, f)
				}, func(f frame) {
					cursor.next = f
					interrupted = true
				})
			}
			if drained {
				// Clean decoder EOF can precede the end of the final
				// sample or held picture. Controls still wake this wait.
				end := max(cursor.media.acceptedAudioEnd, cursor.media.videoEndPTS)
				deadline, ok := (sourceEpoch{origin, at}).deadlineAt(end)
				drained = ok && p.waitRoomTail(r, deadline)
				if drained {
					cursor.pts = max(cursor.pts, end)
				} else if len(r.commands) > 0 && r.ctx.Err() == nil {
					cursor.next = frame{kind: 'E', pts: end}
					interrupted = true
				}
			}
			if !interrupted && !cursor.media.interrupted {
				p.finishRoomPlayback(r, &cursor, drained, cursorFailure(cursor.media))
				return
			}
		}

		var cmd command
		select {
		case <-r.ctx.Done():
			p.finishRoomPlayback(r, &cursor, false, "pacer-or-sender")
			return
		case <-p.native.owner.stopping:
			p.finishRoomPlayback(r, &cursor, false, "pacer-or-sender")
			return
		case cmd = <-r.commands:
		}

		// Pair draining the wake with the enqueue under the same lock.
		p.mu.Lock()
		if len(r.commands) == 0 {
			select {
			case <-r.wake:
			default:
			}
		}
		p.mu.Unlock()
		// Keep the covering picture mapped to its requested position until it
		// has sent. Otherwise the retained next record is the resume position.
		position := cursor.next.pts
		if cursor.next.kind == 0 {
			position = cursor.pts
		} else if cursor.index == 1 && cursor.media.position != nil {
			position = cursor.media.position.PTS
		} else if cmd.receivedNS != 0 {
			// The next record may be far beyond the pause instant. Freeze
			// the elapsed gap, keeping already submitted sound committed.
			position = cursor.controlPosition(position, origin, at, cmd.receivedNS, playing)
		}

		p.mu.Lock()
		now, valid := p.roomControlNow(r)
		p.mu.Unlock()
		if !valid {
			p.finishRoomPlayback(r, &cursor, false, "pacer-or-sender")
			return
		}
		remaining := expiryRemaining(cmd, now)
		applied := remaining > 0
		if applied && cmd.Op == "seek" {
			applied = false
			if cmd.PTS != nil && cmd.Sample != nil {
				requested, exact := pcmPTS(*cmd.Sample)
				if exact && *cmd.Sample >= 0 && requested == *cmd.PTS {
					var target *rawRecovery
					if requested > 0 {
						target = &rawRecovery{PTS: requested, Sample: *cmd.Sample}
					}
					ctx, cancel := context.WithTimeout(r.ctx, seekPreparationBudget(remaining))
					replacement, err := r.prepare(r.ctx, ctx, r.source.source, r.plan, target)
					applied = err == nil && preparationCurrent(ctx)
					cancel()
					if err != nil && err != invalidRaw {
						preparationClosed = false
						p.mu.Lock()
						if _, current := p.roomControlNow(r); current {
							p.reply(cmd, "control-failed", message{"op": cmd.Op, "reason": "decoder-close-unconfirmed"})
						}
						p.mu.Unlock()
						p.finishRoomPlayback(r, &cursor, false, "seek")
						return
					}
					prepared = replacement
				}
			}
		}

		p.mu.Lock()
		now, valid = p.roomControlNow(r)
		applied = applied && valid && expiryRemaining(cmd, now) > 0
		// Stage a replacement before touching the outgoing audio. If it
		// cannot commit, the old queue and its stall deadline remain valid.
		if b := cursor.buffer; b != nil && valid && b.initialized {
			clearQueue := applied && (cmd.Op == "pause" || prepared != nil && expiryRemaining(cmd, now) > uint64(decoderCloseLimit))
			p.mu.Unlock()
			observed := b.observe(p, cursor.media, clearQueue && b.pending > 0)
			if observed && clearQueue {
				// Stop the mixer first. A late video return belongs to this cursor.
				observed = p.waitPicture(&cursor, &lastDue, cmd, now)
			}
			if observed && clearQueue && prepared != nil {
				observed = b.fenceSeek(p, cursor.media, cmd)
			}
			p.mu.Lock()
			now, valid = p.roomControlNow(r)
			if !observed || clearQueue && (!valid || expiryRemaining(cmd, now) == 0 || prepared != nil && expiryRemaining(cmd, now) <= uint64(decoderCloseLimit)) {
				if valid {
					p.reply(cmd, "control-failed", message{"op": cmd.Op, "reason": "pcm-unconfirmed"})
				}
				p.mu.Unlock()
				p.finishRoomPlayback(r, &cursor, false, "pacer-or-sender")
				return
			}
			if playing {
				v := b.videoPTS(cursor.media, origin)
				head := min(v, b.audioPTS(cursor.media, origin))
				if head == math.MaxInt64 {
					head = max(cursor.media.videoEndPTS, cursor.media.acceptedAudioEnd)
				}
				position = max(min(v, cursor.media.acceptedAudioEnd), cursor.controlPosition(head, origin, at, cmd.receivedNS, true))
			}
		}
		if prepared != nil {
			// An expired request can still discard the candidate and keep the
			// predecessor. Once predecessor cleanup starts, a timeout is a
			// terminal failure: neither decoder may send until it is resolved.
			cleanup := prepared
			applied = applied && expiryRemaining(cmd, now) > uint64(decoderCloseLimit)
			if applied {
				cleanup = cursor.media
			}
			p.mu.Unlock()
			ctx, cancel := context.WithTimeout(context.Background(), decoderCloseLimit)
			decoderClosed := cleanup.close(ctx)
			cancel()
			p.mu.Lock()
			now, valid = p.roomControlNow(r)
			if !decoderClosed {
				if valid {
					p.reply(cmd, "control-failed", message{"op": cmd.Op, "reason": "decoder-close-unconfirmed"})
				}
				p.mu.Unlock()
				p.finishRoomPlayback(r, &cursor, false, "seek")
				return
			}
			replacement := prepared
			prepared = nil
			if applied {
				position = *cmd.PTS
				if !valid || expiryRemaining(cmd, now) == 0 {
					// Keep the old cursor ID for failure and retain both handles.
					prepared = replacement
					if valid {
						p.reply(cmd, "control-failed", message{"op": cmd.Op, "reason": "seek-expired"})
					}
					p.mu.Unlock()
					p.finishRoomPlayback(r, &cursor, false, "seek")
					return
				}
				// Finish counts actual submissions on this publication across seeks.
				cursor = rawRoomCursor{media: replacement, id: cmd.ID, pts: position, submitted: cursor.submitted}
			}
		}
		if !valid {
			p.mu.Unlock()
			p.finishRoomPlayback(r, &cursor, false, "pacer-or-sender")
			return
		}
		if p.stallExpired(now) {
			p.mu.Unlock()
			return
		}
		r.pendingControls--
		if applied {
			r.clearWait()
			switch cmd.Op {
			case "pause":
				playing = false
			case "resume":
				playing = true
				if cursor.buffer != nil {
					cursor.buffer.restart = true
					// Continue from the first unplayed sample. An outstanding
					// picture may have left expired intervals ahead of the cursor.
					position = max(position, cursor.media.acceptedAudioEnd)
				}
			}
			fields := message{"op": cmd.Op, "playing": playing, "pts": position,
				"cursorId": cursor.id, "atNs": strconv.FormatUint(now, 10)}
			if cmd.Op == "seek" {
				fields["sample"] = *cmd.Sample
			}
			if p.reply(cmd, "controlled", fields) != nil {
				p.closeRoomReplies()
				p.mu.Unlock()
				return
			}
			if cmd.Op == "pause" || cmd.Op == "resume" {
				// Finish must cover the position acknowledged for this cursor.
				cursor.pts = max(cursor.pts, position)
			}
		} else {
			fields := message{"op": cmd.Op}
			if cmd.Op == "seek" {
				// Sending stopped during preparation. Resume display time on the
				// retained cursor rather than counting the wait as playback.
				fields["cursorId"], fields["pts"] = cursor.id, position
				fields["playing"], fields["atNs"] = playing, strconv.FormatUint(now, 10)
			}
			// A refused control cannot renew an existing stall budget.
			if r.wait != nil && now >= r.wait.due {
				r.wait.retained = true
				fields["holding"] = r.wait.holding
			} else {
				r.clearWait()
			}
			p.reply(cmd, "control-refused", fields)
		}
		p.mu.Unlock()

		if r.ctx.Err() != nil {
			return
		}
		if !applied && cursor.buffer != nil {
			// The outgoing PCM and its original deadlines survived refusal.
			continue
		}
		// The raw PTS stays authored, while the SDK clock keeps advancing across
		// a pause or seek, including when the source moves backward.
		at = now
		if p.native.calls.pcmState == nil {
			at = max(now, (lastDue/1_000_000+1)*1_000_000)
		}
		origin = position
	}
}

func (p *peer) waitRoomTail(r *rawRoomPlayback, deadline uint64) bool {
	p.endRoomWait()
	p.mu.Lock()
	now, valid := p.roomControlNow(r)
	p.mu.Unlock()
	if !valid || now >= deadline {
		return valid
	}
	timer := time.NewTimer(time.Duration(deadline - now))
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-r.wake:
	case <-r.ctx.Done():
	case <-p.native.owner.stopping:
	}
	return false
}

func cursorFailure(media *rawMedia) string {
	if media.failure != nil {
		return "decoder"
	}
	return "pacer-or-sender"
}

// One room worker owns the cursor and orders its final SDK return, control
// replies and terminal receipt. The peer lock orders that commit with Retire.
// The owner lock protects the clean commit against an asynchronous stop.
func (p *peer) finishRoomPlayback(r *rawRoomPlayback, cursor *rawRoomCursor, drained bool, reason string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now, clockOK := p.openingNow()
	n := p.native
	if p.retired || r.terminal || !n.settled || p.outcome != "sent" ||
		!n.videoAccepted || !n.audioAccepted || n.inFlight || p.control == nil {
		return
	}
	owner := n.owner
	owner.mu.Lock()
	if !p.neutral.pipeLive() {
		owner.mu.Unlock()
		return
	}
	media := cursor.media
	clean := drained && !n.pictureInFlight && clockOK && media.video.eof && media.audio.eof && media.ctx.Err() == nil &&
		!n.stopping && owner.prepared && owner.stopErr == nil
	r.terminal = true
	owner.mu.Unlock()

	outcome := "failed"
	if clean {
		outcome, reason = "finished", "clean-eof"
		// A command queued after the last frame and before the terminal
		// commit did not change the cursor. Settle it before reporting EOF.
		select {
		case cmd := <-r.commands:
			if p.reply(cmd, "control-refused", message{"op": cmd.Op}) != nil {
				p.closeRoomReplies()
				return
			}
		default:
		}
	}
	fields := message{"outcome": outcome, "reason": reason, "cursorId": cursor.id, "pts": cursor.pts}
	if clockOK {
		fields["atNs"] = strconv.FormatUint(now, 10)
	}
	if clean {
		fields["videoFrames"], fields["audioBlocks"] = cursor.submitted.video, cursor.submitted.audio
		fields["audioSamples"] = cursor.submitted.samples
		if tail := media.audio.partial; tail != nil {
			fields["pcmRemainder"] = message{"sample": tail.sample, "samples": tail.count, "sha256": tail.hash}
		}
	}
	// Use the ordered FD6 stream, never the droppable diagnostic queue. A
	// broken transport is observable as loss and never substitutes a receipt.
	if p.reply(n.opening, "playback-terminal", fields) != nil {
		p.closeRoomReplies()
	}
}

func (p *peer) closeRoomReplies() {
	if pipe, ok := p.control.(io.Closer); ok {
		_ = pipe.Close()
	}
}

// A busy runtime can deliver a decoder result before the timer callback.
func preparationCurrent(ctx context.Context) bool {
	deadline, ok := ctx.Deadline()
	return ok && ctx.Err() == nil && time.Now().Before(deadline)
}

// Keep a second for closing a decoder even if the command waited in the queue.
// The owner also leaves a second for delivery of a normal eight-second Seek.
func seekPreparationBudget(remainingNS uint64) time.Duration {
	const limit = 6 * time.Second
	return time.Duration(min(remainingNS, uint64(limit+decoderCloseLimit))) - decoderCloseLimit
}

// Transport padding consumes a send slot but never extends Room progress.
func pcmSourceEndPTS(f frame) (int64, bool) {
	if f.kind != 'A' || f.padding < 0 || f.padding >= nativeSamples {
		return 0, false
	}
	return pcmPTS(f.aux + int64(nativeSamples-f.padding))
}

func (c *rawRoomCursor) controlPosition(next, origin int64, epoch, arrival uint64, playing bool) int64 {
	if !playing {
		return origin
	}
	elapsed := int64((max(arrival, epoch) - epoch) / 1000)
	return min(next, max(c.pts, origin+elapsed))
}

// Only the room worker advances the cursor. A timer takes a snapshot so
// it can interrupt a blocked decoder or SDK call without touching either.
const roomDisplayDelayNS = uint64(40 * time.Millisecond)
const roomStallNS = uint64(8 * time.Second)

type roomWait struct {
	due      uint64
	cursorID int
	position int64
	timer    *time.Timer
	holding  bool
	retained bool
}

// All changes to the pending wait are serialized with Retire by peer.mu.
func (r *rawRoomPlayback) clearWait() {
	if r.wait != nil {
		r.wait.timer.Stop()
		r.wait = nil
	}
}

func (p *peer) displayClock(w *roomWait, holding bool, pts int64, at uint64) {
	if p.reply(p.native.opening, "playback-clock", message{"cursorId": w.cursorID,
		"holding": holding, "pts": pts, "atNs": strconv.FormatUint(at, 10)}) != nil {
		p.closeRoomReplies()
	}
}

func (p *peer) stallExpired(now uint64) bool {
	r := p.roomPlayback
	if !r.overdue(now) {
		return false
	}
	w := r.wait
	r.clearWait()
	if !p.retired && !r.terminal && r.ctx.Err() == nil && !p.native.stopping {
		r.terminal = true
		if p.reply(p.native.opening, "playback-terminal", message{"outcome": "failed",
			"reason": "pacer-or-sender", "cursorId": w.cursorID, "pts": w.position,
			"atNs": strconv.FormatUint(now, 10)}) != nil {
			p.closeRoomReplies()
		}
		p.stopNative("room-stall")
	}
	return true
}

func (p *peer) watchRoom(due uint64, position int64) bool {
	r := p.roomPlayback
	p.mu.Lock()
	defer p.mu.Unlock()
	if r.terminal || p.retired || r.ctx.Err() != nil {
		return false
	}
	if p.outcome != "sent" {
		return true
	}
	if r.wait != nil && (r.wait.due == due || r.wait.retained) {
		return !p.stallExpired(p.lastNS)
	}
	now, valid := p.roomControlNow(r)
	if !valid || p.stallExpired(now) {
		return false
	}
	// A newly decoded head can establish a real gap in the source.
	if w := r.wait; w != nil && w.holding {
		p.displayClock(w, false, max(position, w.position), now)
	}
	r.clearWait()
	w := &roomWait{due: due, cursorID: r.cursorID, position: position}
	r.wait = w
	var tick func()
	tick = func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if r.wait != w {
			return
		}
		now, valid := p.roomControlNow(r)
		if r.wait != w || r.terminal || p.retired || r.ctx.Err() != nil {
			return
		}
		if !valid {
			p.stopNative("room-clock")
			return
		}
		if p.stallExpired(now) {
			return
		}
		if !w.holding {
			w.holding = true
			p.displayClock(w, true, w.position, now)
		}
		w.timer = time.AfterFunc(time.Duration(w.due+roomStallNS-now), tick)
	}
	// Never signal ordinary per-frame scheduling jitter as buffering.
	displayDelay := roomDisplayDelayNS
	if p.native != nil && p.native.calls.pcmState != nil {
		// A healthy mixer can consume five blocks between observations.
		displayDelay += refillNS
	}
	w.timer = time.AfterFunc(time.Duration(max(due+displayDelay, p.lastNS)-p.lastNS), tick)
	return !p.stallExpired(p.lastNS)
}

func (p *peer) endRoomWait() {
	p.mu.Lock()
	p.roomPlayback.clearWait()
	p.mu.Unlock()
}

// An accepted PCM block may straddle an unsent picture. Keep its
// samples committed without moving Continue past that picture.
func (m *rawMedia) confirmedPosition(previous int64, f frame) int64 {
	pos := max(f.pts, m.acceptedAudioEnd)
	if pts, known := m.pictureHead(); known {
		pos = min(pos, pts)
	}
	return max(previous, pos)
}

// Settle a successful send before releasing peer.mu. A timer running a
// moment later cannot turn an on-time acceptance into an interruption.
func (p *peer) roomAdvanced(f frame, due, anchor, completed uint64) {
	r := p.roomPlayback
	if r == nil || r.wait == nil {
		return
	}
	w := r.wait
	r.clearWait()
	if w.holding || due != w.due || anchor != due {
		pts := f.pts
		if end, ok := pcmSourceEndPTS(f); ok && anchor != due {
			pts = min(end, pts+int64((completed-anchor)/1000))
		}
		p.displayClock(w, false, max(w.position, pts), completed)
	}
}

// A PCM block occupies its slot starting at admission. On a slow return,
// wait only for the unspent part of that slot. Never schedule the next
// block before this one entered, or drain a backlog of expired blocks.
func (f frame) roomAnchor(due, admitted, completed uint64) uint64 {
	if !f.shiftAfterSend(due, completed) {
		// Allow up to 2 ms timer jitter within a 10 ms PCM slot.
		// A later entry must not squeeze the next block into a burst.
		if f.kind == 'A' && admitted-due > uint64(2*time.Millisecond) {
			return admitted
		}
		return due
	}
	if f.kind == 'A' && f.paceEnd > due && completed >= f.paceEnd {
		return max(admitted, completed-(f.paceEnd-due))
	}
	return completed
}

func (f frame) shiftAfterSend(due, completed uint64) bool {
	return completed >= f.paceEnd || completed-due >= roomDisplayDelayNS
}

func (r *rawRoomPlayback) overdue(now uint64) bool {
	return r != nil && r.wait != nil && now >= r.wait.due && now-r.wait.due >= roomStallNS
}

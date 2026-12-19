package main

import (
	"context"
	"io"
	"os"
	"strconv"
	"time"
)

type rawRoomPlayback struct {
	ctx      context.Context
	cancel   context.CancelFunc
	commands chan command
	done     chan struct{}
	started  bool // guarded by peer.mu
	closed   bool // published by done
	lastID   int  // guarded by peer.mu
	terminal bool // guarded by peer.mu
	source   *rawMedia
	plan     rawVideoPlan
	prepare  func(context.Context, context.Context, *os.File, rawVideoPlan, *rawRecovery) (*rawMedia, error)
}

func newRawRoomPlayback(parent context.Context, source *rawMedia, plan rawVideoPlan) *rawRoomPlayback {
	ctx, cancel := context.WithCancel(parent)
	return &rawRoomPlayback{ctx: ctx, cancel: cancel, commands: make(chan command, 1),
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
	pts       int64
}

func (c *rawRoomCursor) peek() bool {
	if c.next.kind != 0 {
		return true
	}
	c.index++
	f, ok := c.media.next(c.index)
	c.next = f
	return ok
}

func (c *rawRoomCursor) take() (frame, bool) {
	ok := c.peek()
	f := c.next
	c.next = frame{}
	return f, ok
}

// One worker owns every source write and decoder transition. Controls enter
// between admitted sends, including after any synchronous SDK call in flight.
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
	var prepared *rawMedia
	preparationClosed := true
	defer func() {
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
			interrupted := false
			drained := p.paceMedia(func(_ int) (frame, bool) {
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
				pos := f.pts
				if end, ok := pcmSourceEndPTS(f); ok {
					pos = end
				}
				cursor.pts = max(cursor.pts, pos)
			}, func(f frame) {
				cursor.next = f
				interrupted = true
			})
			if !interrupted {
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

		if !cursor.peek() {
			p.finishRoomPlayback(r, &cursor, false, cursorFailure(cursor.media))
			return
		}
		// Keep the covering picture mapped to its requested position until it
		// has sent. Otherwise the retained next record is the resume position.
		position := cursor.next.pts
		if cursor.index == 1 && cursor.media.position != nil {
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
		if applied {
			switch cmd.Op {
			case "pause":
				playing = false
			case "resume":
				playing = true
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
			p.reply(cmd, "control-refused", fields)
		}
		p.mu.Unlock()

		if r.ctx.Err() != nil {
			return
		}
		// The raw PTS stays authored, while the SDK clock keeps advancing across
		// a pause or seek, including when the source moves backward.
		at = max(now, (lastDue/1_000_000+1)*1_000_000)
		origin = position
	}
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
	clean := drained && clockOK && media.video.eof && media.audio.eof && media.ctx.Err() == nil &&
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

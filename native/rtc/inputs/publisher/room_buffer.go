package main

import (
	"context"
	"math"
	"time"
)

// The SDK consumes on its own thread. Its sent count is a source cursor
// only after subtracting the opening silence and earlier generations.
type pcmState struct {
	sent, dropped uint32
	queued        int
}

// Hold exactly the same connection lifetime reservation as a media call.
// Never block the command loop or stall watchdog on a native query.
func (p *peer) readPCM() (pcmState, bool) {
	owner := p.native.owner
	if !owner.reserveSend(&owner.sendSlot) {
		return pcmState{}, false
	}
	defer owner.finishSend(&owner.sendSlot)
	owner.mu.Lock()
	entered := owner.enterSendLocked(&owner.sendSlot)
	owner.mu.Unlock()
	if !entered {
		return pcmState{}, false
	}
	state, ok := p.native.calls.pcmState()
	return state, ok && state.queued >= 0 && owner.available()
}

// File input replaces the realtime callbacks in Agora's send_recv_yuv_pcm.
// Each worker owns its own staged frames, reader and SDK call. Only commands,
// cancellation and the end of a cursor join the two tracks.
func (p *peer) playIndependent(c *rawRoomCursor, epoch sourceEpoch) (bool, bool) {
	r, m := p.roomPlayback, c.media
	// Count only at cursor boundaries. The two FIFO loops never consult
	// SDK consumption, queue depth or the other track's position.
	if !p.watchPCM(c.pts) {
		return false, false
	}
	before, ok := p.readPCM()
	p.endRoomWait()
	if !ok {
		return false, false
	}
	initialBlocks := c.submitted.audio
	c.next = frame{}
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	results := make(chan bool, 2)
	go func() { results <- p.sendFIFO(ctx, c, epoch, &m.video, &m.staged[0], &m.nextVideo) }()
	go func() { results <- p.sendFIFO(ctx, c, epoch, &m.audio, &m.staged[1], &m.nextAudio) }()
	failed := false
	remaining := 2
	for remaining > 0 {
		select {
		case ok := <-results:
			remaining--
			if ok {
				continue
			}
			failed = true
		case <-r.wake:
		case <-p.native.owner.stopping:
		case <-ctx.Done():
		}
		cancel()
		for ; remaining > 0; remaining-- {
			if !<-results {
				failed = true
			}
		}
		break
	}
	if m.video.eof && m.video.err != nil {
		m.failure = m.video.err
	}
	if m.audio.eof && m.audio.err != nil {
		m.failure = m.audio.err
	}
	if failed || m.failure != nil || r.ctx.Err() != nil {
		return false, false
	}
	if !p.finishFIFOAudio(before, c.submitted.audio-initialBlocks, c.pts) {
		return false, false
	}
	c.pts = max(c.pts, m.acceptedAudioEnd)
	// Let the Room's controlPosition preserve elapsed authored silence,
	// bounded by the next unsent audio block. Do not replay an elapsed gap.
	if len(r.commands) > 0 {
		if m.staged[1].kind == 'A' {
			c.next = m.staged[1]
		} else if m.audio.eof {
			c.next = frame{kind: 'E', pts: max(m.videoEndPTS, c.pts)}
		}
		return false, true
	}
	return m.video.eof && m.audio.eof, false
}

// Return true on clean EOF or a control wake. A failed worker always
// fails the cursor, even if a command was queued at the same time.
// Retain the head across a command. Late frames stay in source order. With
// timestamps of zero, the SDK supplies capture time as in the reference.
func (p *peer) sendFIFO(ctx context.Context, c *rawRoomCursor, epoch sourceEpoch, lane *rawLane, head, next *frame) bool {
	// Positioned playback can reach decoder EOF while staging the final picture.
	for head.kind != 0 || !lane.eof {
		if head.kind == 0 {
			*head, *next = *next, frame{}
		}
		if head.kind == 0 {
			if lane.readDeadline.IsZero() {
				lane.readDeadline = time.Now().Add(time.Duration(roomStallNS))
			}
			remaining := time.Until(lane.readDeadline)
			if remaining <= 0 {
				return false
			}
			select {
			case <-ctx.Done():
				return true
			case <-time.After(remaining):
				return false
			case f, ok := <-lane.frames:
				lane.readDeadline = time.Time{}
				if !ok {
					lane.eof = true
					return lane.err == nil
				}
				*head = f
			}
		}
		f := *head
		if f.kind == 'V' && (f.color == nil || *f.color != c.media.color) {
			return false
		}
		due, ok := epoch.deadlineAt(max(f.pts, epoch.firstDecodeUS))
		if !ok {
			return false
		}
		p.mu.Lock()
		now, valid := p.roomControlNow(p.roomPlayback)
		p.mu.Unlock()
		if !valid {
			return false
		}
		if due > now {
			timer := time.NewTimer(time.Duration(due - now))
			select {
			case <-ctx.Done():
				timer.Stop()
				return true
			case <-timer.C:
			}
		}
		result := p.submitFIFO(ctx, c, f, due)
		if result != paceSubmitted {
			return result == paceInterrupted
		}
		*head = frame{}
		if f.kind == 'A' {
			end, ok := pcmSourceEndPTS(f)
			if !ok {
				return false
			}
			c.media.acceptedAudioEnd = end
		}
	}
	return true
}

// Keep the existing interruption budget relative to the file deadline. A
// delayed read consumes part of that budget before the SDK call starts.
func (p *peer) submitFIFO(ctx context.Context, c *rawRoomCursor, f frame, due uint64) paceResult {
	p.mu.Lock()
	defer p.mu.Unlock()
	now, valid := p.roomControlNow(p.roomPlayback)
	if !valid {
		return paceStopped
	}
	if ctx.Err() != nil || p.roomPlayback.pendingControls > 0 {
		return paceInterrupted
	}
	f.paceEnd = math.MaxUint64
	f.sourceDueNS = due
	f.sdkTimestamp = 0
	// A stalled call cannot confirm its own PTS or progress on the other track.
	wait := &roomWait{due: due, position: c.pts, cursorID: c.id}
	if p.expireFIFO(wait, now) {
		return paceStopped
	}
	armed := true
	wait.timer = time.AfterFunc(time.Duration(roomStallNS-(max(now, due)-due)), func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if armed {
			if sample, valid := p.now(); valid {
				p.expireFIFO(wait, sample)
			}
		}
	})
	completed, result := p.submitNative(f, due, &now)
	armed = false
	wait.timer.Stop()
	if result == paceSubmitted {
		if p.expireFIFO(wait, completed) {
			return paceStopped
		}
		c.submitted.add(f)
	}
	return result
}

// A refused Seek keeps the source epoch. A new query starts its own wait.
func (p *peer) watchPCM(position int64) bool {
	p.mu.Lock()
	now, valid := p.roomControlNow(p.roomPlayback)
	p.mu.Unlock()
	return valid && p.watchRoom(now, position)
}

// PushAudioPcmData accepts a block before it is played. Do not acknowledge
// Pause, replace a cursor or signal EOF until this cursor has drained.
func (p *peer) finishFIFOAudio(before pcmState, blocks int, position int64) bool {
	if blocks == 0 {
		return true
	}
	if !p.watchPCM(position) {
		return false
	}
	defer p.endRoomWait()
	for {
		after, ok := p.readPCM()
		if !ok || after.dropped != before.dropped {
			return false
		}
		if int(after.sent-before.sent) >= before.queued+blocks && after.queued == 0 {
			return true
		}
		select {
		case <-p.roomPlayback.ctx.Done():
			return false
		case <-p.native.owner.stopping:
			return false
		case <-time.After(time.Second * nativeSamples / 48000):
		}
	}
}

// Called with peer.mu held. Transfer only an expired call to the Room's
// existing terminal path. The active sender never changes its media clock.
func (p *peer) expireFIFO(wait *roomWait, now uint64) bool {
	r := p.roomPlayback
	if r.terminal || r.ctx.Err() != nil {
		return true
	}
	if now < wait.due || now-wait.due < roomStallNS {
		return false
	}
	r.wait = wait
	return p.stallExpired(now)
}

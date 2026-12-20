package main

import (
	"context"
	"math"
	"time"
)

// File input replaces the realtime callbacks in Agora's send_recv_yuv_pcm.
// Each worker owns its own staged frames, reader and SDK call. Only commands,
// cancellation and the end of a cursor join the two tracks.
func (p *peer) playIndependent(c *rawRoomCursor, epoch sourceEpoch) (bool, bool) {
	r, m, b := p.roomPlayback, c.media, c.buffer
	// Count only at cursor boundaries. The two FIFO loops never consult
	// SDK consumption, queue depth or the other track's position.
	if !p.watchRoom(epoch.acceptedNS, c.pts) {
		return false, false
	}
	before, ok := p.readPCM(false)
	p.endRoomWait()
	if !ok {
		return false, false
	}
	initialBlocks := c.submitted.audio
	c.next = frame{}
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	results := make(chan bool, 2)
	r.pictures <- func() { results <- p.sendFIFO(ctx, c, epoch, &m.video, &b.picture, &m.nextVideo) }
	go func() { results <- p.sendFIFO(ctx, c, epoch, &m.audio, &b.audio[0], &b.audio[1]) }()
	remaining := 2
	for remaining > 0 {
		select {
		case ok := <-results:
			remaining--
			if ok {
				continue
			}
		case <-r.wake:
		case <-p.native.owner.stopping:
		case <-ctx.Done():
		}
		cancel()
		for ; remaining > 0; remaining-- {
			<-results
		}
		break
	}
	if m.video.eof && m.video.err != nil {
		m.failure = m.video.err
	}
	if m.audio.eof && m.audio.err != nil {
		m.failure = m.audio.err
	}
	if m.failure != nil || r.ctx.Err() != nil {
		return false, false
	}
	if !p.finishFIFOAudio(before, c.submitted.audio-initialBlocks, c.pts) {
		return false, false
	}
	c.pts = max(c.pts, m.acceptedAudioEnd)
	// Let the Room's controlPosition preserve elapsed authored silence,
	// bounded by the next unsent audio block. Do not replay an elapsed gap.
	if len(r.commands) > 0 {
		if b.audio[0].kind == 'A' {
			c.next = b.audio[0]
		} else if m.audio.eof {
			c.next = frame{kind: 'E', pts: max(m.videoEndPTS, c.pts)}
		}
		return false, true
	}
	return m.video.eof && m.audio.eof, false
}

// Retain the head across a command. Late frames stay in source order. With
// timestamps of zero, the SDK supplies capture time as in the reference.
func (p *peer) sendFIFO(ctx context.Context, c *rawRoomCursor, epoch sourceEpoch, lane *rawLane, head, next *frame) bool {
	for !lane.eof {
		if head.kind == 0 {
			*head, *next = *next, frame{}
		}
		if head.kind == 0 {
			select {
			case <-ctx.Done():
				return false
			case <-time.After(time.Duration(roomStallNS)):
				return false
			case f, ok := <-lane.frames:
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
				return false
			case <-timer.C:
			}
		}
		p.mu.Lock()
		if ctx.Err() != nil || p.roomPlayback.pendingControls > 0 {
			p.mu.Unlock()
			return false
		}
		f.paceEnd = math.MaxUint64
		f.sdkTimestamp = 0
		// Each track retains the established Room stall cutoff. In particular
		// progress on the other track cannot mask a blocked SDK call.
		wait := &roomWait{due: due, position: f.pts, cursorID: c.id}
		armed := true
		wait.timer = time.AfterFunc(time.Duration(roomStallNS), func() {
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
		if result == paceSubmitted && p.expireFIFO(wait, completed) {
			p.mu.Unlock()
			return false
		}
		if result == paceSubmitted {
			c.submitted.add(f)
			*head = frame{}
		}
		p.mu.Unlock()
		if result != paceSubmitted {
			return false
		}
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

// PushAudioPcmData accepts a block before it is played. Do not acknowledge
// Pause, replace a cursor or signal EOF until this cursor has drained.
func (p *peer) finishFIFOAudio(before pcmState, blocks int, position int64) bool {
	if blocks == 0 {
		return true
	}
	p.mu.Lock()
	now, valid := p.roomControlNow(p.roomPlayback)
	p.mu.Unlock()
	if !valid || !p.watchRoom(now, position) {
		return false
	}
	defer p.endRoomWait()
	for {
		after, ok := p.readPCM(false)
		if !ok || after.dropped != before.dropped {
			return false
		}
		if int(after.sent-before.sent) >= before.queued+blocks {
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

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
	before, ok := p.readPCM(false)
	if !ok {
		return false, false
	}
	initialBlocks := c.submitted.audio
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
	if !p.finishFIFOAudio(before, c.submitted.audio-initialBlocks) {
		return false, false
	}
	c.pts = max(c.pts, m.acceptedAudioEnd)
	return m.video.eof && m.audio.eof, len(r.commands) > 0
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
		_, result := p.submitNative(f, due, &now)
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
func (p *peer) finishFIFOAudio(before pcmState, blocks int) bool {
	if blocks == 0 {
		return true
	}
	deadline := time.NewTimer(time.Duration(roomStallNS))
	defer deadline.Stop()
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
		case <-deadline.C:
			return false
		case <-time.After(time.Second * nativeSamples / 48000):
		}
	}
}

package main

import (
	"math"
	"time"
)

const (
	reserveBlocks = 36
	refillNS      = uint64(50 * time.Millisecond)
)

// The SDK consumes on its own thread. Its sent count is a source cursor
// only after subtracting the opening silence and earlier generations.
type pcmState struct {
	sent, dropped uint32
	queued        int
}

// One worker owns the ordered prefix handed to the SDK and its unsent
// suffix. Keep original samples until consumption is observed.
type roomBuffer struct {
	audio         []frame
	pending       int
	baseline      pcmState
	initialized   bool
	opening       bool
	restart       bool
	offset        uint64
	picture       frame
	flight        *pictureCall
	pictureEnd    int64
	waitForSample bool
}

func newRoomBuffer(m *rawMedia) *roomBuffer {
	b := &roomBuffer{opening: true, picture: m.staged[0], audio: make([]frame, 0, reserveBlocks)}
	b.audio = append(b.audio, m.staged[1], m.nextAudio)
	m.staged = [4]frame{}
	m.nextAudio = frame{}
	return b
}

// Hold exactly the same connection lifetime reservation as a media call.
// Never block the command loop or stall watchdog on a native query.
func (p *peer) readPCM(clear bool) (pcmState, bool) {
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
	state, ok := p.native.calls.pcmState(clear)
	return state, ok && state.queued >= 0 && owner.available()
}

func (b *roomBuffer) observe(p *peer, m *rawMedia, discard bool) bool {
	// A clear removes the queued suffix. An already dequeued block is
	// invisible to the clear and still belongs to the mixer.
	var before pcmState
	if discard {
		var valid bool
		before, valid = p.readPCM(false)
		outstanding := b.pending + b.baseline.queued - int(before.sent-b.baseline.sent)
		if !valid || before.dropped != b.baseline.dropped || outstanding < before.queued || outstanding > before.queued+1 {
			return false
		}
	}
	s, ok := p.readPCM(discard)
	if !ok {
		return false
	}
	if !b.initialized {
		b.initialized = true
		b.baseline = s
		return true
	}
	// Counts are cumulative uint32s. Consume any neutral or previous-track
	// prefix before advancing this cursor. A clear can cancel only a suffix.
	delta := int(s.sent - b.baseline.sent)
	outstanding := b.pending + b.baseline.queued - delta
	if s.dropped != b.baseline.dropped || s.queued > outstanding || discard && s.queued > 1 {
		return false
	}
	if discard && s.sent == before.sent && outstanding == before.queued+1 {
		s.queued = 1
	}
	if !discard {
		// The pinned mixer dequeues before incrementing sent. Keep that
		// single in-flight block charged until sent actually advances.
		// An unresolved handoff cannot finish or renew the stall timer.
		if outstanding-s.queued > 1 {
			return false
		}
		s.queued = outstanding
	}
	taken := max(0, delta-b.baseline.queued)
	if taken > 0 {
		end, ok := pcmSourceEndPTS(b.audio[taken-1])
		if !ok {
			return false
		}
		m.acceptedAudioEnd = end
		if b.flight != nil && !m.video.eof && b.pictureEnd <= end {
			// The reservation may still be waiting for its admission clock.
			// An already entered call retains its normal result.
			p.mu.Lock()
			p.roomPlayback.pictureExpired = true
			p.mu.Unlock()
		}
		copy(b.audio, b.audio[taken:])
		clear(b.audio[len(b.audio)-taken:])
		b.audio = b.audio[:len(b.audio)-taken]
	}
	b.baseline.sent = s.sent
	b.baseline.queued = min(s.queued, max(0, b.baseline.queued-delta))
	b.pending = s.queued - b.baseline.queued
	return true
}

func (b *roomBuffer) videoPTS(m *rawMedia, origin int64) int64 {
	if b.picture.kind == 'V' {
		return max(origin, b.picture.pts)
	}
	if pts, ok := m.pictureHead(); ok {
		return max(origin, pts)
	}
	return math.MaxInt64
}

func (b *roomBuffer) audioPTS(m *rawMedia, origin int64) int64 {
	if len(b.audio) > 0 {
		return b.audio[0].pts
	}
	if m.audio.eof {
		return math.MaxInt64
	}
	return max(origin, m.acceptedAudioEnd)
}

func (b *roomBuffer) receive(m *rawMedia, f frame, ok bool) bool {
	if !ok {
		if m.ctx.Err() != nil {
			return false
		}
		m.failure = m.audio.err
		m.audio.eof = m.failure == nil
		return m.audio.eof
	}
	b.audio = append(b.audio, f)
	return true
}

// No prefetch across discontinuities. The first due block can straddle
// a picture boundary, just as in the unbuffered sender.
func (b *roomBuffer) canSubmit(m *rawMedia, nowPTS, videoPTS int64) bool {
	if b.pending >= len(b.audio) || b.pending+b.baseline.queued >= reserveBlocks {
		return false
	}
	f := b.audio[b.pending]
	if b.pending == 0 {
		// Depleting the reserve cannot grant another block beyond the
		// validated interval while a picture is outstanding.
		return f.pts <= nowPTS && f.pts < max(videoPTS, b.pictureEnd, m.readyThrough.Load())
	}
	prev := b.audio[b.pending-1]
	if prev.padding != 0 || f.aux != prev.aux+nativeSamples {
		return false
	}
	end, ok := pcmSourceEndPTS(f)
	return ok && end <= max(videoPTS, b.pictureEnd, m.readyThrough.Load()) && end <= nowPTS+reserveBlocks*10000
}

// The clock owner hands off at most one picture and keeps its source
// record until the result has been accounted for. The video worker never
// moves the cursor or touches the mixer.
type pictureCall struct {
	frame             frame
	due, presentation uint64
	done              chan struct{}
	result            paceResult
}

func (r *rawRoomPlayback) runPictures() {
	for work := range r.pictures {
		work()
	}
}

func (p *peer) sendRoomPicture(r *rawRoomPlayback, job *pictureCall) {
	p.mu.Lock()
	if r.pendingControls != 0 {
		job.result = paceInterrupted
	} else {
		admitted := job.due
		_, job.result = p.submitNative(job.frame, job.due, &admitted)
	}
	p.mu.Unlock()
	close(job.done)
}

func (p *peer) waitPicture(c *rawRoomCursor, lastDue *uint64, cmd command, now uint64) bool {
	if c.buffer.flight == nil {
		return true
	}
	timer := time.NewTimer(time.Duration(expiryRemaining(cmd, now)))
	defer timer.Stop()
	select {
	case <-c.buffer.flight.done:
		return c.settlePicture(lastDue)
	case <-p.roomPlayback.ctx.Done():
		return false
	case <-timer.C:
		return false
	}
}

func (c *rawRoomCursor) settlePicture(lastDue *uint64) bool {
	b := c.buffer
	job := b.flight
	b.flight = nil
	if job.result == paceInterrupted {
		return true
	}
	if job.result == paceDropped {
		b.picture = frame{}
		return true
	}
	if job.result != paceSubmitted {
		return false
	}
	c.submitted.add(job.frame)
	b.picture = frame{}
	*lastDue = max(*lastDue, job.presentation)
	return true
}

// Returns (clean EOF, interrupted). Every iteration rechecks the command
// gate, even between two adjacent PCM pushes.
func (p *peer) playBuffered(c *rawRoomCursor, at *uint64, origin int64, lastDue *uint64) (bool, bool) {
	m, b, r := c.media, c.buffer, p.roomPlayback
	epoch := sourceEpoch{origin, *at}
	defer func() { *at = epoch.acceptedNS }()
	// Preserve per-track SDK ordering after a seek without delaying the
	// first physical submission until old, canceled timestamps elapse.
	if !b.initialized || b.restart {
		floor := (*lastDue/1_000_000 + 1) * 1_000_000
		b.offset = max(*at, floor) - *at
		b.restart = false
	}
	var suspended bool
	for {
		p.mu.Lock()
		now, valid := p.roomControlNow(r)
		stopped := !valid || p.stallExpired(now)
		p.mu.Unlock()
		if stopped {
			return false, false
		}
		if len(r.commands) > 0 {
			return false, true
		}
		if b.flight != nil {
			select {
			case <-b.flight.done:
				if !c.settlePicture(lastDue) {
					return false, false
				}
			default:
			}
		}
		before := m.acceptedAudioEnd
		if !b.initialized || b.pending > 0 || b.baseline.queued > 0 {
			// A new cursor or a completed picture may have disarmed the
			// previous watchdog. Querying the mixer can itself block.
			head := min(b.videoPTS(m, origin), b.audioPTS(m, origin))
			if head != math.MaxInt64 {
				deadline, ok := epoch.deadlineAt(head)
				if b.flight != nil {
					deadline = min(deadline, b.flight.due)
				}
				if !ok || !p.watchRoom(deadline, c.pts) {
					return false, false
				}
			}
			if !b.observe(p, m, false) {
				return false, false
			}
		}
		v, a := b.videoPTS(m, origin), b.audioPTS(m, origin)
		if m.acceptedAudioEnd > before {
			// A sample taken before a native query can be stale after a
			// delayed return. Only actual consumption releases a retained wait.
			p.mu.Lock()
			now, valid = p.roomControlNow(r)
			if !valid || p.stallExpired(now) {
				p.mu.Unlock()
				return false, false
			}
			if w := r.wait; w != nil && w.retained && v > before {
				w.retained = false
			}
			p.mu.Unlock()
			// A previously observed stopped mixer has resumed. Rebase at
			// the consumed sample, before looking across a source gap.
			if suspended {
				end, ok := epoch.deadlineAt(m.acceptedAudioEnd)
				if !ok {
					return false, false
				}
				if now > end {
					epoch.acceptedNS += now - end
				}
				suspended = false
			}
		}
		c.pts = max(c.pts, min(v, m.acceptedAudioEnd))
		if v == math.MaxInt64 && a == math.MaxInt64 {
			return true, false
		}
		nowPTS := origin + int64((max(now, epoch.acceptedNS)-epoch.acceptedNS)/1000)
		if b.pending > 0 && nowPTS-a >= int64(roomDisplayDelayNS/1000) {
			suspended = true
		}
		next := min(v, a)
		due, ok := epoch.deadlineAt(next)
		if b.flight != nil {
			due = min(due, b.flight.due)
		}
		if !ok || !p.watchRoom(due, c.pts) {
			return false, false
		}
		// Collect ready PCM without waiting behind the decoder or the next picture.
		var input <-chan frame
		if len(b.audio) < reserveBlocks && !m.audio.eof {
			input = m.audio.frames
			select {
			case f, open := <-input:
				if !b.receive(m, f, open) {
					return false, false
				}
				continue
			default:
			}
		}
		// A stopped consumer cannot be overtaken by the picture clock.
		// The opening picture goes first. Later equal timestamps give
		// unsubmitted sound its slot before entering a video call.
		picture := v <= nowPTS && (v < a || v == a && (b.pending > 0 || b.opening))
		if a < v && b.pending > 0 && nowPTS-a < 10000 && v <= nowPTS {
			picture = true
		}
		sound := b.canSubmit(m, nowPTS, v)
		if v == a && !sound && v <= nowPTS {
			picture = true
		}
		if b.waitForSample && a < v && b.pending > 0 {
			picture = false
		}
		picture = picture && b.flight == nil
		if b.opening {
			sound = false
		}
		if picture || sound {
			var f frame
			if picture {
				if b.picture.kind == 0 || b.pictureEnd <= b.picture.pts {
					// Only this worker advances the picture decoder. A read
					// runs at the verified frontier and wakes on control or cancel.
					ready := make(chan struct{})
					r.pictures <- func() {
						b.pictureEnd, ok = b.nextPicture(m, v)
						close(ready)
					}
					<-ready
					if !ok {
						return false, m.interrupted
					}
					// Decoding may have waited for pixels or the next timestamp.
					// Recheck commands and actual consumption before selecting a frame.
					continue
				}
				f = b.picture
				// Only confirmed real samples can expire an unsent interval.
				// A held final image must reach the publication even after its end.
				if !b.opening && !m.video.eof && b.pictureEnd <= m.acceptedAudioEnd {
					b.picture = frame{}
					continue
				}
			} else {
				f = b.audio[b.pending]
			}
			target := max(origin, f.pts)
			presentation, ok := epoch.deadlineAt(target)
			if !ok {
				return false, false
			}
			// Rebase only when due sound has actually run out. A late picture
			// must not postpone PCM which is already playing in the SDK.
			if b.pending == 0 && now > presentation+2_000_000 && (!picture || now-presentation >= roomDisplayDelayNS) {
				f.paceEnd = presentation + 2_000_000
				p.mu.Lock()
				p.tracePaceDrop(c.submitted.video+c.submitted.audio+1, f, presentation, now, "reserve-empty")
				p.mu.Unlock()
				epoch.acceptedNS += now - presentation
				presentation = now
			}
			presentation += b.offset
			f.sdkTimestamp = int64(presentation / 1_000_000)
			f.paceEnd = math.MaxUint64
			p.mu.Lock()
			if len(r.commands) > 0 {
				p.mu.Unlock()
				return false, true
			}
			if picture {
				r.pictureExpired = false
			}
			if picture && !b.opening {
				// A mixer tick can straddle two source deadlines. Let the
				// covering image finish its remaining samples before moving on.
				b.waitForSample = b.pending > 0 && b.pictureEnd <= nowPTS && b.pictureEnd > m.acceptedAudioEnd
				b.flight = &pictureCall{frame: f, due: now, presentation: presentation, done: make(chan struct{})}
				job := b.flight
				r.pictures <- func() { p.sendRoomPicture(r, job) }
				p.mu.Unlock()
				continue
			}
			admitted := now
			completed, result := p.submitNative(f, now, &admitted)
			if result == paceSubmitted {
				c.submitted.add(f)
				if picture {
					b.picture = frame{}
					b.opening = false
					c.pts = max(c.pts, min(v, a))
				} else {
					b.pending++
				}
				*lastDue = max(*lastDue, presentation)
				if picture && v <= a {
					p.roomAdvanced(f, due, due, completed)
				}
			}
			p.mu.Unlock()
			if result != paceSubmitted {
				return false, result == paceInterrupted
			}
			continue
		}
		if !b.wait(m, r, epoch, input, reserveTime{video: v, audio: a, position: nowPTS, now: now}) {
			return false, false
		}
	}
}

type reserveTime struct {
	video, audio, position int64  // Authored microseconds.
	now                    uint64 // Monotonic nanoseconds.
}

func (b *roomBuffer) wait(m *rawMedia, r *rawRoomPlayback, epoch sourceEpoch, input <-chan frame, clocks reserveTime) bool {
	v, a, nowPTS, now := clocks.video, clocks.audio, clocks.position, clocks.now
	wake := uint64(math.MaxUint64)
	if v != math.MaxInt64 && v > nowPTS {
		wake, _ = epoch.deadlineAt(v)
	}
	if b.pending == 0 && len(b.audio) > 0 && a > nowPTS {
		audioDue, _ := epoch.deadlineAt(a)
		wake = min(wake, audioDue)
	}
	if b.pending > 0 || b.baseline.queued > 0 {
		// Wake early on a short queue. A missing picture keeps its own deadline.
		wake = min(wake, now+min(refillNS, uint64(max(1, b.pending-1))*10_000_000))
	}
	if b.flight == nil && b.pending > 0 && a < v && v <= nowPTS {
		// The due picture is waiting on consumption, not a refill. Ask
		// again within one mixer period, including after a late tick.
		tick, _ := epoch.deadlineAt(a + 10000)
		if tick <= now {
			tick = now + 10_000_000
		}
		wake = min(wake, tick)
	}
	if b.pending > 0 && (m.audio.eof || b.pending == 1) {
		tail, _ := pcmSourceEndPTS(b.audio[b.pending-1])
		if end, ok := epoch.deadlineAt(tail); ok && end > now {
			wake = min(wake, end)
		}
	}
	var result <-chan struct{}
	if b.flight != nil {
		result = b.flight.done
	}
	var timer *time.Timer
	var tick <-chan time.Time
	if wake != math.MaxUint64 {
		timer = time.NewTimer(time.Duration(max(wake, now) - now))
		tick = timer.C
	}
	select {
	case <-result:
	case <-r.ctx.Done():
	case <-r.wake:
	case <-m.coverageChanged:
	case <-tick:
	case f, open := <-input:
		if !b.receive(m, f, open) {
			if timer != nil {
				timer.Stop()
			}
			return false
		}
	}
	if timer != nil {
		timer.Stop()
	}
	return true
}

func (b *roomBuffer) nextPicture(m *rawMedia, v int64) (int64, bool) {
	if b.picture.kind == 0 {
		if !m.fillHead(&m.video, &m.nextVideo, true) || m.video.eof {
			return 0, false
		}
		b.picture, m.nextVideo = m.nextVideo, frame{}
	}
	f := b.picture
	end, known := m.paceEndPTS(f)
	if !known || end <= f.pts || b.opening && end <= v {
		return 0, false
	}
	return end, true
}

// A clear may leave the one block already owned by the mixer. Pause
// preserves it immediately. Seek must fence it before acknowledging a
// replacement, within the command's original cleanup budget.
func (b *roomBuffer) fenceSeek(p *peer, m *rawMedia, cmd command) bool {
	r := p.roomPlayback
	for b.pending > 0 {
		p.mu.Lock()
		now, valid := p.roomControlNow(r)
		p.mu.Unlock()
		if !valid || expiryRemaining(cmd, now) <= uint64(decoderCloseLimit) {
			return false
		}
		select {
		case <-r.ctx.Done():
			return false
		case <-time.After(time.Millisecond):
		}
		if !b.observe(p, m, false) {
			return false
		}
	}
	return true
}

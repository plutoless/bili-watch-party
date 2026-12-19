package main

import (
	"strconv"
	"time"
)

// A scratch fixture tolerance. A larger jump stops the generation's paced
// output instead of rebasing the source or draining a backlog in a burst.
const fixtureLateLimitNS = 5_000_000

type paceResult uint8

const (
	paceStopped paceResult = iota
	paceDropped
	paceInterrupted
	paceSubmitted
)

type paceTimer func(due uint64, armed func()) error

// Both checks run with now >= due. Fixtures keep their historical inclusive
// tolerance; decoded release work expires when the next track slot begins.
func (f frame) paceLate(due, now uint64) bool {
	if f.paceEnd != 0 {
		return now >= f.paceEnd
	}
	return now-due > fixtureLateLimitNS
}

type sendHistory struct {
	due, completed uint64
}

type sourceEpoch struct {
	firstDecodeUS int64
	acceptedNS    uint64
}

func (e sourceEpoch) deadline(f frame) (uint64, bool) {
	offsetUS := f.pts // Keep PCM on its original presentation timeline.
	if f.kind == 'V' {
		offsetUS = f.aux // Preserve H.264 decode order, including negative DTS.
	}
	return e.deadlineAt(offsetUS)
}

func (e sourceEpoch) deadlineAt(offsetUS int64) (uint64, bool) {
	if offsetUS < e.firstDecodeUS {
		return 0, false
	}
	// After the signed comparison, unsigned subtraction preserves the entire
	// nonnegative difference, including offsets across zero.
	deltaUS := uint64(offsetUS) - uint64(e.firstDecodeUS)
	if deltaUS > (^uint64(0)-e.acceptedNS)/1000 {
		return 0, false
	}
	return e.acceptedNS + deltaUS*1000, true
}

func (p *peer) pace(primed []frame, acceptedAt uint64, firstDecodeUS int64) {
	p.paceSource(func(index int) (frame, bool) {
		if index <= len(primed) {
			f := primed[index-1]
			primed[index-1] = frame{}
			return f, true
		}
		var started string
		if p.mode == "paced-block" && index == len(primed)+1 {
			started = "pace-read-started"
		}
		return p.nextFrame(started)
	}, nil, acceptedAt, firstDecodeUS)
}

func (p *peer) paceNative(media *nativeMedia, acceptedAt uint64, firstDecodeUS int64) {
	p.paceSource(func(_ int) (frame, bool) {
		f, err := media.next()
		if err != nil {
			p.mu.Lock()
			if !p.retired {
				p.trace("native-normalization-stopped", message{"reason": err.Error()})
			}
			p.mu.Unlock()
		}
		return f, err == nil
	}, media, acceptedAt, firstDecodeUS)
}

func (p *peer) paceSource(next func(int) (frame, bool), normalized *nativeMedia, acceptedAt uint64, firstDecodeUS int64) {
	p.paceMedia(next, normalized, p.raw, acceptedAt, firstDecodeUS, &counts{}, nil, nil)
}

func (p *peer) paceMedia(next func(int) (frame, bool), normalized *nativeMedia, raw *rawMedia,
	acceptedAt uint64, firstDecodeUS int64, totals *counts, wrote func(frame, uint64), retain func(frame)) bool {
	epoch := sourceEpoch{firstDecodeUS, acceptedAt}
	previousDue := acceptedAt
	room := p.roomPlayback != nil && wrote != nil && raw != nil && raw.authoredPacing
	position := firstDecodeUS
	var lastSend, lastAudio sendHistory
	for index := 1; ; index++ {
		if room {
			if deadline, ok := epoch.deadlineAt(raw.nextDuePTS(position)); ok && !p.watchRoom(deadline, position) {
				return false
			}
		}
		record, ok := next(index)
		if !ok {
			return false
		}
		if record.kind == 'E' {
			if wrote != nil {
				return true // The scoped room worker commits terminal authority.
			}
			p.mu.Lock()
			if !p.retired {
				if normalized != nil {
					p.native.rawEOF = &nativeRawEOF{rawSamples: normalized.rawSamples, remainder: normalized.remainder()}
					raw := p.native.rawEOF.receipt()
					raw["peakPCMBytes"], raw["peakVideoRecords"] = normalized.peakPCM, normalized.peakVideo
					p.trace("native-raw-eof", raw)
				}
				p.trace("eof", message{"index": index, "video": totals.video, "audio": totals.audio, "samples": totals.samples})
			}
			p.mu.Unlock()
			return false
		}
		deadlineRecord := record
		if index == 1 && raw != nil && raw.position != nil && record.kind == 'V' && record.pts < firstDecodeUS {
			// The verified covering picture is displayed at the seek instant.
			// Keep its authored timestamp in the actual sender record.
			deadlineRecord.aux = firstDecodeUS
		}
		due, valid := epoch.deadline(deadlineRecord)
		history := &lastSend
		if raw != nil && record.kind == 'A' {
			// Raw tracks share a serial sender, but each track has its own
			// deadlines. A close deadline on the other track still goes
			// through the current-time admission check in paceRecord.
			history = &lastAudio
		}
		if valid && raw != nil && raw.authoredPacing {
			if room && !p.watchRoom(due, position) {
				return false
			}
			endPTS, hasEnd := raw.paceEndPTS(record)
			if !hasEnd && room && raw.interrupted {
				retain(record)
				return false
			}
			end, inEpoch := epoch.deadlineAt(endPTS)
			valid = hasEnd && inEpoch && end > due
			record.paceEnd = end
		}
		missed := (raw == nil || !raw.authoredPacing) && due > history.due && due <= history.completed
		if !valid || due < previousDue || missed {
			reason := "timeline"
			if valid && due >= previousDue && missed {
				reason = "catch-up"
			}
			p.mu.Lock()
			if !p.retired {
				p.trace("pace-stopped", message{"index": index, "reason": reason})
			}
			p.mu.Unlock()
			return false
		}
		anchor, result := p.paceOne(index, record, due, totals)
		// A missed admission has not entered the SDK. Move the shared
		// epoch before trying this same record, never a later one.
		for result == paceDropped && wrote != nil && raw != nil && raw.authoredPacing {
			shift := anchor - due
			if shift > ^uint64(0)-record.paceEnd {
				return false
			}
			epoch.acceptedNS += shift
			record.paceEnd += shift
			due = anchor
			anchor, result = p.paceOne(index, record, due, totals)
		}
		if result == paceInterrupted {
			retain(record)
			return false
		}
		if result == paceStopped {
			return false
		}
		previousDue = due
		if result == paceDropped {
			continue
		}
		if room {
			// The settled record supplies the new shared timeline anchor.
			epoch.acceptedNS += anchor - due
			due = anchor
			if end, ok := pcmSourceEndPTS(record); ok {
				raw.acceptedAudioEnd = end
			}
			position = raw.confirmedPosition(position, record)
		}
		if wrote != nil {
			wrote(record, due)
		}
		if raw == nil || !raw.authoredPacing {
			*history = sendHistory{due: due, completed: anchor}
		}
	}
}

func pacedFields(index int, f frame, due uint64) message {
	return message{"index": index, "track": string(f.kind), "pts": f.pts, "aux": f.aux, "key": f.key,
		"due": strconv.FormatUint(due, 10), "bytes": len(f.payload)}
}

func (p *peer) waitPace(index int, due uint64) bool {
	if p.paceTimer == nil {
		step, err := p.steps.ReadByte()
		return err == nil && step == 'T'
	}
	p.mu.Lock()
	if p.retired {
		p.mu.Unlock()
		return false
	}
	now, valid := p.openingNow()
	if p.retired {
		p.mu.Unlock()
		return false
	}
	if !valid {
		p.trace("pace-stopped", message{"index": index, "reason": "clock"})
	}
	p.mu.Unlock()
	if !valid || now >= due {
		return valid
	}
	// Long authored gaps must not hold a control behind a kernel wait.
	if r := p.roomPlayback; r != nil && due-now > 100_000_000 {
		timer := time.NewTimer(time.Duration(due - now))
		defer timer.Stop()
		select {
		case <-r.ctx.Done():
			return false
		case <-r.wake:
			return true
		case <-timer.C:
			return true
		}
	}
	err := p.paceTimer(due, func() {
		p.mu.Lock()
		if !p.retired {
			p.trace("pace-armed", message{"index": index, "due": strconv.FormatUint(due, 10)})
		}
		p.mu.Unlock()
	})
	if err == nil {
		return true
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.retired {
		p.trace("pace-interrupted", message{"index": index})
	} else {
		p.trace("pace-stopped", message{"index": index, "reason": "wait"})
	}
	return false
}

func (p *peer) paceOne(index int, record frame, due uint64, totals *counts) (uint64, paceResult) {
	p.mu.Lock()
	if p.retired {
		p.mu.Unlock()
		return 0, paceStopped
	}
	p.trace("pace-queued", pacedFields(index, record, due))
	p.mu.Unlock()
	// The kernel wait and injected ticks both stay outside the Retire lock.
	for p.waitPace(index, due) {
		p.mu.Lock()
		if p.retired {
			p.mu.Unlock()
			return 0, paceStopped
		}
		now, valid := p.openingNow()
		if p.retired {
			p.mu.Unlock()
			return 0, paceStopped
		}
		switch {
		case !valid:
			p.trace("pace-stopped", message{"index": index, "reason": "clock"})
		case p.stallExpired(now):
			p.mu.Unlock()
			return 0, paceStopped
		case p.roomPlayback != nil && len(p.roomPlayback.commands) > 0:
			// A Pause can arrive while waiting for the first sound after
			// a gap. Leave this unsubmitted record with the same cursor.
			p.mu.Unlock()
			return 0, paceInterrupted
		case now < due && p.paceTimer != nil:
			p.trace("pace-stopped", message{"index": index, "reason": "early-wake"})
		case now < due:
			p.trace("pace-wait", message{"index": index, "at": strconv.FormatUint(now, 10)})
			p.mu.Unlock()
			continue
		case record.paceEnd != 0 && record.paceLate(due, now):
			result := paceDropped
			if p.native != nil {
				result = p.dropExpiredNative(record, now)
			}
			if result == paceDropped {
				p.tracePaceDrop(index, record, due, now, "pacer")
			}
			p.mu.Unlock()
			return now, result
		case record.paceLate(due, now):
			p.trace("pace-stopped", message{"index": index, "reason": "late", "at": strconv.FormatUint(now, 10)})
		default:
			completed := now
			if p.native != nil {
				var result paceResult
				completed, result = p.submitNative(record, due, &now)
				if result != paceSubmitted {
					if result == paceDropped {
						p.tracePaceDrop(index, record, due, completed, "owner-admission")
					}
					p.mu.Unlock()
					return completed, result
				}
			}
			// This synthetic sink consumes only when the timeline and current
			// generation agree, under the same fence as the Retire verdict.
			anchor := completed
			if p.roomPlayback != nil {
				anchor = record.roomAnchor(due, now, completed)
			}
			if p.roomPlayback != nil && anchor != due {
				fields := pacedFields(index, record, due)
				fields["at"], fields["end"] = strconv.FormatUint(completed, 10), strconv.FormatUint(record.paceEnd, 10)
				fields["admitted"] = strconv.FormatUint(now, 10)
				p.trace("pace-delayed", fields)
			}
			p.roomAdvanced(record, due, anchor, completed)
			totals.add(record)
			fields := pacedFields(index, record, due)
			fields["at"] = strconv.FormatUint(now, 10)
			p.trace("paced", fields)
			p.mu.Unlock()
			return anchor, paceSubmitted
		}
		p.mu.Unlock()
		return 0, paceStopped
	}
	return 0, paceStopped
}

func (p *peer) tracePaceDrop(index int, record frame, due, now uint64, phase string) {
	fields := pacedFields(index, record, due)
	fields["at"], fields["end"] = strconv.FormatUint(now, 10), strconv.FormatUint(record.paceEnd, 10)
	fields["phase"] = phase
	if p.roomPlayback != nil {
		p.trace("pace-retained", fields)
	} else {
		p.trace("pace-dropped", fields)
	}
}

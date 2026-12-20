package main

const nativePCMBytes = 960 // 480 mono PCM16 samples at 48 kHz.

type sdkVideoGuard string

const (
	sdkConnectionGuard   sdkVideoGuard = "sdk-connection-guard"
	sdkNullArgumentGuard sdkVideoGuard = "sdk-null-argument-guard"
)

// One already-prepared connection, owned by this exact peer. Frames are source
// records except PCM, which must have been packed into one native 10 ms block.
type sdkCalls struct {
	video, audio func(frame) int
	disconnect   func() int
	videoGuard   func(int) sdkVideoGuard
	pcmState     func(clear bool) (pcmState, bool)
}

// Mutable fields are protected by the exact peer's permit mutex.
type nativePublisher struct {
	calls                                                   sdkCalls
	owner                                                   *preparedNativeConnection
	opening                                                 command
	openingGapUS                                            int64
	videoAccepted, audioAccepted                            bool
	inFlight, pictureInFlight, stopping, ambiguous, settled bool
	disconnectStarted, disconnectOK                         bool
	openingUnqualified                                      bool
	rawPCM                                                  bool
	// Raw EOF remains visible on exact retirement, even if diagnostics were
	// dropped. Residual bytes are retained by this generation until close.
	rawEOF *nativeRawEOF
}

func (n *nativePublisher) sending() bool { return n.inFlight || n.pictureInFlight }

func validNativeFrame(f frame) bool {
	switch f.kind {
	case 'V':
		if f.color != nil {
			return rawOpeningTrial && f.color.allowed() && len(f.payload) == f.color.bytes()
		}
		return len(f.payload) >= 4 && len(f.payload) <= maxVideoPayload
	case 'A':
		return len(f.payload) == nativePCMBytes
	default:
		return false
	}
}

func invokeSDK(call func() int) (code int, returned bool) {
	defer func() { _ = recover() }()
	return call(), true
}

func (p *peer) beginNative(cmd command, video, audio frame) (uint64, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := p.native
	if n.opening.ID != 0 || n.stopping || !p.released || cmd.ID <= 0 || cmd.Op != "release" ||
		cmd.Generation != p.generation || cmd.Incarnation != p.incarnation || cmd.PermitID != p.permit || cmd.Domain != p.domain {
		return 0, false
	}
	n.opening = cmd
	now, live := p.authorize(cmd)
	if !live {
		n.settled = true // authorize supplied the scoped expiry or unknown verdict.
		p.stopNative("opening-authorization")
		return 0, false
	}
	if video.kind != 'V' || !video.key || audio.kind != 'A' || !validNativeFrame(video) || !validNativeFrame(audio) ||
		n.calls.video == nil || n.calls.audio == nil || n.calls.disconnect == nil {
		p.stopNative("failed-before-write")
		return 0, false
	}
	if n.owner != nil && !n.owner.available() {
		p.stopNative("connection-not-ready")
		return 0, false
	}
	// A positioned release can already have played pictures while waiting
	// for the first real PCM. Report only this authored interval.
	if p.raw != nil && p.raw.position != nil && audio.pts > p.raw.position.PTS {
		n.openingGapUS = audio.pts - p.raw.position.PTS
	}
	return now, true
}

func (p *peer) canStartNative(f frame) bool {
	// The raw encoder can start with any eligible decoded picture. The
	// decoded audio lane can lead after its earlier picture has expired.
	if p.raw != nil && p.raw.authoredPacing && f.paceEnd != 0 {
		return f.kind == 'A' || f.color != nil
	}
	return f.kind == 'V' && f.key
}

// The caller holds the peer lock and, when present, the owner lock.
func (p *peer) nativeAdmissionFailure(owner *preparedNativeConnection, f frame, now uint64) string {
	n := p.native
	if n.stopping || p.retired || p.roomPlayback != nil && p.roomPlayback.terminal {
		return "connection-not-ready"
	}
	if !n.settled && now >= p.cutoff {
		if !p.spent {
			p.outcome = "expired"
		}
		return "opening-cutoff"
	}
	if owner != nil && (!owner.prepared || owner.stopErr != nil ||
		p.neutral != nil && (!p.neutral.pipeLive() || !p.withinFixtureSource(now, f))) {
		return "connection-not-ready"
	}
	return ""
}

// Pacer expiry needs no reservation. Still settle an expired opening or
// failed owner through the normal authority path before advancing the source.
func (p *peer) dropExpiredNative(f frame, now uint64) paceResult {
	n := p.native
	if n.opening.ID == 0 || n.sending() {
		return paceStopped
	}
	if !validNativeFrame(f) {
		p.stopNative("failed-before-write")
		return paceStopped
	}
	owner := n.owner
	if owner != nil {
		owner.mu.Lock()
	}
	reason := p.nativeAdmissionFailure(owner, f, now)
	if owner != nil {
		owner.mu.Unlock()
	}
	if reason != "" {
		p.stopNative(reason)
		return paceStopped
	}
	return paceDropped
}

// Called with mu by the pacing worker, immediately after its clock and deadline
// check. Reserving one call makes concurrent Retire conservative without holding
// the control lock across the native SDK. Only an unentered reservation can be returned to the cursor.
func (p *peer) submitNative(f frame, due uint64, admitted *uint64) (uint64, paceResult) {
	now := *admitted
	n := p.native
	flight := &n.inFlight
	var slot *sendSlot
	if n.owner != nil {
		slot = &n.owner.sendSlot
		if f.kind == 'V' && p.roomPlayback != nil && n.calls.pcmState != nil {
			slot, flight = &n.owner.pictureSlot, &n.pictureInFlight
		}
	}
	if n.opening.ID == 0 || *flight || n.stopping || p.retired {
		return 0, paceStopped
	}
	if !validNativeFrame(f) || (!n.videoAccepted && !p.canStartNative(f)) {
		p.stopNative("failed-before-write")
		return 0, paceStopped
	}
	owner := n.owner
	if owner != nil {
		if !owner.reserveSend(slot) {
			p.stopNative("connection-not-ready")
			return 0, paceStopped
		}
		var trusted bool
		now, trusted = p.admissionSample(owner)
		// The reservation may have waited across the Room cutoff. Release
		// the owner lock before stopping the publication.
		if trusted && p.roomPlayback.overdue(now) {
			owner.finishSendLocked(slot)
			owner.mu.Unlock()
			p.stallExpired(now)
			return 0, paceStopped
		}
		// Sampling released the peer lock. A control queued during that
		// window wins over a reservation that has not entered the SDK.
		if r := p.roomPlayback; r != nil && r.pendingControls > 0 && !p.retired && !n.stopping && owner.stopErr == nil {
			owner.finishSendLocked(slot)
			owner.mu.Unlock()
			return now, paceInterrupted
		}
		reason := "deadline-after-connection-reservation"
		if trusted && now >= due && (f.paceEnd != 0 || !f.paceLate(due, now)) {
			reason = p.nativeAdmissionFailure(owner, f, now)
		}
		expired := f.kind == 'V' && p.roomPlayback != nil && p.roomPlayback.pictureExpired
		late := reason == "" && (expired || f.paceLate(due, now))
		entered := reason == "" && !late && owner.enterSendLocked(slot)
		if entered {
			p.continuation.enter(f)
			if p.neutral != nil {
				if p.sourceStart == 0 {
					p.sourceStart = now
				}
				if f.kind == 'V' {
					p.sourceVideo++
				} else {
					p.sourceAudio++
				}
			}
		}
		if !entered {
			owner.finishSendLocked(slot)
		}
		owner.mu.Unlock()
		if !entered {
			if late {
				return now, paceDropped
			}
			if reason == "" {
				reason = "connection-not-ready"
			}
			p.stopNative(reason)
			return 0, paceStopped
		}
	} else if reason := p.nativeAdmissionFailure(nil, f, now); reason != "" {
		p.stopNative(reason)
		return 0, paceStopped
	}
	*admitted = now
	*flight = true
	push := n.calls.video
	if f.kind == 'A' {
		push = n.calls.audio
	}
	if f.sdkTimestamp == 0 {
		f.sdkTimestamp = int64(due / 1_000_000)
	}
	code, returned := invokeSDK(func() int {
		// Dispatch is ordered with queueRoomControl. Release at the SDK
		// boundary so even a hung call cannot block Pause or the watchdog.
		p.mu.Unlock()
		return push(f)
	})
	p.mu.Lock()
	accepted := returned && (f.kind == 'V' && code == 1 || f.kind == 'A' && code == 0)
	var guard sdkVideoGuard
	if returned && f.kind == 'V' && n.calls.videoGuard != nil {
		guard = n.calls.videoGuard(code)
	}
	provenGuard := (guard == sdkConnectionGuard && code == -2000) || (guard == sdkNullArgumentGuard && code == -1)
	refused := returned && (provenGuard || f.kind == 'V' && code == 0 || f.kind == 'A' && code < 0)
	p.continuation.outcome(f.kind, code, accepted, returned, refused)
	if accepted {
		p.spent = true
		if f.kind == 'V' {
			n.videoAccepted = true
		} else {
			n.audioAccepted = true
		}
	} else if !refused {
		p.spent, n.ambiguous = true, true
	}
	p.trace("native-return", message{"track": string(f.kind), "code": code, "returned": returned,
		"accepted": accepted, "refused": refused, "guard": guard, "pts": f.pts, "aux": f.aux})
	var completed uint64
	var trusted bool
	var connectionLost bool
	switch {
	case accepted && owner != nil:
		completed, trusted = p.admissionSample(owner)
		connectionLost = owner.finishSendLocked(slot)
		owner.mu.Unlock()
	case accepted:
		completed, trusted = p.now()
	case owner != nil:
		owner.finishSend(slot)
	}
	*flight = false
	if trusted && p.stallExpired(completed) {
		return 0, paceStopped
	}
	if accepted {
		if !trusted || (!n.settled && completed >= p.cutoff) || connectionLost {
			reason := "opening-cutoff-after-call"
			if !trusted {
				reason = "clock-after-native-call"
			}
			if connectionLost {
				reason = "connection-lost-during-call"
			}
			if n.videoAccepted && n.audioAccepted && !n.settled {
				n.openingUnqualified = true
				p.finishNative("unknown", reason)
			}
			p.stopNative(reason)
			return 0, paceStopped
		}
		if n.videoAccepted && n.audioAccepted && !n.settled {
			p.finishNative("sent", "pair-accepted")
		}
	}
	if !accepted || n.stopping || p.retired || n.owner != nil && !n.owner.available() {
		reason := "retired"
		if provenGuard {
			reason = string(guard)
		} else if refused {
			reason = "sdk-refused"
		} else if !accepted {
			reason = "sdk-unknown"
		}
		p.stopNative(reason)
		return 0, paceStopped
	}
	return completed, paceSubmitted
}

func (p *peer) finishNative(outcome, reason string) {
	n := p.native
	if n.settled || n.opening.ID == 0 {
		return
	}
	n.settled, p.outcome = true, outcome
	var sent any = outcome == "sent" || outcome == "partial"
	if outcome == "unknown" {
		sent = "unknown"
	}
	fields := message{"outcome": outcome, "sent": sent, "spent": p.spent, "reason": reason,
		"videoAccepted": n.videoAccepted, "audioAccepted": n.audioAccepted}
	if outcome == "sent" && n.openingGapUS > 0 {
		fields["openingGapUs"] = n.openingGapUS
	}
	p.reply(n.opening, outcome, fields)
}

// No Disconnect overlaps an active native call. The prepared connection
// handles callbacks and owned object release. Bare test sinks use local calls.
func (p *peer) stopNative(reason string) {
	n := p.native
	n.stopping = true
	p.cancelRawPlayback()
	p.continuation.stop(reason)
	if n.owner != nil {
		n.owner.requestStop(errNativeClosing)
	}
	if n.sending() {
		return
	}
	if !n.settled {
		outcome := "revoked"
		switch {
		case n.ambiguous:
			outcome = "unknown"
		case n.videoAccepted || n.audioAccepted:
			outcome = "partial"
		case p.outcome == "expired":
			outcome = "expired"
		}
		p.finishNative(outcome, reason)
	}
	if n.owner == nil && !n.disconnectStarted {
		n.disconnectStarted = true
		go func() {
			code, returned := invokeSDK(n.calls.disconnect)
			p.mu.Lock()
			n.disconnectOK = returned && code == 0
			p.trace("native-disconnect", message{"code": code, "returned": returned})
			p.mu.Unlock()
		}()
	}
}

func (p *peer) retireNative(cmd command) {
	p.stopNative("retired")
	n := p.native
	closed := n.disconnectOK
	if n.owner != nil {
		closed = n.owner.closedEvidence().confirmed()
	}
	if p.raw != nil {
		select {
		case <-p.raw.done:
		default:
			closed = false
		}
	}
	if n.sending() || !closed || n.ambiguous || n.openingUnqualified {
		p.reply(cmd, "unknown", message{"sent": "unknown", "spent": p.spent || n.sending(),
			"videoAccepted": n.videoAccepted, "audioAccepted": n.audioAccepted})
		return
	}
	outcome := p.outcome
	if outcome == "" {
		outcome = "revoked"
	}
	fields := message{"outcome": outcome, "spent": p.spent, "teardowns": 1}
	if n.rawEOF != nil {
		fields["rawEOF"] = n.rawEOF.receipt()
	}
	p.reply(cmd, "retired", fields)
}

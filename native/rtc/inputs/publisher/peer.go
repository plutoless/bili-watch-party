// This scratch child only reports synthetic acceptance. Its media pipe carries
// already-authorized reader records. The control pipe never waits on media.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"sync"
	"syscall"
)

const maxVideoPayload = 2 * 1024 * 1024
const maxAudioPayload = 128 * 1024
const demandFD = 4
const defaultOpeningRecords = 4
const p1OpeningRecords = 6

var errMalformedFrame = errors.New("invalid media frame")

type message map[string]any

type command struct {
	receivedNS  uint64 // Trusted local arrival time, never read from the wire.
	ID          int    `json:"id"`
	Op          string `json:"op"`
	Generation  int    `json:"generation"`
	Incarnation string `json:"incarnation"`
	Domain      string `json:"domain"`
	PermitID    string `json:"permitId"`
	ExpiryNS    string `json:"expiryNs"`
	PTS         *int64 `json:"pts"`
	Sample      *int64 `json:"sample"`
}

type frame struct {
	kind         byte
	key          bool
	pts, aux     int64
	payload      []byte
	color        *rawColor
	followingPTS <-chan int64 // Timestamp of the next decoded picture, before its pixel transfer.
	sdkTimestamp int64
	sourceDueNS  uint64 // Room file deadline. Agora assigns capture time independently.
	padding      int    // PCM transport samples after the end of a real fragment.
	paceEnd      uint64 // Exclusive BOOTTIME end of the decoded source interval, when set.
}

type peer struct {
	generation                int
	incarnation, domain, mode string
	clock                     openingClock
	media                     *os.File
	openingRecords            int
	p1Trial                   *p1TrialProfile
	raw                       *rawMedia
	roomPlayback              *rawRoomPlayback
	steps                     *bufio.Reader // Test-only synthetic sender gates.
	diagnostics               chan<- message
	paceTimer                 paceTimer
	stopPacing                context.CancelFunc
	native                    *nativePublisher
	control                   io.Writer
	neutral                   *neutralAuthority
	sourceStart               uint64
	sourceVideo, sourceAudio  int
	continuationClock         func() (uint64, error)
	continuation              *nativeContinuation

	mu                              sync.Mutex
	permit                          string
	cutoff, lastNS                  uint64
	hello, released, spent, retired bool
	outcome                         string
}

// The caller holds mu. A bound identity and monotone reading are required at
// every authority check. Retirement of an exact permit needs neither.
func (p *peer) now() (uint64, bool) {
	sample, err := p.clock()
	return p.acceptSample(sample, err)
}

// Native owner sampling must leave room for exact Retire and its callbacks.
// Check the sample against current peer state only after reacquiring mu.
func (p *peer) openingNow() (uint64, bool) {
	if p.native == nil || p.native.owner == nil {
		return p.now()
	}
	clock := p.clock
	for {
		prior := p.lastNS
		p.mu.Unlock()
		sample, err := clock()
		p.mu.Lock()
		if !p.superseded(prior, sample, err) {
			return p.acceptSample(sample, err)
		}
	}
}

// A watchdog can complete a later read while this reader is descheduled.
// Retry only a sample valid at entry, never a rollback or domain change.
func (p *peer) superseded(prior uint64, sample clockSample, err error) bool {
	return err == nil && sample.domain == p.domain && prior <= sample.ns && sample.ns < p.lastNS
}

// Enter with only the peer lock held. Return holding both locks, using a
// sample that did not wait behind either gate. A contended attempt waits
// without the other lock and discards its sample before trying again.
func (p *peer) admissionSample(owner *preparedNativeConnection) (uint64, bool) {
	clock := p.clock
	for {
		prior := p.lastNS
		p.mu.Unlock()
		sample, err := clock()
		if p.mu.TryLock() {
			if p.superseded(prior, sample, err) {
				continue
			}
			if owner.mu.TryLock() {
				return p.acceptSample(sample, err)
			}
			p.trace("owner-admission-resample", nil)
			p.mu.Unlock()
			owner.mu.Lock()
			owner.mu.Unlock()
		}
		p.mu.Lock()
	}
}

func (p *peer) acceptSample(sample clockSample, err error) (uint64, bool) {
	if err != nil || sample.domain != p.domain || sample.ns < p.lastNS {
		return 0, false
	}
	p.lastNS = sample.ns
	return sample.ns, true
}

// The caller holds mu. Enqueue only; diagnostic I/O runs independently.
func (p *peer) trace(kind string, fields message) {
	switch kind {
	case "pace-stopped":
		if reason, ok := fields["reason"].(string); ok {
			p.continuation.stop("pace-" + reason)
		}
	case "native-normalization-stopped":
		p.continuation.stop("normalization")
	case "eof":
		p.continuation.stop("source-eof")
	}
	if fields == nil {
		fields = message{}
	}
	fields["kind"], fields["generation"] = kind, p.generation
	fields["incarnation"], fields["permitId"] = p.incarnation, p.permit
	select {
	case p.diagnostics <- fields:
	default:
	}
}

// demandFD is a dedicated nonblocking descriptor. Each request is a single
// byte and a failed write is never retried with an old authority sample.
func issueCredit(credit byte) bool {
	n, err := syscall.Write(demandFD, []byte{credit})
	return err == nil && n == 1
}

func (p *peer) reply(cmd command, event string, fields message) error {
	if fields == nil {
		fields = message{}
	}
	fields["event"], fields["id"], fields["generation"] = event, cmd.ID, cmd.Generation
	fields["incarnation"], fields["domain"], fields["permitId"] = p.incarnation, p.domain, p.permit
	output := p.control
	if output == nil {
		output = os.Stdout
	}
	return json.NewEncoder(output).Encode(fields)
}

func (p *peer) command(cmd command) {
	if p.neutral != nil && cmd.Op == "retire" {
		p.retireSameTrack(cmd)
		return
	}
	if p.neutral != nil && cmd.Op == "issue" {
		p.mu.Lock()
		exact := cmd.ID > 0 && p.hello && !p.retired && p.permit == "" && cmd.PermitID == "" &&
			cmd.Domain == p.domain && cmd.Generation == p.generation && cmd.Incarnation == p.incarnation
		p.mu.Unlock()
		if !exact || !p.neutral.handoff(cmd.ExpiryNS) {
			return
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if cmd.ID <= 0 {
		return
	}
	if cmd.Op == "hello" && !p.hello && cmd.Generation == 0 && cmd.Incarnation == "" && cmd.PermitID == "" {
		sample, err := p.clock()
		if err != nil || sample.domain != cmd.Domain || sample.domain == "" {
			return
		}
		p.domain, p.lastNS = sample.domain, sample.ns
		p.hello = true
		p.trace("hello", nil)
		p.reply(cmd, "hello", nil)
		return
	}
	if !p.hello || cmd.Domain != p.domain || cmd.Generation != p.generation || cmd.Incarnation != p.incarnation {
		return
	}
	if cmd.Op == "issue" && p.permit == "" && cmd.PermitID == "" {
		cutoff, err := strconv.ParseUint(cmd.ExpiryNS, 10, 64)
		now, valid := p.now()
		if err != nil || !valid || now >= cutoff {
			return
		}
		p.cutoff = cutoff
		p.permit = p.incarnation + "-permit"
		p.trace("issue", message{"cutoff": cmd.ExpiryNS})
		p.reply(cmd, "permit", message{"expiryNs": cmd.ExpiryNS})
		return
	}
	if p.permit == "" || cmd.PermitID != p.permit {
		return
	}
	switch cmd.Op {
	case "pause", "resume", "seek":
		p.queueRoomControl(cmd)
	case "release":
		if p.released || p.retired {
			return
		}
		p.released = true
		p.observeReleaseEntry(cmd)
		if p.mode == "held-admission" {
			p.trace("release-held", message{"id": cmd.ID})
		}
		go p.open(cmd)
	case "retire":
		firstRetire := !p.retired
		if firstRetire {
			p.retired = true
			if p.stopPacing != nil {
				p.stopPacing()
			}
		}
		if p.native != nil {
			p.retireNative(cmd)
			return
		}
		if firstRetire {
			if p.outcome == "" {
				p.outcome = "revoked"
			}
			p.trace("retired", message{"outcome": p.outcome, "spent": p.spent, "id": cmd.ID})
			if p.mode == "drop-retire" {
				return
			}
		}
		teardowns := 0
		if p.spent {
			teardowns = 1
		}
		p.reply(cmd, "retired", message{"outcome": p.outcome, "spent": p.spent, "teardowns": teardowns})
	}
}

// The caller holds mu. Time is checked at the action, never extended from receipt.
func (p *peer) authorize(cmd command) (uint64, bool) {
	if p.retired {
		return 0, false
	}
	now, valid := p.openingNow()
	return p.authorizeSample(cmd, now, valid)
}

func (p *peer) authorizeSample(cmd command, now uint64, valid bool) (uint64, bool) {
	if p.retired {
		return 0, false
	}
	if !valid {
		p.reply(cmd, "unknown", message{"sent": "unknown", "spent": false})
		return 0, false
	}
	if now >= p.cutoff {
		p.outcome = "expired"
		p.trace("expired", message{"cutoff": strconv.FormatUint(p.cutoff, 10)})
		p.reply(cmd, "expired", message{"outcome": p.outcome, "sent": false, "spent": false})
		return 0, false
	}
	return now, true
}

// Called with the peer lock held. In the owned path the readiness decision
// and the nonblocking one-byte credit are ordered under the callback lock.
func (p *peer) admitOpeningCredit(cmd command) (uint64, bool) {
	if p.retired {
		return 0, false
	}
	var now uint64
	var valid, credited bool
	ready := true
	if p.native == nil || p.native.owner == nil {
		now, valid = p.now()
		credited = valid && now < p.cutoff && issueCredit('P')
	} else {
		owner := p.native.owner
		owner.firstStop.beginCredit()
		now, valid = p.admissionSample(owner)
		ready = owner.prepared && owner.stopErr == nil
		credited = !p.retired && valid && now < p.cutoff && ready && issueCredit('P')
		owner.firstStop.endCredit(credited)
		owner.mu.Unlock()
	}
	if _, allowed := p.authorizeSample(cmd, now, valid); !allowed {
		return 0, false
	}
	if !ready {
		p.native.opening = cmd
		p.stopNative("connection-not-ready")
	} else if !credited {
		p.reply(cmd, "unknown", message{"sent": "unknown", "spent": false})
	}
	return now, credited
}

func (p *peer) readFrame(started string) (frame, error) {
	var header [24]byte
	if _, err := io.ReadFull(p.media, header[:1]); err != nil {
		return frame{}, err
	}
	if started != "" {
		p.mu.Lock()
		p.trace(started, nil)
		p.mu.Unlock()
	}
	if _, err := io.ReadFull(p.media, header[1:]); err != nil {
		return frame{}, err
	}
	n := binary.LittleEndian.Uint32(header[4:8])
	kind := header[0]
	if kind == 'E' && n == 0 {
		return frame{kind: kind}, nil
	}
	if (kind != 'V' && kind != 'A') || n == 0 || n > maxVideoPayload || (kind == 'A' && (n > maxAudioPayload || n%2 != 0)) {
		return frame{}, fmt.Errorf("%w: %c %d", errMalformedFrame, kind, n)
	}
	f := frame{
		kind: kind, key: header[1] == 1, payload: make([]byte, n),
		pts: int64(binary.LittleEndian.Uint64(header[8:16])), aux: int64(binary.LittleEndian.Uint64(header[16:24])),
	}
	_, err := io.ReadFull(p.media, f.payload)
	return f, err
}

func digest(bytes []byte) string {
	d := sha256.Sum256(bytes)
	return hex.EncodeToString(d[:])
}

type counts struct{ video, audio, samples int }

func (c *counts) add(f frame) {
	if f.kind == 'V' {
		c.video++
	}
	if f.kind == 'A' {
		c.audio++
		c.samples += len(f.payload) / 2
	}
}

func (p *peer) open(cmd command) {
	if p.mode == "held-admission" {
		step, err := p.steps.ReadByte()
		if err != nil || step != 'P' {
			return
		}
	}
	p.mu.Lock()
	now, allowed := p.admitOpeningCredit(cmd)
	if allowed {
		p.trace("release-validated", message{
			"id": cmd.ID, "at": strconv.FormatUint(now, 10), "cutoff": strconv.FormatUint(p.cutoff, 10), "domain": p.domain,
		})
	}
	p.mu.Unlock()
	if !allowed {
		return
	}
	var video, audio frame
	var batch [p1OpeningRecords]frame
	primed := batch[:defaultOpeningRecords]
	if p.openingRecords == p1OpeningRecords {
		primed = batch[:p1OpeningRecords]
	}
	var totals counts
	for i := range primed {
		var started string
		if i == 0 {
			started = "frame-started"
		}
		f, err := p.readFrame(started)
		if err != nil || f.kind == 'E' {
			if p.native != nil && (f.kind == 'E' || errors.Is(err, errMalformedFrame)) {
				p.beginNative(cmd, frame{}, frame{})
			}
			return
		}
		primed[i] = f
		totals.add(f)
		if f.kind == 'V' && totals.video == 1 {
			if p.native == nil && !f.key {
				return
			}
			video = f
		}
		if f.kind == 'A' && totals.audio == 1 {
			if p.native == nil && len(f.payload) < 960 {
				return
			}
			audio = f
		}
	}
	p.mu.Lock()
	if p.retired {
		p.mu.Unlock()
		return
	}
	p.trace("received", message{"count": len(primed)})
	p.mu.Unlock()
	if p.p1Trial != nil && !p.p1Trial.matchesOpening(primed) {
		p.beginNative(cmd, frame{}, frame{})
		return
	}
	if p.raw != nil {
		// Consume the exact original scoped opening relay without widening its
		// format. Only the owned decoded presentation records reach the SDK.
		if !video.key || video.pts != 0 || audio.aux != 0 || len(audio.payload) < nativePCMBytes ||
			(p.raw.position == nil && !bytes.Equal(audio.payload[:nativePCMBytes], p.raw.staged[1].payload)) {
			p.beginNative(cmd, frame{}, frame{})
			return
		}
		if at, ready := p.beginNative(cmd, p.raw.staged[0], p.raw.staged[1]); ready {
			var origin int64
			if p.raw.position != nil {
				origin = p.raw.position.PTS
			}
			if p.roomPlayback != nil {
				p.playRawRoom(at, origin)
			} else {
				p.paceSource(p.raw.next, nil, at, origin)
			}
			p.mu.Lock()
			p.stopNative("paced-output-ended")
			p.mu.Unlock()
		}
		return
	}
	if p.native != nil {
		var media *nativeMedia
		if p.native.rawPCM {
			var err error
			media, err = newNativeMedia(primed, func() (frame, bool) { return p.nextFrame("native-read-started") })
			// Build the opening packet from the cache alone. A bad or
			// incomplete cache fails preflight before entering the SDK.
			audio = frame{}
			if err == nil {
				audio = media.firstPCM()
			}
		}
		if at, ready := p.beginNative(cmd, video, audio); ready {
			if media == nil {
				p.pace(primed[:], at, video.aux)
			} else {
				p.paceNative(media, at, video.aux)
			}
			p.mu.Lock()
			p.stopNative("paced-output-ended")
			p.mu.Unlock()
		}
		return
	}

	step, err := p.steps.ReadByte()
	if err != nil || step != 'S' {
		return
	}
	acceptedAt, accepted := p.accept(cmd, video, audio)
	if !accepted {
		return
	}
	if p.mode == "paced" || p.mode == "paced-block" || p.paceTimer != nil {
		p.pace(primed[:], acceptedAt, video.aux)
		return
	}
	p.continueMedia(&totals)
}

func (p *peer) accept(cmd command, video, audio frame) (uint64, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if video.payload == nil || audio.payload == nil {
		p.reply(cmd, "unknown", message{"sent": "unknown", "spent": false})
		return 0, false
	}
	now, allowed := p.authorize(cmd)
	if !allowed {
		return 0, false
	}
	p.spent, p.outcome = true, "sent"
	// The synthetic sink consumes the raw pair only after this cutoff check.
	p.trace("accepted", message{
		"at": strconv.FormatUint(now, 10), "cutoff": strconv.FormatUint(p.cutoff, 10), "domain": p.domain,
		"videoHash": digest(video.payload), "videoPts": video.pts, "videoDts": video.aux,
		"audioHash": digest(audio.payload[:960]), "audioPts": audio.pts, "audioSample": audio.aux,
	})
	if p.mode != "drop" {
		p.reply(cmd, "sent", message{"outcome": p.outcome, "sent": true, "spent": true})
	}
	return now, true
}

func (p *peer) nextFrame(started string) (frame, bool) {
	p.mu.Lock()
	ready := p.native == nil || (p.native.settled && p.outcome == "sent" && !p.native.stopping &&
		(p.native.owner == nil || p.native.owner.available()))
	credited := !p.retired && ready && issueCredit('N')
	if !p.retired && ready && !credited {
		p.continuation.stop("source-credit")
	}
	if credited && p.native != nil && p.native.rawPCM {
		p.trace("native-raw-credit", nil)
	}
	p.mu.Unlock()
	if !credited {
		return frame{}, false
	}
	f, err := p.readFrame(started)
	if err != nil || f.kind == 'E' {
		p.mu.Lock()
		if err != nil {
			p.continuation.stop("source-read")
		} else {
			p.continuation.stop("source-eof")
		}
		p.mu.Unlock()
	}
	return f, err == nil
}

func (p *peer) continueMedia(totals *counts) {
	for i := 1; ; i++ {
		step, err := p.steps.ReadByte()
		if err != nil || step != 'N' {
			return
		}
		f, ok := p.nextFrame("")
		if !ok {
			return
		}
		p.mu.Lock()
		if p.retired {
			p.mu.Unlock()
			return
		}
		if f.kind == 'E' {
			p.trace("eof", message{"index": i, "video": totals.video, "audio": totals.audio, "samples": totals.samples})
			p.mu.Unlock()
			return
		}
		totals.add(f)
		p.trace("continued", message{"index": i})
		p.mu.Unlock()
	}
}

func main() {
	if rawOpeningTrial && len(os.Args) >= 2 && os.Args[1] == "--verify-raw-source-fd9" {
		if len(os.Args) == 2 {
			os.Exit(rawProbe("1:1"))
		}
		if len(os.Args) == 3 {
			for _, aspect := range rawProfile.SampleAspects {
				if os.Args[2] == aspect {
					os.Exit(rawProbe(aspect))
				}
			}
		}
		os.Exit(2)
	}
	if rawSDKProbe != nil && len(os.Args) == 2 && os.Args[1] == "--verify-raw-sdk" {
		os.Exit(rawSDKProbe())
	}
	if len(os.Args) == 2 && os.Args[1] == "--print-linux-clock" {
		sample, err := linuxClock()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_ = json.NewEncoder(os.Stdout).Encode(message{"domain": sample.domain, "ns": strconv.FormatUint(sample.ns, 10)})
		return
	}
	isolatedReplies := len(os.Args) == 5 && os.Args[4] == "--control-fd6"
	if len(os.Args) != 4 && !isolatedReplies {
		os.Exit(2)
	}
	if (p1VendorTrial || rawOpeningTrial) && (!isolatedReplies || os.Args[3] != localNativeMode) {
		os.Exit(2)
	}
	generation, err := strconv.Atoi(os.Args[1])
	if err != nil || generation <= 0 {
		os.Exit(2)
	}
	if os.Args[3] == localNativeMode {
		if !isolatedReplies || os.Args[2] != "--linux-boottime" || os.Getenv(localStartupEnv) == "" {
			os.Exit(2)
		}
		os.Exit(runLocalNative(generation, linuxClock, linuxNativePacing, openLocalNativeService, nil, diagnosticBoottime))
	}
	var replies *os.File
	if isolatedReplies {
		replies, err = publisherReplyPipe()
		if err != nil {
			os.Exit(1)
		}
		defer replies.Close()
	}
	diagnostics, finish := startDiagnostics(os.Stderr)
	if err := syscall.SetNonblock(demandFD, true); err != nil {
		diagnostics <- message{"kind": "startup-error", "error": err.Error()}
		finish()
		os.Exit(1)
	}
	defer finish()
	p := peer{generation: generation, incarnation: rand.Text(), clock: selectClock(os.Args[2]), mode: os.Args[3],
		media: os.NewFile(3, "media"), steps: bufio.NewReader(os.NewFile(5, "synthetic gates")), diagnostics: diagnostics}
	if replies != nil {
		p.control = replies
	}
	if p.mode == "reblocked-fake" || p.mode == "reblocked-held" || p.mode == "reblocked-owned-held" {
		// Scratch integration control. The ordinary paths never acquire a
		// native connection. Fake calls verify what would cross the sink.
		push := func(f frame) int {
			p.mu.Lock()
			p.trace("fake-native-payload", message{"track": string(f.kind), "pts": f.pts, "aux": f.aux,
				"bytes": len(f.payload), "hash": digest(f.payload)})
			p.mu.Unlock()
			if f.kind == 'V' {
				return 1
			}
			return 0
		}
		if p.mode == "reblocked-owned-held" {
			if !isolatedReplies {
				p.trace("startup-error", message{"error": "owned HTTP fixture requires FD 6"})
				return
			}
			stop, err := attachHTTPFixtureOwner(&p, push)
			if err != nil {
				p.trace("startup-error", message{"error": err.Error()})
				return
			}
			defer stop()
		} else {
			p.native = &nativePublisher{rawPCM: true, calls: sdkCalls{video: push, audio: push, disconnect: func() int { return 0 }}}
		}
	}
	if p.mode == "paced-real" {
		if os.Args[2] != "--linux-boottime" {
			diagnostics <- message{"kind": "startup-error", "error": "absolute pacing requires the Linux clock domain"}
			finish()
			os.Exit(1)
		}
		ctx, stopPacing := context.WithCancel(context.Background())
		timer, closeTimer, err := newPaceTimer(ctx)
		if err != nil {
			stopPacing()
			diagnostics <- message{"kind": "startup-error", "error": err.Error()}
			finish()
			os.Exit(1)
		}
		p.paceTimer, p.stopPacing = timer, stopPacing
		defer stopPacing()
		defer closeTimer()
	}
	p.serveCommands(os.Stdin, isolatedReplies)
}

func (p *peer) serveCommands(input io.Reader, isolatedReplies bool) {
	commands := bufio.NewScanner(input)
	commands.Buffer(make([]byte, 1024), 4096)
	for commands.Scan() {
		var cmd command
		if json.Unmarshal(commands.Bytes(), &cmd) == nil {
			if isolatedReplies && (p.mode == "noisy-control" || p.mode == "noisy-control-expiry") && !writeFixtureDiagnostics(cmd) {
				os.Exit(1)
			}
			p.command(cmd)
		}
	}
}

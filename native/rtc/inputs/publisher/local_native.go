package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const localNativeMode = "--native-local"
const localNativeInputFD = 7

type localNativeInput struct {
	AppID   string `json:"appId"`
	Channel string `json:"channel"`
	UID     string `json:"uid"`
	Token   string `json:"token"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

type localNativeService func(context.Context, nativeConnectionScope, localNativeInput) (func() (nativeConnectionOps, error), func() error, error)
type localNativeFixture func(*localStartupGate, nativeConnectionScope, nativeConnectionOps) nativeConnectionOps

var openLocalNativeService localNativeService // Only the explicit linked build supplies this.

var rawSDKProbe func() int

var localAppID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var localChannel = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
var localToken = regexp.MustCompile(`^[!-~]+$`)

func readLocalNativeInput() (localNativeInput, error) {
	const maxSize = 4096
	invalid := errors.New("invalid private local sender input")
	var stat syscall.Stat_t
	flags, _, flagErr := syscall.Syscall(syscall.SYS_FCNTL, localNativeInputFD, syscall.F_GETFL, 0)
	if syscall.Fstat(localNativeInputFD, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG ||
		stat.Mode&0o077 != 0 || stat.Uid != uint32(os.Geteuid()) || stat.Size <= 0 || stat.Size > maxSize ||
		flagErr != 0 || flags&syscall.O_ACCMODE != syscall.O_RDONLY {
		return localNativeInput{}, invalid
	}
	file := os.NewFile(localNativeInputFD, "private local sender input")
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, maxSize+1))
	if err != nil || len(raw) > maxSize || int64(len(raw)) != stat.Size {
		return localNativeInput{}, invalid
	}
	parser := json.NewDecoder(bytes.NewReader(raw))
	parser.DisallowUnknownFields()
	var input localNativeInput
	if parser.Decode(&input) != nil || parser.Decode(new(any)) != io.EOF {
		return localNativeInput{}, invalid
	}
	uid, err := strconv.ParseUint(input.UID, 10, 32)
	if err != nil || uid == 0 || input.UID != strconv.FormatUint(uid, 10) ||
		!localAppID.MatchString(input.AppID) || !localChannel.MatchString(input.Channel) ||
		!localToken.MatchString(input.Token) || input.Width <= 0 || input.Width > math.MaxInt32 ||
		input.Height <= 0 || input.Height > math.MaxInt32 {
		return localNativeInput{}, invalid
	}
	return input, nil
}

// All inherited descriptors and the clock are checked before service or
// connection acquisition. The separate test executable injects logical pacing.
func runLocalNative(generation int, clock openingClock, timer func(*peer) (func(), error), open localNativeService,
	fixture localNativeFixture, continuationClock func() (uint64, error)) int {
	diagnostics, finish := startDiagnostics(os.Stderr)
	defer finish()
	note := func(kind string) {
		select {
		case diagnostics <- message{"kind": kind, "generation": generation}:
		default:
		}
	}
	note("local-native-entry")
	if os.Getenv("BILI_RENEW_FD") == "10" {
		if validatePublisherPipe(10, true) != nil || validatePublisherPipe(10, false) != nil {
			return 2
		}
		// Only this process may exchange grants. Decoders inherit the source FD alone.
		syscall.CloseOnExec(10)
	}
	if generation <= 0 || clock == nil || timer == nil || open == nil {
		return 2
	}
	for _, input := range []struct {
		fd     int
		writes bool
	}{{0, false}, {3, false}, {demandFD, true}, {publisherReplyFD, true}} {
		if validatePublisherPipe(input.fd, input.writes) != nil {
			return 2
		}
	}
	note("local-native-descriptors")
	input, err := readLocalNativeInput()
	if err != nil {
		return 2
	}
	note("local-native-input")
	sample, err := clock()
	if err != nil || !strings.HasPrefix(sample.domain, "linux-boottime:") {
		return 2
	}
	note("local-native-clock")
	if syscall.SetNonblock(demandFD, true) != nil {
		return 2
	}
	replies, err := openLocalPublisherReplies(publisherReplyFD)
	if err != nil {
		return 2
	}
	defer replies.Close()
	media := os.NewFile(3, "media")
	defer media.Close()
	p := peer{generation: generation, incarnation: rand.Text(), clock: clock, mode: localNativeMode,
		media: media, diagnostics: diagnostics, control: replies}
	stopTimer, err := timer(&p)
	if err != nil {
		return 2
	}
	defer stopTimer()
	note("local-native-pacing")
	const prepareBound = openingPreparationLimit
	leaveBound := time.Second
	closeBound := 2 * time.Second
	scope := nativeConnectionScope{p.generation, p.incarnation}
	parent := context.Background()
	var startup *localStartupGate
	var firstStop *startupStopTrace
	sameTrack := os.Getenv("BILI_SAME_TRACK_NEUTRAL") == "1"
	if (fixture != nil || p1VendorTrial || rawOpeningTrial) && os.Getenv(localStartupEnv) == "" {
		return 2
	}
	if raw := os.Getenv(localStartupEnv); raw != "" {
		var startupClock func() (uint64, error)
		if sameTrack {
			startupClock = continuationClock
		}
		gate, stop, err := readLocalStartup(raw, scope, sample, clock, prepareBound, startupClock, diagnostics)
		if err != nil {
			return 2
		}
		defer stop.Close()
		defer gate.cancel()
		if !gate.admit() {
			gate.closeReceipt(replies, "not-acquired")
			return 1
		}
		if strings.HasPrefix(gate.input.ID, localProfilePrefix) || len(gate.input.Profile) != 0 {
			p.openingRecords = trialOpeningRecordCount(gate.input, input)
			if !sameTrack || fixture != nil || p.openingRecords == 0 {
				gate.closeReceipt(replies, "not-acquired")
				return 2
			}
		}
		if rawOpeningTrial && (!sameTrack || p.openingRecords != p1OpeningRecords) {
			gate.closeReceipt(replies, "not-acquired")
			return 2
		}
		if p1VendorTrial {
			if p.openingRecords != p1OpeningRecords {
				gate.closeReceipt(replies, "not-acquired")
				return 2
			}
			p.p1Trial = approvedP1VendorProfile
		}
		gate.report = func(stage string) {
			_ = json.NewEncoder(replies).Encode(message{"event": "opening-status", "startupId": gate.input.ID,
				"generation": generation, "domain": sample.domain, "stage": stage})
		}
		startup, parent = gate, gate.ctx
		firstStop = gate.firstStop
	}
	if sameTrack {
		if startup == nil || (p.openingRecords != p1OpeningRecords && (input.Width != 320 || input.Height != 180)) || fixture != nil {
			return 2
		}
		p.neutral = newNeutralAuthority(clock, sample.domain, int(localStartupStopFD))
		p.neutral.cutoff = startup.cutoff
		p.neutral.p1Trial = p.p1Trial
		if rawOpeningTrial {
			if p.openingRecords != p1OpeningRecords {
				startup.closeReceipt(replies, "not-acquired")
				return 2
			}
			size := rawSize{input.Width, input.Height}
			plan, target := size.verifiedRawPlan(verifiedProfileID(startup.input))
			sourceLife := parent
			if rawProfile.usesGenerationLifetime() {
				// The decoder stays owned after startup expires. Its prime
				// still observes startup and FD 8 still revokes its lifetime.
				sourceLife = startup.sourceLife
			}
			p.raw, err = openRawMedia(sourceLife, parent, plan, target)
			if err != nil {
				if parent.Err() == nil && !errors.Is(err, rawCloseUnconfirmed) && !errors.Is(err, context.DeadlineExceeded) {
					startup.report("decoder-refused")
				}
				if !errors.Is(err, rawCloseUnconfirmed) {
					startup.closeReceipt(replies, "not-acquired")
				}
				return 2
			}
			defer p.raw.source.Close()
			if rawProfile.RoomPlaybackControls && rawProfile.usesGenerationLifetime() {
				p.roomPlayback = newRawRoomPlayback(startup.sourceLife, p.raw, plan)
			}
			defer func() {
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				p.raw.close(ctx)
			}()
			p.neutral.raw = &p.raw.color
			if !startup.admit() {
				ctx, cancel := context.WithTimeout(context.Background(), leaveBound)
				defer cancel()
				if p.raw.close(ctx) {
					startup.closeReceipt(replies, "not-acquired")
				}
				return 1
			}
			note("raw-source-primed")
		}
		p.continuationClock = continuationClock
		leaveBound, closeBound = 3*time.Second, 6*time.Second
	}
	if startup != nil {
		startup.report("rtc-warmup")
	}
	note("local-native-authorized")
	owner, err := startNativeConnection(parent, scope, prepareBound, leaveBound, func() (nativeConnectionOps, error) {
		if startup != nil && !startup.admit() {
			return nativeConnectionOps{}, errLocalStartup
		}
		note("local-native-service-entry")
		build, release, err := open(parent, scope, input)
		if err != nil || build == nil || release == nil {
			return nativeConnectionOps{}, errors.New("could not initialize local sender")
		}
		note("local-native-service-ready")
		if startup != nil && !startup.admit() {
			return nativeConnectionOps{releaseService: release}, errLocalStartup
		}
		ops, err := build()
		if err == nil && fixture != nil {
			ops = fixture(startup, scope, ops)
		}
		if startup != nil {
			ops = startup.guard(ops, scope)
		}
		if p.neutral != nil {
			ops.startNeutral = p.neutral.start
		}
		// A successful Retire includes shutdown of this child's service.
		ops.releaseService = release
		return ops, err
	}, firstStop)
	if err != nil {
		return 1
	}
	ctx, cancel := context.WithTimeout(parent, prepareBound)
	err = owner.waitReady(ctx)
	cancel()
	if err == nil && startup != nil && !startup.admit() {
		err = errLocalStartup
	}
	if err == nil {
		err = owner.attach(&p)
	}
	if err == nil {
		p.mu.Lock()
		p.trace("local-native-ready", nil)
		p.mu.Unlock()
		go func() {
			<-owner.done
			if owner.closedEvidence().confirmed() {
				p.mu.Lock()
				p.trace("local-native-closed", nil)
				p.mu.Unlock()
			}
		}()
		p.serveCommands(os.Stdin, true)
	}
	p.cancelRawPlayback()
	if p.neutral != nil {
		firstStop.finish("local", "control-end")
		p.neutral.cancel()
	}
	p.mu.Lock()
	c := p.continuation
	c.stop("control-end")
	p.mu.Unlock()
	owner.requestStop(errNativeClosing)
	ctx, cancel = context.WithTimeout(context.Background(), closeBound)
	defer cancel()
	closed, closeErr := owner.waitClosed(ctx)
	rawClosed := p.closeRawPlayback(ctx)
	c.finish(closeErr == nil && closed.confirmed() && rawClosed)
	if startup != nil && p.permit == "" {
		nativeCleanup := "unconfirmed"
		if closeErr == nil && closed.confirmed() && rawClosed {
			nativeCleanup = "confirmed"
		}
		startup.closeReceipt(replies, nativeCleanup)
	}
	if err != nil || closeErr != nil || !closed.confirmed() || !rawClosed {
		return 1
	}
	return 0
}

func linuxNativePacing(p *peer) (func(), error) {
	ctx, stop := context.WithCancel(context.Background())
	timer, closeTimer, err := newPaceTimer(ctx)
	if err != nil {
		stop()
		return nil, err
	}
	p.paceTimer, p.stopPacing = timer, stop
	return func() { stop(); closeTimer() }, nil
}

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"syscall"
	"time"
)

type nativeConnectionScope struct {
	generation  int
	incarnation string
}

type nativeConnectionEvent uint16

const (
	nativeConnected nativeConnectionEvent = 1 << iota
	nativeVideoPublished
	nativeAudioPublished
	nativeDisconnected
	nativeConnectionLost
	nativeAudioUnpublished
	nativeVideoUnpublished
	nativeUnexpectedDisconnect
	nativeConnectionFailure
	nativeReconnecting
	nativeTokenExpired
)

func (event nativeConnectionEvent) lossKind() string {
	switch event {
	case nativeDisconnected:
		return "left-channel"
	case nativeConnectionLost:
		return "connection-lost"
	case nativeAudioUnpublished:
		return "audio-unpublished"
	case nativeVideoUnpublished:
		return "video-unpublished"
	case nativeUnexpectedDisconnect:
		return "unexpected-disconnect"
	case nativeConnectionFailure:
		return "connection-failure"
	case nativeReconnecting:
		return "reconnecting"
	case nativeTokenExpired:
		return "token-expired"
	}
	return ""
}

func (event nativeConnectionEvent) lifecycleEvent() nativeConnectionEvent {
	if event != nativeDisconnected && event.lossKind() != "" {
		return nativeConnectionLost
	}
	return event
}

type nativeConnectionOps struct {
	register                            func(func(nativeConnectionScope, nativeConnectionEvent)) error
	registerLocal                       func() error
	admitConnect                        func() bool
	connect, publishVideo, publishAudio func() int
	renewToken                          func(string) int
	release                             func()
	releaseService                      func() error
	calls                               sdkCalls
	startNeutral                        func(*preparedNativeConnection, sdkCalls)
}

func (ops nativeConnectionOps) hasConnectionOperations() bool {
	return ops.register != nil || ops.registerLocal != nil || ops.connect != nil || ops.publishVideo != nil ||
		ops.publishAudio != nil || ops.release != nil || ops.calls.video != nil ||
		ops.calls.audio != nil || ops.calls.disconnect != nil || ops.calls.videoGuard != nil
}

type nativeCloseEvidence struct {
	finished, released                      bool
	disconnectAttempted, disconnectReturned bool
	disconnectCode                          int
	disconnected                            bool
}

func (e nativeCloseEvidence) confirmed() bool {
	return e.finished && e.released &&
		(!e.disconnectAttempted || e.disconnectReturned && e.disconnectCode == 0 && e.disconnected)
}

var errNativeClosing = errors.New("native connection is closing")
var errNativeConnectionLost = errors.New("owned native connection or track lost")

type sendSlot struct {
	sendDone    chan struct{}
	sendEntered bool
}

// The worker serializes acquisition, setup, disconnect and release. Callback
// handlers only record evidence. The media reservation keeps a native send
// exclusive with cleanup without holding either lock across an SDK call.
type preparedNativeConnection struct {
	scope                    nativeConnectionScope
	connectEntered           bool // Used only by the lifecycle worker.
	mu                       sync.Mutex
	wake                     chan struct{}
	ready, stopping, done    chan struct{}
	stopErr                  error
	armed, seen              nativeConnectionEvent
	prepared, attached, lost bool
	sendSlot
	pictureSlot   sendSlot
	calls         sdkCalls
	closeEvidence nativeCloseEvidence
	continuation  *nativeContinuation
	firstStop     *startupStopTrace
}

func startNativeConnection(parent context.Context, scope nativeConnectionScope, prepareTimeout, disconnectTimeout time.Duration,
	build func() (nativeConnectionOps, error), firstStop ...*startupStopTrace) (*preparedNativeConnection, error) {
	if scope.generation <= 0 || scope.incarnation == "" || prepareTimeout <= 0 || disconnectTimeout <= 0 || build == nil {
		return nil, errors.New("native connection requires an exact scope, bounded phases and a factory")
	}
	o := &preparedNativeConnection{
		scope: scope, wake: make(chan struct{}, 1),
		ready: make(chan struct{}), stopping: make(chan struct{}), done: make(chan struct{}),
	}
	if len(firstStop) != 0 {
		o.firstStop = firstStop[0]
	}
	ctx, cancel := context.WithTimeout(parent, prepareTimeout)
	endWatch := context.AfterFunc(ctx, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		if !o.prepared {
			o.stopLocked(ctx.Err())
		}
	})
	go o.run(ctx, func() { endWatch(); cancel() }, disconnectTimeout, build)
	return o, nil
}

func (o *preparedNativeConnection) stopLocked(err error) {
	if o.stopErr == nil {
		if reason, ok := err.(neutralStop); ok && reason != "fd8" {
			o.firstStop.finish("neutral", string(reason))
		} else if ok {
			o.firstStop.finish("local", "fd8")
		} else {
			o.firstStop.finish("local", "owner-stop")
		}
		o.stopErr = err
		close(o.stopping)
	}
}

func (o *preparedNativeConnection) requestStop(err error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.stopLocked(err)
}

func (o *preparedNativeConnection) observe(scope nativeConnectionScope, event nativeConnectionEvent) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if scope != o.scope {
		return
	}
	if reason := event.lossKind(); reason != "" && o.armed&nativeConnected != 0 {
		o.continuation.loss(reason)
	}
	event = event.lifecycleEvent()
	if event == nativeDisconnected && o.armed&nativeDisconnected != 0 {
		o.seen |= event
	} else if (o.stopErr == nil || o.sendEntered || o.pictureSlot.sendEntered) && o.armed&nativeConnected != 0 &&
		(event == nativeConnectionLost || event == nativeDisconnected) {
		o.lost = true
		o.stopLocked(errNativeConnectionLost)
	} else if o.stopErr == nil && o.armed&event != 0 {
		o.seen |= event
	} else {
		return
	}
	select {
	case o.wake <- struct{}{}:
	default:
	}
}

func (o *preparedNativeConnection) preparation(ctx context.Context) error {
	if o.stopErr != nil {
		return o.stopErr
	}
	return ctx.Err()
}

func (o *preparedNativeConnection) arm(ctx context.Context, event nativeConnectionEvent) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if err := o.preparation(ctx); err != nil {
		return err
	}
	o.armed |= event
	return nil
}

func (o *preparedNativeConnection) waitEvent(ctx context.Context, want nativeConnectionEvent, stopping <-chan struct{}) error {
	for {
		o.mu.Lock()
		err := ctx.Err()
		if stopping != nil && o.stopErr != nil {
			err = o.stopErr
		}
		found := o.seen&want == want
		o.mu.Unlock()
		if err != nil || found {
			return err
		}
		select {
		case <-o.wake:
		case <-ctx.Done():
		case <-stopping:
		}
	}
}

func runNativeLifecycle(call func() error) (err error) {
	err = errors.New("native lifecycle call panicked")
	defer func() { _ = recover() }()
	return call()
}

func (o *preparedNativeConnection) setup(ctx context.Context, ops nativeConnectionOps) error {
	if ops.register == nil || ops.connect == nil || ops.publishVideo == nil || ops.publishAudio == nil ||
		ops.calls.video == nil || ops.calls.audio == nil || ops.calls.disconnect == nil || ops.release == nil {
		return errors.New("incomplete native connection binding")
	}
	if err := o.arm(ctx, 0); err != nil {
		return err
	}
	if err := runNativeLifecycle(func() error { return ops.register(o.observe) }); err != nil {
		return err
	}
	if ops.registerLocal != nil {
		if err := o.arm(ctx, 0); err != nil {
			return err
		}
		if err := runNativeLifecycle(ops.registerLocal); err != nil {
			return err
		}
	}
	step := func(name string, event nativeConnectionEvent, call func() int) error {
		if err := o.arm(ctx, event); err != nil {
			return err
		}
		if event == nativeConnected {
			if ops.admitConnect != nil && !ops.admitConnect() {
				return errLocalStartup
			}
			o.connectEntered = true
		}
		code, returned := invokeSDK(call)
		if !returned {
			return fmt.Errorf("%s did not return", name)
		}
		if code != 0 {
			return fmt.Errorf("%s returned %d", name, code)
		}
		return nil
	}
	if err := step("Connect", nativeConnected, ops.connect); err != nil {
		return err
	}
	if err := o.waitEvent(ctx, nativeConnected, o.stopping); err != nil {
		return err
	}
	if err := step("PublishVideo", nativeVideoPublished, ops.publishVideo); err != nil {
		return err
	}
	if err := step("PublishAudio", nativeAudioPublished, ops.publishAudio); err != nil {
		return err
	}
	if ops.startNeutral != nil {
		ops.startNeutral(o, ops.calls)
	}
	if err := o.waitEvent(ctx, nativeVideoPublished|nativeAudioPublished, o.stopping); err != nil {
		return err
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if err := o.preparation(ctx); err != nil {
		return err
	}
	o.prepared, o.calls = true, ops.calls
	close(o.ready)
	return nil
}

func (o *preparedNativeConnection) run(ctx context.Context, endPreparation func(), disconnectTimeout time.Duration,
	build func() (nativeConnectionOps, error)) {
	var ops nativeConnectionOps
	var noWrapper bool
	err := o.arm(ctx, 0)
	acquisitionAttempted := err == nil
	if acquisitionAttempted {
		err = runNativeLifecycle(func() (err error) {
			ops, err = build()
			// Only a normal refusal with no connection operations establishes
			// that there is no wrapper to release ahead of the service.
			noWrapper = err != nil && !ops.hasConnectionOperations()
			return err
		})
		if err == nil {
			err = o.setup(ctx, ops)
		}
	}
	if err != nil {
		o.requestStop(err)
	}
	endPreparation()
	if err == nil && os.Getenv("BILI_RENEW_FD") == "10" {
		o.serveRenewals(ops.renewToken)
	}
	<-o.stopping
	o.mu.Lock()
	// Stop prevents either reservation from entering after this snapshot.
	sound, picture := o.sendSlot, o.pictureSlot
	disconnect := o.connectEntered
	o.mu.Unlock()
	for _, slot := range []sendSlot{sound, picture} {
		if slot.sendEntered {
			<-slot.sendDone
		}
	}
	result := nativeCloseEvidence{released: !acquisitionAttempted, disconnectAttempted: disconnect}
	if disconnect {
		leaveCtx, cancel := context.WithTimeout(context.Background(), disconnectTimeout)
		o.mu.Lock()
		o.armed |= nativeDisconnected
		o.mu.Unlock()
		result.disconnectCode, result.disconnectReturned = invokeSDK(ops.calls.disconnect)
		if result.disconnectReturned && result.disconnectCode == 0 {
			result.disconnected = o.waitEvent(leaveCtx, nativeDisconnected, nil) == nil
		}
		cancel()
	}
	if ops.release != nil {
		result.released = runNativeLifecycle(func() error {
			ops.release()
			if ops.releaseService != nil {
				return ops.releaseService()
			}
			return nil
		}) == nil
	} else if noWrapper && ops.releaseService != nil {
		// A refused startup still owns the initialized service. Releasing it
		// is not evidence of a prepared connection's exact retirement.
		_ = runNativeLifecycle(ops.releaseService)
	}
	result.finished = true
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closeEvidence = result
	close(o.done)
}

// One private duplex descriptor belongs to this publisher for its lifetime. The
// lifecycle worker owns RenewToken and finishes it before disconnect or release.
func (o *preparedNativeConnection) serveRenewals(renew func(string) int) {
	if renew == nil || validatePublisherPipe(10, true) != nil || syscall.SetNonblock(10, true) != nil {
		o.requestStop(errNativeConnectionLost)
		return
	}
	pipe := os.NewFile(10, "rtc-renewal")
	defer pipe.Close()
	tokens := make(chan string)
	go func() {
		defer close(tokens)
		scanner := bufio.NewScanner(pipe)
		scanner.Buffer(make([]byte, 1024), 8192)
		for scanner.Scan() {
			select {
			case tokens <- scanner.Text():
			case <-o.stopping:
				return
			}
		}
	}()
	for {
		select {
		case <-o.stopping:
			return
		case token, ok := <-tokens:
			if !ok || !o.available() || len(token) < 4 {
				o.requestStop(errNativeConnectionLost)
				return
			}
			code, returned := invokeSDK(func() int { return renew(token) })
			if !returned {
				o.requestStop(errNativeConnectionLost)
				return
			}
			if err := pipe.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
				o.requestStop(errNativeConnectionLost)
				return
			}
			// A refused replacement leaves the prior grant in force.
			var reply byte
			if code == 0 {
				reply = 1
			}
			if _, err := pipe.Write([]byte{reply}); err != nil {
				o.requestStop(errNativeConnectionLost)
				return
			}
		}
	}
}

func (o *preparedNativeConnection) waitReady(ctx context.Context) error {
	select {
	case <-o.ready:
	case <-o.stopping:
	case <-ctx.Done():
		return ctx.Err()
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.stopErr
}

func (o *preparedNativeConnection) waitClosed(ctx context.Context) (nativeCloseEvidence, error) {
	select {
	case <-o.done:
		return o.closedEvidence(), nil
	case <-ctx.Done():
		return o.closedEvidence(), ctx.Err()
	}
}

func (o *preparedNativeConnection) closedEvidence() nativeCloseEvidence {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.closeEvidence
}

func (o *preparedNativeConnection) attach(p *peer) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.prepared || o.attached || o.stopErr != nil || p.native != nil || p.retired || p.released ||
		o.scope != (nativeConnectionScope{p.generation, p.incarnation}) {
		return errors.New("native connection unavailable for this generation")
	}
	o.attached = true
	p.native = &nativePublisher{calls: o.calls, rawPCM: true, owner: o}
	return nil
}

func (o *preparedNativeConnection) available() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.prepared && o.stopErr == nil
}

func (o *preparedNativeConnection) reserveSend(slot *sendSlot) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.prepared || o.stopErr != nil || slot.sendDone != nil {
		return false
	}
	slot.sendDone = make(chan struct{})
	return true
}

// Called with the fresh admission sample and both locks held. Release the
// locks before invoking the SDK, which can call back synchronously.
func (o *preparedNativeConnection) enterSendLocked(slot *sendSlot) bool {
	if o.stopErr != nil || slot.sendDone == nil || slot.sendEntered {
		return false
	}
	slot.sendEntered = true
	return true
}

// The accepted return can qualify only against loss observed through this
// decision, after the post-call clock sample. Cleanup owns the reservation
// after this point, while the peer still holds its verdict lock.
func (o *preparedNativeConnection) finishSend(slot *sendSlot) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.finishSendLocked(slot)
}

func (o *preparedNativeConnection) finishSendLocked(slot *sendSlot) bool {
	close(slot.sendDone)
	slot.sendDone = nil
	slot.sendEntered = false
	return o.lost
}

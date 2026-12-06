package main

import (
	"context"
	"time"
)

// The protected HTTP fixture exercises the same prepared owner as a native
// connection. Only the SDK calls and callbacks are substituted.
func attachHTTPFixtureOwner(p *peer, push func(frame) int) (func(), error) {
	scope := nativeConnectionScope{generation: p.generation, incarnation: p.incarnation}
	build := func() (nativeConnectionOps, error) {
		var observe func(nativeConnectionScope, nativeConnectionEvent)
		callback := func(event nativeConnectionEvent) func() int {
			return func() int {
				observe(scope, event)
				return 0
			}
		}
		return nativeConnectionOps{
			register: func(onEvent func(nativeConnectionScope, nativeConnectionEvent)) error {
				observe = onEvent
				return nil
			},
			connect:      callback(nativeConnected),
			publishVideo: callback(nativeVideoPublished),
			publishAudio: callback(nativeAudioPublished),
			release:      func() {},
			calls: sdkCalls{
				video: push, audio: push, disconnect: callback(nativeDisconnected),
			},
		}, nil
	}
	const bound = time.Second
	owner, err := startNativeConnection(context.Background(), scope, bound, bound, build)
	if err != nil {
		return nil, err
	}
	stop := func() {
		owner.requestStop(errNativeClosing)
		ctx, cancel := context.WithTimeout(context.Background(), bound)
		defer cancel()
		_, _ = owner.waitClosed(ctx)
	}
	ctx, cancel := context.WithTimeout(context.Background(), bound)
	defer cancel()
	if err = owner.waitReady(ctx); err == nil {
		err = owner.attach(p)
	}
	if err != nil {
		stop()
		return nil, err
	}
	p.mu.Lock()
	p.trace("fixture-native-ready", nil)
	p.mu.Unlock()
	go func() {
		<-owner.done
		if owner.closedEvidence().confirmed() {
			p.mu.Lock()
			p.trace("fixture-native-closed", nil)
			p.mu.Unlock()
		}
	}()
	return stop, nil
}

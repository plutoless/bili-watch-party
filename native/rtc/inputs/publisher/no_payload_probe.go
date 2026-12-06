package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

type noPayloadInput struct {
	AppID     string `json:"appId"`
	Token     string `json:"token"`
	Channel   string `json:"channel"`
	UID       string `json:"uid"`
	PrepareMS int64  `json:"prepareMs"`
	LeaveMS   int64  `json:"leaveMs"`
	CloseMS   int64  `json:"closeMs"`
}

type probeBounds struct{ prepare, leave, close time.Duration }

func (input noPayloadInput) bounds() probeBounds {
	return probeBounds{time.Duration(input.PrepareMS) * time.Millisecond,
		time.Duration(input.LeaveMS) * time.Millisecond, time.Duration(input.CloseMS) * time.Millisecond}
}

func readNoPayloadInput(src io.Reader) (noPayloadInput, error) {
	const maxInput = 4096
	invalid := errors.New("invalid private lifecycle probe input")
	var input noPayloadInput
	raw, err := io.ReadAll(io.LimitReader(src, maxInput+1))
	if err != nil || len(raw) > maxInput {
		return input, invalid
	}
	parser := json.NewDecoder(bytes.NewReader(raw))
	parser.DisallowUnknownFields()
	if err := parser.Decode(&input); err != nil || parser.Decode(new(any)) != io.EOF {
		return noPayloadInput{}, invalid
	}
	uid, err := strconv.ParseUint(input.UID, 10, 32)
	if err != nil || uid == 0 || input.UID != strconv.FormatUint(uid, 10) ||
		input.AppID == "" || input.Token == "" || input.Channel == "" {
		return noPayloadInput{}, invalid
	}
	for _, ms := range []int64{input.PrepareMS, input.LeaveMS, input.CloseMS} {
		if ms <= 0 || ms > math.MaxInt64/int64(time.Millisecond) {
			return noPayloadInput{}, invalid
		}
	}
	return input, nil
}

type noPayloadEvent struct {
	Kind string `json:"kind"`
	Code *int   `json:"code,omitempty"`
}

type noPayloadResult struct {
	Readiness      string           `json:"readiness"`
	Events         []noPayloadEvent `json:"events"`
	Dropped        int              `json:"droppedEvents"`
	SourceAttempts int32            `json:"sourceAttempts"`
	closeEvidence  nativeCloseEvidence
}

// No peer or media descriptors are involved. The exact connection owner is
// exercised through preparation and retirement only, with source calls denied.
func runNoPayloadProbe(ctx context.Context, scope nativeConnectionScope, bounds probeBounds,
	build func() (nativeConnectionOps, error)) noPayloadResult {
	var result noPayloadResult
	var mu sync.Mutex
	events := make([]noPayloadEvent, 0, 32)
	dropped := 0
	record := func(kind string, code *int) {
		mu.Lock()
		defer mu.Unlock()
		if len(events) == cap(events) {
			dropped++
			return
		}
		events = append(events, noPayloadEvent{kind, code})
	}
	wrap := func(kind string, invoke func() int) func() int {
		if invoke == nil {
			return nil
		}
		return func() int {
			code := invoke()
			record(kind, &code)
			return code
		}
	}
	var sourceAttempts atomic.Int32
	denySource := func(frame) int {
		sourceAttempts.Add(1)
		return -1
	}
	owner, err := startNativeConnection(ctx, scope, bounds.prepare, bounds.leave, func() (nativeConnectionOps, error) {
		ops, err := build()
		if err != nil {
			return ops, err
		}
		register := ops.register
		if register != nil {
			ops.register = func(emit func(nativeConnectionScope, nativeConnectionEvent)) error {
				return register(func(actual nativeConnectionScope, event nativeConnectionEvent) {
					if actual == scope {
						kind := map[nativeConnectionEvent]string{
							nativeConnected: "connected", nativeVideoPublished: "video-published",
							nativeAudioPublished: "audio-published", nativeDisconnected: "disconnected",
							nativeConnectionLost: "connection-lost",
						}[event.lifecycleEvent()]
						if kind != "" {
							record(kind, nil)
						}
						emit(actual, event)
					}
				})
			}
		}
		ops.connect = wrap("connect-return", ops.connect)
		ops.publishVideo = wrap("publish-video-return", ops.publishVideo)
		ops.publishAudio = wrap("publish-audio-return", ops.publishAudio)
		ops.calls.disconnect = wrap("disconnect-return", ops.calls.disconnect)
		ops.calls.video, ops.calls.audio = denySource, denySource
		if release := ops.release; release != nil {
			ops.release = func() {
				release()
				record("owned-release-return", nil)
			}
		}
		return ops, nil
	})
	if err == nil {
		err = owner.waitReady(ctx)
	}
	result.Readiness = "failed"
	switch {
	case err == nil:
		result.Readiness = "ready"
	case errors.Is(err, context.DeadlineExceeded):
		result.Readiness = "timeout"
	case errors.Is(err, context.Canceled):
		result.Readiness = "canceled"
	}
	if owner != nil {
		owner.requestStop(errNativeClosing)
		closeCtx, cancel := context.WithTimeout(context.Background(), bounds.close)
		result.closeEvidence, _ = owner.waitClosed(closeCtx)
		cancel()
	}
	mu.Lock()
	defer mu.Unlock()
	result.Events = append([]noPayloadEvent(nil), events...)
	result.Dropped = dropped
	result.SourceAttempts = sourceAttempts.Load()
	return result
}

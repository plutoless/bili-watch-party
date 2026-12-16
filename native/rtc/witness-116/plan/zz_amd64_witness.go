//go:build bili_amd64_witness && bili_decoded_production && raw_opening_trial && agora_native && linux && amd64 && cgo

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

func offlineNetwork() bool {
	interfaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	loopback := false
	for _, device := range interfaces {
		flags := device.Flags & (net.FlagUp | net.FlagLoopback)
		if device.Name == "lo" {
			loopback = flags == net.FlagUp|net.FlagLoopback
		} else if flags&net.FlagUp != 0 {
			return false
		}
	}
	return loopback
}

// Run the positioned production decoder on the synthetic 686.05 s qualification
// fixture. The independent oracle compares its staged I420 picture with the GOP.
func inspectSteppedPicture(sample int64) error {
	pts, valid := pcmPTS(sample)
	if !offlineNetwork() || !valid || sample <= 0 {
		return errors.New("invalid offline sample")
	}
	video := rawVideoPlan{aspect: "1:1", endPTS: 686050000, rawSize: rawSize{1280, 720}}
	source, err := openRawMedia(context.Background(), context.Background(), video, &rawRecovery{pts, sample})
	if err != nil {
		return err
	}
	defer source.source.Close()
	first := source.staged[0]
	fmt.Printf("%d %s %d\n", first.pts, digest(first.payload), source.staged[1].aux)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if !source.close(ctx) {
		return errors.New("decoder did not close")
	}
	return nil
}

func init() {
	if len(os.Args) == 3 && os.Args[1] == "--inspect-stepped-picture" {
		sample, err := strconv.ParseInt(os.Args[2], 10, 64)
		if err == nil {
			err = inspectSteppedPicture(sample)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "synthetic positioned decoder", sample, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	real := openLocalNativeService
	openLocalNativeService = func(ctx context.Context, scope nativeConnectionScope, input localNativeInput) (func() (nativeConnectionOps, error), func() error, error) {
		if !offlineNetwork() ||
			input.AppID != "11111111111111111111111111111111" ||
			input.Token != "offline-constructor-only" {
			return nil, nil, errors.New("offline proof requires loopback and inert app identity")
		}
		build, closeService, err := real(ctx, scope, input)
		if err != nil {
			return nil, closeService, err
		}
		return func() (nativeConnectionOps, error) {
				ops, err := build()
				if err != nil {
					return ops, err
				}
				maps, err := os.ReadFile("/proc/self/maps")
				if err != nil || !strings.Contains(string(maps), " /opt/bili-rtc/libagora_rtc_sdk.so\n") {
					return ops, errors.New("proof did not map the pinned App SDK library")
				}
				fmt.Fprintln(os.Stderr, `{"kind":"proof-sdk-mapped","member":"libagora_rtc_sdk.so"}`)
				var emit func(nativeConnectionScope, nativeConnectionEvent)
				ops.register = func(callback func(nativeConnectionScope, nativeConnectionEvent)) error {
					emit = callback
					return nil
				}
				ops.registerLocal = nil
				event := func(value nativeConnectionEvent) func() int {
					return func() int { emit(scope, value); return 0 }
				}
				ops.connect = event(nativeConnected)
				ops.publishVideo = event(nativeVideoPublished)
				ops.publishAudio = event(nativeAudioPublished)
				ops.calls.disconnect = event(nativeDisconnected)
				video, audio := ops.calls.video, ops.calls.audio
				var source bool
				log := func(f frame, code int, hash string) int {
					d := message{"kind": "real-local-sdk", "phase": "hold", "track": string(f.kind),
						"hash": hash, "bytes": len(f.payload), "pts": f.pts, "sample": f.aux,
						"code": code, "generation": scope.generation, "sdkTimestamp": f.sdkTimestamp}
					if source {
						d["phase"] = "source"
						if now, err := diagnosticBoottime(); err == nil {
							d["atNs"] = strconv.FormatUint(now, 10)
						}
					}
					if f.color != nil {
						d["width"], d["height"], d["matrix"], d["level"] = f.color.width, f.color.height, f.color.matrix, f.color.level
					}
					data, _ := json.Marshal(d)
					fmt.Fprintln(os.Stderr, string(data))
					return code
				}
				ops.calls.video = func(f frame) int {
					if f.kind == 'V' {
						source = true
					}
					return log(f, video(f), digest(f.payload))
				}
				ops.calls.audio = func(f frame) int { return log(f, audio(f), digest(f.payload)) }
				return ops, nil
			}, func() error {
				err := closeService()
				data, _ := json.Marshal(message{"kind": "proof-service-close", "generation": scope.generation, "ok": err == nil})
				fmt.Fprintln(os.Stderr, string(data))
				return err
			}, nil
	}
}

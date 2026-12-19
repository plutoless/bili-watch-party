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
	"sync"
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

// Time the two production decoder lanes concurrently, through the second
// staged picture and PCM block. The live receipt did not identify a lane.
func measureLateSeek(size rawSize) error {
	if !offlineNetwork() || !size.allowed() {
		return errors.New("invalid offline geometry")
	}
	source := os.NewFile(rawSourceFD, "synthetic movie")
	defer source.Close()
	const pts, sample = int64(672_000_000), int64(672 * 48000)
	plan := rawVideoPlan{aspect: "1:1", endPTS: 686050000, rawSize: size}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	var wg sync.WaitGroup
	defer func() { cancel(); wg.Wait() }()
	picturesOut, pcmOut := make(chan frame, 1), make(chan frame, 1)
	video, audio := picturesOut, pcmOut
	begin := time.Now()
	wg.Add(2)
	go func() {
		defer wg.Done()
		defer close(picturesOut)
		readRawVideo(ctx, source, picturesOut, plan, pts, pts-1_000_000)
	}()
	go func() {
		defer wg.Done()
		defer close(pcmOut)
		readRecoveryAudio(ctx, source, pcmOut, sample)
	}()
	var pictures, blocks int
	for video != nil || audio != nil {
		select {
		case f, ok := <-video:
			if !ok || pictures == 0 && f.pts > pts || pictures == 1 && f.pts <= pts {
				return errors.New("missing covering pictures")
			}
			pictures++
			if pictures == 2 {
				fmt.Printf("video=%dms ", time.Since(begin).Milliseconds())
				video = nil
			}
		case f, ok := <-audio:
			if !ok || f.aux != sample+int64(blocks)*nativeSamples {
				return errors.New("missing exact PCM block")
			}
			blocks++
			if blocks == 2 {
				fmt.Printf("audio=%dms ", time.Since(begin).Milliseconds())
				audio = nil
			}
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	fmt.Println()
	return nil
}

func init() {
	if len(os.Args) == 3 && os.Args[1] == "--measure-late-seek" {
		var size rawSize
		if _, err := fmt.Sscanf(os.Args[2], "%dx%d", &size.width, &size.height); err != nil {
			os.Exit(1)
		}
		if err := measureLateSeek(size); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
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
				// Run the real offline mixer so the SDK consumes queued PCM.
				publishAudio := ops.publishAudio
				ops.publishAudio = func() int {
					if code := publishAudio(); code != 0 {
						return code
					}
					return event(nativeAudioPublished)()
				}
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

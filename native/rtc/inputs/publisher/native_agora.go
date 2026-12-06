//go:build agora_native && linux && (arm64 || amd64) && cgo

package main

import (
	"errors"

	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
)

// Connection setup, publish callbacks, OnDisconnected and object destruction
// belong to the connection owner. This binding only holds that prepared scope.
func bindAgoraSender(connection *rtc.RtcConnection, width, height int) (*nativePublisher, error) {
	if connection == nil || width <= 0 || height <= 0 {
		return nil, errors.New("an owned Agora connection and source dimensions are required")
	}
	return &nativePublisher{calls: sdkCalls{
		video: func(f frame) int {
			kind := rtc.VideoFrameTypeDeltaFrame
			if f.key {
				kind = rtc.VideoFrameTypeKeyFrame
			}
			fps := 0
			if f.kind == 'N' {
				fps = 24
			}
			return connection.PushVideoEncodedData(f.payload, &rtc.EncodedVideoFrameInfo{
				CodecType: rtc.VideoCodecTypeH264, Width: width, Height: height,
				FrameType: kind, FramesPerSecond: fps, DecodeTimeMs: f.aux / 1000, PresentTimeMs: f.pts / 1000,
			})
		},
		audio:      func(f frame) int { return connection.PushAudioPcmData(f.payload, 48_000, 1, f.pts/1000) },
		disconnect: connection.Disconnect,
		videoGuard: pinnedAgoraVideoGuard,
	}}, nil
}

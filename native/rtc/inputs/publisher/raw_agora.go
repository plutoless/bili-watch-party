//go:build agora_native && linux && (arm64 || amd64) && cgo

package main

import (
	"errors"
	"fmt"

	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
)

func agoraRawFrame(f frame) *rtc.ExternalVideoFrame {
	color := f.color
	return &rtc.ExternalVideoFrame{
		Type: rtc.VideoBufferRawData, Format: rtc.VideoPixelI420, Buffer: f.payload,
		Stride: color.width, Height: color.height, Timestamp: f.sdkTimestamp,
		ColorSpace: rtc.ColorSpaceType{PrimariesId: color.primaries, TransferId: color.transfer,
			MatrixId: color.matrix, RangeId: color.level},
	}
}

func bindAgoraRawSender(connection *rtc.RtcConnection, width, height int) (*nativePublisher, error) {
	size := rawSize{width, height}
	if connection == nil || !size.allowed() {
		return nil, errors.New("raw encoder requires its approved display size")
	}
	if connection.SetVideoEncoderConfiguration(&rtc.VideoEncoderConfiguration{
		CodecType: rtc.VideoCodecTypeH264, Width: width, Height: height, Framerate: rawFPS,
		Bitrate: -1, MinBitrate: -1, DegradePreference: rtc.DegradeDisabled,
	}) != 0 {
		return nil, errors.New("raw encoder configuration refused")
	}
	return &nativePublisher{calls: sdkCalls{
		video: func(f frame) int {
			if f.color == nil || f.color.rawSize != size || len(f.payload) != size.bytes() {
				return -1
			}
			code := connection.PushVideoFrame(agoraRawFrame(f))
			// The raw IVideoFrameSender API returns zero on successful send.
			// Keep the encoded sender's existing internal success convention.
			if code == 0 {
				return 1
			}
			if code < 0 {
				return 0
			}
			return -2
		},
		audio: func(f frame) int { return connection.PushAudioPcmData(f.payload, 48_000, 1, f.sdkTimestamp) },
		pcmState: func(clear bool) (pcmState, bool) {
			sent, dropped, queued, ok := connection.RoomPCMState(clear)
			return pcmState{sent: sent, dropped: dropped, queued: queued}, ok
		},
		disconnect: connection.Disconnect,
	}}, nil
}

func init() {
	if rawOpeningTrial {
		rawSDKProbe = probeAgoraRaw
	}
}

// One connection object and local tracks, with zero Connect, Publish or media
// calls. The diagnostic is limited to an isolated namespace and inert ID.
func probeAgoraRaw() int {
	config := rtc.NewAgoraServiceConfig()
	config.AppId, config.EnableVideo, config.IdleMode = "11111111111111111111111111111111", true, false
	if rtc.Initialize(config) != 0 {
		return 1
	}
	defer rtc.Release()
	build := agoraConnectionFactory(nativeConnectionScope{}, agoraJoin{width: rawWidth, height: rawHeight})
	ops, err := build()
	if ops.release != nil {
		defer ops.release()
	}
	if err != nil || ops.calls.video == nil || ops.calls.audio == nil {
		return 1
	}
	fmt.Println("linked raw track and PCM track configured without connect or publish")
	return 0
}

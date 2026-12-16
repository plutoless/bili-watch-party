//go:build agora_native && linux && (arm64 || amd64) && cgo

package main

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
)

type agoraJoin struct {
	channel, uid, token string
	width, height       int
}

var agoraChildConnectionClaimed atomic.Bool

// The caller owns the initialized process service and invokes this explicitly.
// One fresh wrapper owns one PCM track and one encoded H.264 track. The
// generation releases only this wrapper and the resources it created.
func startAgoraConnection(ctx context.Context, scope nativeConnectionScope, join agoraJoin,
	prepareTimeout, disconnectTimeout time.Duration) (*preparedNativeConnection, error) {
	if join.channel == "" || join.uid == "" || join.uid == "0" || join.token == "" || join.width <= 0 || join.height <= 0 {
		return nil, errors.New("explicit Agora channel, user, authorization and dimensions are required")
	}
	return startNativeConnection(ctx, scope, prepareTimeout, disconnectTimeout, agoraConnectionFactory(scope, join))
}

func agoraConnectionFactory(scope nativeConnectionScope, join agoraJoin) func() (nativeConnectionOps, error) {
	return func() (nativeConnectionOps, error) {
		// The pinned wrapper routes callbacks via native handle lookup. Keep a
		// single acquisition per child so a later generation cannot reuse it.
		if !agoraChildConnectionClaimed.CompareAndSwap(false, true) {
			return nativeConnectionOps{}, errors.New("this child already owns an Agora connection attempt")
		}
		config := &rtc.RtcConnectionConfig{
			ClientRole: rtc.ClientRoleBroadcaster, ChannelProfile: rtc.ChannelProfileLiveBroadcasting,
		}
		publish := rtc.NewRtcConPublishConfig()
		publish.AudioScenario, publish.AudioProfile = rtc.AudioScenarioDefault, rtc.AudioProfileMusicStandard
		publish.IsPublishAudio, publish.IsPublishVideo = true, true
		publish.AudioPublishType, publish.VideoPublishType = rtc.AudioPublishTypePcm, rtc.VideoPublishTypeEncodedImage
		if rawOpeningTrial {
			publish.VideoPublishType = rtc.VideoPublishTypeYuv
		}
		connection := rtc.NewRtcConnection(config, publish)
		if connection == nil {
			return nativeConnectionOps{}, errors.New("could not create an owned Agora connection")
		}
		ops := nativeConnectionOps{
			connect:      func() int { return connection.Connect(join.token, join.channel, join.uid) },
			publishVideo: connection.PublishVideo,
			publishAudio: connection.PublishAudio,
			release:      connection.Release,
			renewToken:   connection.RenewToken,
		}
		local := connection.GetLocalUser()
		if local == nil {
			return ops, errors.New("owned Agora connection has no local user")
		}
		sender, err := bindAgoraSender(connection, join.width, join.height)
		if rawOpeningTrial {
			sender, err = bindAgoraRawSender(connection, join.width, join.height)
		}
		if err != nil {
			return ops, err
		}
		ops.calls = sender.calls
		var localObserver *rtc.LocalUserObserver
		ops.register = func(emit func(nativeConnectionScope, nativeConnectionEvent)) error {
			connObserver, observer := agoraObservers(connection, local, scope, join.channel, join.uid, emit)
			localObserver = observer
			if code := connection.RegisterObserver(connObserver); code != 0 {
				return fmt.Errorf("RegisterObserver returned %d", code)
			}
			return nil
		}
		ops.registerLocal = func() error {
			if code := connection.RegisterLocalUserObserver(localObserver); code != 0 {
				return fmt.Errorf("RegisterLocalUserObserver returned %d", code)
			}
			return nil
		}
		return ops, nil
	}
}

func agoraObservers(connection *rtc.RtcConnection, local *rtc.LocalUser, scope nativeConnectionScope, channel, uid string,
	emit func(nativeConnectionScope, nativeConnectionEvent)) (*rtc.RtcConnectionObserver, *rtc.LocalUserObserver) {
	const (
		connectedState    = 3
		disconnectedState = 1
		leftChannel       = 5
	)
	lost := func(actual *rtc.RtcConnection, event nativeConnectionEvent) {
		if actual == connection {
			emit(scope, event)
		}
	}
	fromLocal := func(actual *rtc.LocalUser, event nativeConnectionEvent) {
		if actual == local {
			emit(scope, event)
		}
	}
	return &rtc.RtcConnectionObserver{
		OnConnected: func(actual *rtc.RtcConnection, info *rtc.RtcConnectionInfo, _ int) {
			if actual == connection && info != nil &&
				info.State == connectedState && info.ChannelId == channel && info.LocalUserId == uid {
				emit(scope, nativeConnected)
			}
		},
		OnDisconnected: func(actual *rtc.RtcConnection, info *rtc.RtcConnectionInfo, reason int) {
			if actual != connection || info == nil ||
				(info.ChannelId != "" && info.ChannelId != channel) || (info.LocalUserId != "" && info.LocalUserId != uid) {
				return
			}
			if info.State == disconnectedState && reason == leftChannel {
				emit(scope, nativeDisconnected)
			} else {
				emit(scope, nativeUnexpectedDisconnect)
			}
		},
		OnConnectionLost: func(actual *rtc.RtcConnection, _ *rtc.RtcConnectionInfo) {
			lost(actual, nativeConnectionLost)
		},
		OnConnectionFailure: func(actual *rtc.RtcConnection, _ *rtc.RtcConnectionInfo, _ int) {
			lost(actual, nativeConnectionFailure)
		},
		OnReconnecting: func(actual *rtc.RtcConnection, _ *rtc.RtcConnectionInfo, _ int) {
			lost(actual, nativeReconnecting)
		},
		OnTokenPrivilegeDidExpire: func(actual *rtc.RtcConnection) { lost(actual, nativeTokenExpired) },
	}, &rtc.LocalUserObserver{
		// v2.4.20 drops the native track handles. The exact fresh local user
		// has one track and one publication attempt of each corresponding type.
		OnAudioTrackPublishSuccess: func(actual *rtc.LocalUser, _ *rtc.LocalAudioTrack) {
			fromLocal(actual, nativeAudioPublished)
		},
		OnVideoTrackPublishSuccess: func(actual *rtc.LocalUser, _ *rtc.LocalVideoTrack) {
			fromLocal(actual, nativeVideoPublished)
		},
		OnAudioTrackUnpublished: func(actual *rtc.LocalUser, _ *rtc.LocalAudioTrack) {
			fromLocal(actual, nativeAudioUnpublished)
		},
		OnVideoTrackUnpublished: func(actual *rtc.LocalUser, _ *rtc.LocalVideoTrack) {
			fromLocal(actual, nativeVideoUnpublished)
		},
	}
}

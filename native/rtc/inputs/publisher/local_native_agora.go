//go:build agora_native && linux && (arm64 || amd64) && cgo

package main

import (
	"context"
	"errors"

	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
)

func init() {
	openLocalNativeService = func(_ context.Context, scope nativeConnectionScope, input localNativeInput) (func() (nativeConnectionOps, error), func() error, error) {
		config := rtc.NewAgoraServiceConfig()
		config.AppId, config.EnableVideo, config.IdleMode = input.AppID, true, false
		config.AudioScenario = rtc.AudioScenarioDefault
		if rtc.Initialize(config) != 0 {
			return nil, nil, errors.New("could not initialize native service")
		}
		join := agoraJoin{channel: input.Channel, uid: input.UID, token: input.Token, width: input.Width, height: input.Height}
		closeService := func() error {
			if rtc.Release() != 0 {
				return errors.New("could not release native service")
			}
			return nil
		}
		return agoraConnectionFactory(scope, join), closeService, nil
	}
}

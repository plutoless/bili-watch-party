// Disposable sender-only experiment for #189. Never calls Connect.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"os"
	"testing"
	"time"

	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
)

const ms = time.Millisecond
const W, H = 1280, 720

var yuv [60][]byte
var pcm [200][]byte

func source() {
	for n := range yuv {
		b := make([]byte, W*H*3/2)
		for i := range b {
			b[i] = 128
		}
		for row := 0; row < H; row++ {
			for col := 0; col < W; col++ {
				b[row*W+col] = byte(24 + ((col/16 + row/16 + n*2) % 192))
			}
		}
		yuv[n] = b
	}
	for n := range pcm {
		b := make([]byte, 960)
		for i := 0; i < 480; i++ {
			binary.LittleEndian.PutUint16(b[2*i:], uint16(int16((i%48-24)*(100+10*(n%23)))))
		}
		pcm[n] = b
	}
}
func check(code int) {
	if code != 0 {
		panic(code)
	}
}
func TestOffline(t *testing.T) {
	source()
	cfg := rtc.NewAgoraServiceConfig()
	cfg.AppId = "00000000000000000000000000000000"
	cfg.EnableVideo = true
	cfg.IdleMode = false
	cfg.AudioScenario = rtc.AudioScenarioDefault
	check(rtc.Initialize(cfg))
	defer rtc.Release()
	p := rtc.NewRtcConPublishConfig()
	p.AudioScenario, p.AudioProfile = rtc.AudioScenarioDefault, rtc.AudioProfileMusicStandard
	p.IsPublishAudio, p.IsPublishVideo = true, true
	p.AudioPublishType, p.VideoPublishType = rtc.AudioPublishTypePcm, rtc.VideoPublishTypeYuv
	c := rtc.NewRtcConnection(&rtc.RtcConnectionConfig{ClientRole: rtc.ClientRoleBroadcaster, ChannelProfile: rtc.ChannelProfileLiveBroadcasting}, p)
	if c == nil {
		panic("connection")
	}
	defer c.Release()
	check(c.SetVideoEncoderConfiguration(&rtc.VideoEncoderConfiguration{CodecType: rtc.VideoCodecTypeH264, Width: W, Height: H, Framerate: 30, Bitrate: -1, MinBitrate: -1, DegradePreference: rtc.DegradeDisabled}))
	check(c.PublishVideo())
	check(c.PublishAudio())
	time.Sleep(240 * ms)

	pub, err := bindAgoraRawSender(c, W, H)
	if err != nil {
		t.Fatal(err)
	}

	scenario := os.Getenv("SCENARIO")
	if scenario != "normal" && scenario != "read" && scenario != "return" {
		t.Fatal("unknown scenario")
	}
	m := roomFixture(t, 60, 200, 33333, false)
	m.color = rawColor{rawSize: rawSize{W, H}, primaries: 1, matrix: 1, transfer: 1, level: 1}
	vid := make(chan frame, 60)
	for i := range 60 {
		vid <- frame{kind: 'V', pts: int64(i) * 1000000 / 30, payload: yuv[i], color: &m.color}
	}
	close(vid)
	m.staged[0], m.nextVideo = <-vid, <-vid
	pictures := make(chan frame)
	m.coverageChanged = make(chan struct{}, 1)
	m.video.frames = pictures
	var out bytes.Buffer
	peer := reserveWorker(t, m, new(mixer), &out)
	peer.native.calls = pub.calls
	base := c.ProbePCM()
	encoded := c.ProbeEncoded()
	var audioCalls, pictureCalls, burst int
	var prev, recoveryStart time.Time
	var maxInterval time.Duration
	begin := time.Now()
	sourceVideo := make(chan frame)
	go func() {
		defer close(sourceVideo)
		for f := range vid {
			if scenario == "read" && f.pts == 500000 {
				time.Sleep(time.Until(begin.Add(time.Second)))
			}
			select {
			case sourceVideo <- f:
			case <-m.ctx.Done():
				return
			}
		}
	}()
	go bufferRaw(m.ctx, sourceVideo, pictures, readAhead{30, 1000000}, m)
	peer.native.calls.audio = func(f frame) int {
		f.payload = pcm[f.aux/480]
		audioCalls++
		return pub.calls.audio(f)
	}
	peer.native.calls.video = func(f frame) int {
		pictureCalls++
		now := time.Now()
		if !prev.IsZero() {
			maxInterval = max(maxInterval, now.Sub(prev))
		}
		prev = now
		if !recoveryStart.IsZero() && now.Sub(recoveryStart) < 100*ms {
			burst++
		}
		if scenario == "read" && f.pts == 500000 {
			recoveryStart = now
			burst++
		}
		result := pub.calls.video(f)
		if scenario == "return" && f.pts == 500000 {
			time.Sleep(500 * ms)
			recoveryStart = time.Now()
		}
		return result
	}
	peer.playRawRoom(1_000_000_000, 0)
	elapsed := time.Since(begin)
	final := c.ProbePCM()
	time.Sleep(180 * ms)
	fmt.Printf("RESULT scenario=%s calls=%d consumed=%d missed=%d dropped=%d pictures=%d encoded=%d recovery100ms=%d maxGapMs=%d elapsedMs=%d\n", scenario, audioCalls, final.Sent-base.Sent, final.Miss-base.Miss, final.Dropped-base.Dropped, pictureCalls, c.ProbeEncoded()-encoded, burst, maxInterval.Milliseconds(), elapsed.Milliseconds())
	if audioCalls != 200 || final.Sent-base.Sent != 200 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
		t.Fatalf("incomplete playback %s", &out)
	}
}

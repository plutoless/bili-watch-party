package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"
)

var direct193 = os.Getenv("ARM") == "B"

// Compressed pictures stay in MP4 decode order. The two lanes share the
// original epoch. Pass original PTS through the record for observation.
func readDirect193(ctx context.Context, source *os.File, out chan<- frame, plan rawVideoPlan) error {
	cmd := exec.CommandContext(ctx, "./video")
	cmd.ExtraFiles = []*os.File{source}
	r, w, err := os.Pipe()
	if err != nil {
		return err
	}
	defer r.Close()
	cmd.Stdout = w
	err = cmd.Start()
	w.Close()
	if err != nil {
		return err
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	reader := peer{media: r}
	first := true
	color := rawColor{rawSize: plan.rawSize, primaries: 1, transfer: 1, matrix: 1, level: 1}
	last := int64(-10000000)
	for {
		f, err := reader.readFrame("")
		if err != nil {
			return err
		}
		if f.kind == 'E' {
			return cmd.Wait()
		}
		if f.kind != 'V' || f.aux <= last || (first && (!f.key || f.pts != 0)) {
			return invalidRaw
		}
		first = false
		last = f.aux
		f.color = &color
		if !putRaw(ctx, out, f) {
			return ctx.Err()
		}
	}
}

type testGrant struct{ App, Channel, Token, UID string }

func TestComparison193(t *testing.T) {
	const W, H = 1280, 720
	input := bufio.NewReader(os.Stdin)
	live := os.Getenv("LIVE") == "yes"
	grant := testGrant{App: "00000000000000000000000000000000"}
	if live {
		line, err := input.ReadBytes('\n')
		if err != nil || json.Unmarshal(line, &grant) != nil || grant.Token == "" || grant.Channel == "" || grant.UID == "" {
			t.Fatal("missing test grant")
		}
	}
	cfg := rtc.NewAgoraServiceConfig()
	cfg.AppId = grant.App
	cfg.EnableVideo = true
	cfg.IdleMode = false
	cfg.AudioScenario = rtc.AudioScenarioDefault
	if rtc.Initialize(cfg) != 0 {
		t.Fatal("init")
	}
	defer rtc.Release()
	pc := rtc.NewRtcConPublishConfig()
	pc.AudioScenario, pc.AudioProfile = rtc.AudioScenarioDefault, rtc.AudioProfileMusicStandard
	pc.IsPublishAudio, pc.IsPublishVideo = true, true
	pc.AudioPublishType, pc.VideoPublishType = rtc.AudioPublishTypePcm, rtc.VideoPublishTypeYuv
	if direct193 {
		pc.VideoPublishType = rtc.VideoPublishTypeEncodedImage
		pc.VideoEncodedImageSenderOptions.CcMode = rtc.VideoSendCcEnabled
		pc.VideoEncodedImageSenderOptions.CodecType = rtc.VideoCodecTypeH264
		pc.VideoEncodedImageSenderOptions.TargetBitrate = 5000
	}
	c := rtc.NewRtcConnection(&rtc.RtcConnectionConfig{ClientRole: rtc.ClientRoleBroadcaster, ChannelProfile: rtc.ChannelProfileLiveBroadcasting}, pc)
	if c == nil {
		t.Fatal("connection")
	}
	defer c.Release()
	var pub *nativePublisher
	var err error
	if direct193 {
		black, err := os.ReadFile("./hold.264")
		if err != nil {
			t.Fatal(err)
		}
		pub = &nativePublisher{calls: sdkCalls{
			video: func(f frame) int {
				key := rtc.VideoFrameTypeDeltaFrame
				if f.kind == 'N' {
					f.payload = black
					f.key = true
				}
				if f.key {
					key = rtc.VideoFrameTypeKeyFrame
				}
				return c.PushVideoEncodedData(f.payload, &rtc.EncodedVideoFrameInfo{CodecType: rtc.VideoCodecTypeH264, Width: W, Height: H, FrameType: key})
			},
			audio: func(f frame) int { return c.PushAudioPcmData(f.payload, 48000, 1, f.sdkTimestamp) },
			pcmState: func() (pcmState, bool) {
				sent, drop, q, ok := c.RoomPCMState()
				return pcmState{sent: sent, dropped: drop, queued: q}, ok
			},
			disconnect: c.Disconnect,
		}}
	} else {
		pub, err = bindAgoraRawSender(c, W, H)
		if err != nil {
			t.Fatal(err)
		}
	}
	src, err := os.Open("av.mp4")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m, err := prepareRawMedia(ctx, ctx, src, rawVideoPlan{aspect: "1:1", rawSize: rawSize{W, H}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer m.cancel()
	if live {
		ready := make(chan struct{}, 1)
		observer := &rtc.RtcConnectionObserver{OnConnected: func(_ *rtc.RtcConnection, _ *rtc.RtcConnectionInfo, _ int) {
			select {
			case ready <- struct{}{}:
			default:
			}
		}}
		if c.RegisterObserver(observer) != 0 || c.Connect(grant.Token, grant.Channel, grant.UID) != 0 {
			t.Fatal("join")
		}
		defer func() { c.Disconnect(); time.Sleep(350 * time.Millisecond) }()
		select {
		case <-ready:
		case <-time.After(12 * time.Second):
			t.Fatal("join timeout")
		}
	}
	if c.PublishVideo() != 0 || c.PublishAudio() != 0 {
		t.Fatal("publish")
	}
	time.Sleep(250 * time.Millisecond)
	var out bytes.Buffer
	p := reserveWorker(t, m, new(mixer), &out)
	p.native.calls = pub.calls
	o := p.native.owner
	o.ready = make(chan struct{})
	close(o.ready)
	sample, err := linuxClock()
	if err != nil {
		t.Fatal(err)
	}
	neutral := newNeutralAuthority(linuxClock, sample.domain, p.neutral.stopFD)
	neutral.raw = &m.color
	neutral.owner = o
	p.neutral = neutral
	go func() {
		defer close(neutral.done)
		reason := neutral.emit(o, pub.calls)
		fmt.Printf("AB neutral-end %s\n", reason)
	}()
	fmt.Printf("AB prepared direct=%v\n", direct193)
	if live {
		msg, e := input.ReadString('\n')
		if e != nil || msg != "GO\n" {
			t.Fatal("missing release")
		}
	} else {
		time.Sleep(1100 * time.Millisecond)
	}
	if !neutral.handoff(fmt.Sprint(sample.ns + uint64(10*time.Second))) {
		t.Fatal("neutral failed")
	}
	// Arm E compares the decoded control against an audio master clock.
	// Only the existing continuous 48 kHz source from zero is supported.
	// Never use the PCM count as a PTS across seeks or authored gaps.
	audioClock := os.Getenv("ARM") == "E"
	stall := !live && os.Getenv("STALL_PCM") == "yes"
	base := c.ProbePCM()
	if audioClock || stall {
		fmt.Printf("AB audio-clock=%t stall=%t initialQueue=%d\n", audioClock, stall, base.Q)
	}
	var video, audio, refused atomic.Int64
	start := time.Now()
	p.native.calls.video = func(f frame) int {
		if audioClock || stall {
			// FIFO acceptance does not imply playback. Subtract neutral audio
			// still queued at the handoff, just like finishFIFOAudio.
			s := c.ProbePCM()
			progress := func() int64 {
				return int64(max(0, s.Sent-base.Sent-base.Q)) * 10_000
			}
			for audioClock && progress() < f.pts {
				select {
				case <-p.roomPlayback.ctx.Done():
					return 0
				case <-time.After(time.Duration(min(int64(10_000), f.pts-progress())) * time.Microsecond):
				}
				s = c.ProbePCM()
			}
			if s.Dropped != base.Dropped {
				refused.Add(1)
				return 0
			}
			if n := video.Load() + 1; !live || n%24 == 0 {
				fmt.Printf("AB clock %d %d %d %d\n", n, time.Since(start).Microseconds(), f.pts, progress())
			}
		}
		n := video.Add(1)
		t0 := time.Since(start)
		rc := pub.calls.video(f)
		if rc != 1 {
			refused.Add(1)
		}
		if n <= 4 || n%6 == 0 || rc != 1 {
			fmt.Printf("AB v %d %d %d %d %d %d\n", n, t0.Microseconds(), f.pts, f.aux, (time.Since(start) - t0).Microseconds(), rc)
		}
		return rc
	}
	p.native.calls.audio = func(f frame) int {
		n := audio.Add(1)
		if stall && n == 201 {
			time.Sleep(time.Until(start.Add(5 * time.Second)))
		}
		t0 := time.Since(start)
		rc := pub.calls.audio(f)
		if rc != 0 {
			refused.Add(1)
		}
		if n == 1 || n%10 == 0 || rc != 0 {
			s := c.ProbePCM()
			fmt.Printf("AB a %d %d %d %d %d %d %d %d %d\n", n, t0.Microseconds(), f.pts, (time.Since(start) - t0).Microseconds(), rc, s.Q, s.Sent-base.Sent, s.Miss-base.Miss, s.Dropped-base.Dropped)
		}
		return rc
	}
	clk, _ := p.clock()
	if live {
		timer := time.AfterFunc(106*time.Second, p.roomPlayback.cancel)
		defer timer.Stop()
	}
	fmt.Printf("AB begin %d queue=%d\n", time.Now().UnixMilli(), base.Q)
	p.playRawRoom(clk.ns, 0)
	fmt.Printf("AB done video=%d audio=%d refusals=%d ms=%d\n", video.Load(), audio.Load(), refused.Load(), time.Since(start).Milliseconds())
	if !live && (audioClock || stall) {
		end := c.ProbePCM()
		if end.Q != 0 || end.Dropped != base.Dropped || int64(end.Sent-base.Sent-base.Q) != audio.Load() {
			t.Fatal("incomplete PCM drain")
		}
	}
	if refused.Load() != 0 || (!live && (video.Load() != 144 || audio.Load() < 599 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)))) || live && (audio.Load() < 10400 || video.Load() < 2496) {
		t.Fatal("incomplete")
	}
}

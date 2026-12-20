// Temporary disconnected comparison. reference-build.sh extracts the tagged
// queue workers and I420 converter into the private build directory at run time.
package main

import (
	"fmt"
	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
	"os"
	"sync"
	"time"
)

type observedSender struct {
	c                                         *rtc.RtcConnection
	mode, event                               string
	base                                      rtc.ProbeAudio
	videoQ                                    *rtc.Queue
	start                                     time.Time
	audioN, videoN, admitted, skip            int
	backlog, tooClose, burst, stale, queueAt  int
	prior, resume, firstEvent                 time.Time
	maxSpacing, recovery, firstGood, firstLag int64
	stable                                    int
}

func (s *observedSender) PushAudioPcmData(b []byte, hz, ch int, pts int64) int {
	if s.mode == "timed" || s.mode == "follow" {
		pts = 10000 + int64(s.audioN)*10
	}
	check(s.c.PushAudioPcmData(b, hz, ch, pts))
	s.audioN++
	return 0
}

func (s *observedSender) PushVideoFrame(f *rtc.ExternalVideoFrame) {
	n := s.videoN
	s.videoN++
	at := s.c.ProbePCM()
	played := (at.Sent - s.base.Sent) * 10
	if n == 15 {
		s.queueAt = at.Q * 10
		s.firstEvent = time.Now()
	}
	// The source really has 30 frames/sec. Compare rational slot ends,
	// never queue length, submission count or elapsed wall time.
	expired := (n+1)*1000 <= played*30
	if expired && n > 15 && n < 59 && s.mode == "follow" {
		s.skip++
		return
	}
	if n > 15 && expired {
		s.stale++
	}
	if s.mode == "timed" || s.mode == "follow" {
		f.Timestamp = 10000 + int64(n)*1000/30
	}
	if !s.resume.IsZero() && time.Since(s.resume) < 100*ms {
		s.burst++
	}
	when := time.Now()
	if !s.prior.IsZero() {
		diff := when.Sub(s.prior)
		if diff < time.Second/60 {
			s.tooClose++
		}
		s.maxSpacing = max(s.maxSpacing, diff.Milliseconds())
	}
	s.prior = when
	check(s.c.PushVideoFrame(f))
	s.admitted++
	if n > 15 {
		lead := int64((s.c.ProbePCM().Sent-s.base.Sent)*10 - n*1000/30)
		if s.firstLag == -999 {
			s.firstLag = lead
		}
		if lead >= -34 && lead <= 34 {
			if s.stable == 0 {
				s.firstGood = time.Since(s.firstEvent).Milliseconds()
			}
			s.stable++
			if s.stable == 3 && s.recovery < 0 {
				s.recovery = s.firstGood
			}
		} else {
			s.stable = 0
		}
	}
	var d time.Duration
	if n == 15 {
		switch s.event {
		case "video300":
			d = 300 * ms
		case "video500":
			d = 500 * ms
		}
	}
	if s.event == "repeated" && (n == 15 || n == 30 || n == 45) {
		d = 150 * ms
	}
	if d > 0 {
		time.Sleep(d)
		s.backlog = max(s.backlog, s.videoQ.Size())
		s.resume = time.Now()
	}
}
func compareExample() {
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
	time.Sleep(200 * ms)
	a, v := rtc.NewQueue(10), rtc.NewQueue(20)
	enc := c.ProbeEncoded()
	s := &observedSender{c: c, mode: os.Args[2], event: os.Args[3], base: c.ProbePCM(), videoQ: v, start: time.Now().Add(50 * ms), recovery: -1, firstLag: -999}
	until := func(d time.Duration) { time.Sleep(time.Until(s.start.Add(d))) }
	var wg sync.WaitGroup
	wg.Add(4)
	runReference(s, a, v, &wg)
	go func() {
		defer wg.Done()
		for n, b := range yuv {
			until(time.Duration(n) * time.Second / 30)
			v.Enqueue(&rtc.VideoFrame{Width: W, Height: H, YBuffer: b[:W*H], UBuffer: b[W*H : W*H*5/4], VBuffer: b[W*H*5/4:]})
		}
	}()
	go func() {
		defer wg.Done()
		n := 0
		for tick := 0; n < len(pcm); {
			until(time.Duration(tick) * ms)
			if tick == 500 && s.event == "audio250" {
				until(750 * ms)
			}
			count := 1
			if s.mode != "sample" {
				count = 36 - (n - (c.ProbePCM().Sent - s.base.Sent))
				tick += 50
			} else {
				tick += 10
			}
			for ; count > 0 && n < len(pcm); count-- {
				a.Enqueue(&rtc.AudioFrame{Buffer: pcm[n], SamplesPerChannel: 480, BytesPerSample: 2, Channels: 1, SamplesPerSec: 48000})
				n++
			}
		}
	}()
	if os.Getenv("SAMPLE_VIDEO_ONLY") == "1" {
		wg.Wait()
		time.Sleep(200 * ms)
		end := c.ProbePCM()
		encoded := c.ProbeEncoded() - enc
		if s.mode != "sample" || s.audioN != 200 || s.admitted != 60 || a.Size() != 0 || v.Size() != 0 {
			panic("profile calls")
		}
		fmt.Println("VIDEO", os.Args[4], s.mode, s.event, s.backlog, s.admitted, encoded, s.burst, s.tooClose, s.maxSpacing, s.audioN, end.Sent-s.base.Sent, end.Pushed-s.base.Pushed)
		return
	}
	until(400 * ms)
	before := c.ProbePCM()
	var final rtc.ProbeAudio
	for {
		final = c.ProbePCM()
		if final.Sent-s.base.Sent >= len(pcm) {
			break
		}
		if time.Since(s.start) > 5*time.Second {
			panic(fmt.Sprint("drain timeout ", s.base, final))
		}
		time.Sleep(2 * ms)
	}
	wg.Wait()
	time.Sleep(200 * ms)
	encoded := c.ProbeEncoded() - enc
	if s.admitted+s.skip != 60 || s.audioN != 200 || final.Sent-s.base.Sent != 200 || final.Pushed-s.base.Pushed != 200 || final.Dropped != s.base.Dropped || a.Size() != 0 || v.Size() != 0 || encoded < 1 {
		panic("accounting")
	}
	fmt.Println("REF", os.Args[4], s.mode, s.event, s.queueAt, (final.Miss-before.Miss)*10, s.backlog, s.admitted, s.skip, encoded, s.stale, s.burst, s.tooClose, s.maxSpacing, s.firstLag, s.recovery, final.Sent-s.base.Sent)
}

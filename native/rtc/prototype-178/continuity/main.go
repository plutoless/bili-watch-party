// Disposable sender wake-delay comparison for #178. No Connect or credentials.
package main

import (
	"encoding/binary"
	"fmt"
	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
	"time"
)

func main() {
	cfg := rtc.NewAgoraServiceConfig()
	cfg.AppId = "00000000000000000000000000000000"
	cfg.EnableVideo = true
	cfg.IdleMode = false
	cfg.AudioScenario = rtc.AudioScenarioDefault
	if e := rtc.Initialize(cfg); e != 0 {
		panic(e)
	}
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
	if code := c.PublishAudio(); code != 0 {
		panic(code)
	}
	time.Sleep(150 * time.Millisecond)

	stats := func() (q, s, p, d, m int) {
		n, _ := fmt.Sscanf(c.ProbeStats(), "%d/%d/%d/%d/%d", &q, &s, &p, &d, &m)
		if n != 5 {
			panic("no stats")
		}
		return
	}
	type schedule struct{ reserve, check int }
	modes := []schedule{{1, 10}, {18, 50}}
	fmt.Println("TEST repeat target cadence extra_ms actual_gap_us queue_at_start sent_during_gap missed_during_gap queue_at_end")
	epoch := time.Now()
	for rep := 0; rep < 3; rep++ {
		for k, extra := range []int{0, 50, 100, 150, 250} {
			for which := 0; which < 2; which++ {
				mode := modes[(rep+k+which)%2]
				time.Sleep(80 * time.Millisecond)
				q0, base, p0, d0, _ := stats()
				if q0 != 0 {
					panic("previous audio still queued")
				}
				pts := 1000 + time.Since(epoch).Milliseconds()
				count := 0
				fill := func() {
					q, _, _, _, _ := stats()
					for n := q; n < mode.reserve; n++ {
						pcm := make([]byte, 960)
						for j := 0; j < 480; j++ {
							binary.LittleEndian.PutUint16(pcm[j*2:], uint16((count%18+1)*1000))
						}
						if e := c.PushAudioPcmData(pcm, 48000, 1, pts+int64(count*10)); e != 0 {
							panic(e)
						}
						count++
					}
				}
				// Warm up for 150 ms, then miss one scheduled refill by the same amount.
				start := time.Now()
				for t := 0; t < 150; t += mode.check {
					time.Sleep(time.Until(start.Add(time.Duration(t) * time.Millisecond)))
					fill()
				}
				time.Sleep(time.Until(start.Add(150 * time.Millisecond)))
				fill()
				before, s0, _, _, m0 := stats()
				a := time.Now()
				time.Sleep(time.Duration(mode.check+extra) * time.Millisecond)
				after, s1, _, _, m1 := stats()
				elapsed := time.Since(a).Microseconds()
				fmt.Println("TEST", rep+1, mode.reserve, mode.check, extra, elapsed, before, s1-s0, m1-m0, after)
				fill()
				time.Sleep(240 * time.Millisecond)
				q, sent, p, d, _ := stats()
				if q != 0 || sent-base != count || p-p0 != count || d != d0 {
					panic("accounting mismatch")
				}
			}
		}
	}
}

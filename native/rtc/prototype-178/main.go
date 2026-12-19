// Disposable offline experiment for #178. Deliberately no Connect or credentials.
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
	fmt.Println("STATS queued/sent/pushed/dropped/missed")
	fmt.Println("CASE mode blocks delay_ms elapsed_us before at_cut result after settled continued")
	epoch := time.Now()
	for _, mode := range []string{"stop", "clear", "interrupt", "disable"} {
		for _, trial := range [][2]int{{18, 0}, {18, 50}, {18, 110}, {18, 220}, {1, 0}, {2, 0}, {5, 0}} {
			count, d := trial[0], trial[1]
			before := c.ProbeStats()
			a := time.Now()
			for n := 1; n <= count; n++ {
				pcm := make([]byte, 960)
				for j := 0; j < 480; j++ {
					binary.LittleEndian.PutUint16(pcm[j*2:], uint16(n*1000))
				}
				if e := c.PushAudioPcmData(pcm, 48000, 1, 1000+int64(a.Sub(epoch)/time.Millisecond)+int64(n-1)*10); e != 0 {
					panic(e)
				}
			}
			time.Sleep(time.Duration(d) * time.Millisecond)
			held := c.ProbeStats()
			at := time.Since(a)
			code := "-"
			switch mode {
			case "clear":
				code = fmt.Sprint(c.ProbeClear())
			case "interrupt":
				code = fmt.Sprint(c.InterruptAudio())
			case "disable":
				c.ProbeEnabled(false)
			}
			after := c.ProbeStats()
			time.Sleep(260 * time.Millisecond)
			settled := c.ProbeStats()
			if mode == "disable" {
				c.ProbeEnabled(true)
				time.Sleep(260 * time.Millisecond)
			}
			fmt.Printf("CASE %s %d %d %d %s %s %s %s %s %s\n", mode, count, d, at.Microseconds(), before, held, code, after, settled, c.ProbeStats())
		}
	}
}

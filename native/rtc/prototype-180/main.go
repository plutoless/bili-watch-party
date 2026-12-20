// Disposable sender-only experiment for #180. Never calls Connect.
package main

import (
	"encoding/binary"
	"fmt"
	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

const ms = time.Millisecond
const W, H = 1280, 720

type span struct{ start, end time.Time }
type arm struct {
	name          string
	split, follow bool
}

var modes = []arm{{"serial", false, false}, {"dual", true, false}, {"dual-follow", true, true}, {"serial-follow", false, true}}
var epoch = time.Now()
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
func main() {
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
	if len(os.Args) > 1 && os.Args[1] == "controls" {
		controlTrials(c)
		return
	}
	reps := 3
	if len(os.Args) > 1 {
		var err error
		reps, err = strconv.Atoi(os.Args[1])
		if err != nil {
			panic(err)
		}
	}
	fmt.Println("DATA rep mode cap_ms delay_ms prior_ms added_ms consumed_ms miss_during_ms miss_after_ms all_miss_ms skip sent_video encoded peak_spacing_ms offset_late_ms max_audio_us max_video_us overlap audio_sent realign_ms peak_lead_ms observed_ms")
	for rep := 0; rep < reps; rep++ {
		for k, s := range [][2]int{{18, 300}, {36, 300}, {36, 500}, {18, 0}} {
			for j := range modes {
				trial(c, rep+1, modes[(j+k+rep)%len(modes)], s[0], s[1])
			}
		}
	}
}
func trial(c *rtc.RtcConnection, rep int, a arm, reserve, delay int) {
	time.Sleep(80 * ms)
	base := c.ProbePCM()
	enc := c.ProbeEncoded()
	if base.Q != 0 {
		panic("undrained pcm")
	}
	var gate sync.Mutex
	var shift atomic.Int64
	var audioCalls, videoCalls []span
	var t0, t1 rtc.ProbeAudio
	var late, skip, maxQueue, peakLead, stable int
	var firstMatch, realign, observed int64
	var blocked time.Time
	realign = -1
	var maxAudio, maxVideo, spacing int64
	var wg sync.WaitGroup
	var final rtc.ProbeAudio
	begin := time.Now().Add(15 * ms)
	pts := 10000 + begin.Sub(epoch).Milliseconds()
	until := func(d time.Duration) { time.Sleep(time.Until(begin.Add(d))) }
	wg.Add(2)
	go func() {
		defer wg.Done()
		n := 0
		aligned := false
		until(0)
		for n < len(pcm) {
			if !a.split {
				gate.Lock()
			}
			snapshot := c.ProbePCM()
			outstanding := n - (snapshot.Sent - base.Sent)
			if outstanding < 0 || outstanding > reserve {
				panic("bad audio count")
			}
			off := time.Duration(shift.Load())
			remaining := time.Duration(n)*10*ms + off - time.Since(begin)
			// For a shifted clock, drain the admitted prefix, then continue with
			// the first unsubmitted sample when it becomes due. No audio replay.
			if aligned || off == 0 || remaining <= 0 {
				for outstanding < reserve && n < len(pcm) {
					if shift.Load() != int64(off) {
						break
					}
					x := time.Now()
					check(c.PushAudioPcmData(pcm[n], 48000, 1, pts+int64(n*10)+off.Milliseconds()))
					y := time.Now()
					audioCalls = append(audioCalls, span{x, y})
					maxAudio = max(maxAudio, y.Sub(x).Microseconds())
					n++
					outstanding++
					maxQueue = max(maxQueue, outstanding)
				}
				if off > 0 && remaining <= 0 {
					aligned = true
				}
			}
			if !a.split {
				gate.Unlock()
			}
			if n < len(pcm) {
				// Recheck deadlines while withholding a speculative refill.
				if off > 0 && !aligned {
					time.Sleep(2 * ms)
				} else {
					time.Sleep(50 * ms)
				}
			}
		}
	}()
	go func() {
		defer wg.Done()
		var off time.Duration
		for n := 0; n < len(yuv); n++ {
			until(time.Duration(n)*time.Second/30 + off)
			if !a.split {
				gate.Lock()
			}
			if n == 15 {
				t0 = c.ProbePCM()
				blocked = time.Now()
			}
			f := &rtc.ExternalVideoFrame{Type: rtc.VideoBufferRawData, Format: rtc.VideoPixelI420, Buffer: yuv[n], Stride: W, Height: H, Timestamp: pts + int64(n)*1000/30 + off.Milliseconds(), ColorSpace: rtc.ColorSpaceType{PrimariesId: 1, TransferId: 1, MatrixId: 1, RangeId: 1}}
			start := time.Now()
			check(c.PushVideoFrame(f))
			end := time.Now()
			maxVideo = max(maxVideo, end.Sub(start).Microseconds())
			if len(videoCalls) > 0 {
				spacing = max(spacing, start.Sub(videoCalls[len(videoCalls)-1].start).Milliseconds())
			}
			videoCalls = append(videoCalls, span{start, end})
			if n == 15 {
				// Delay delivery of an accepted result to the scheduler. No SDK lock
				// is held artificially. The unmodified SDK continues consuming sound.
				time.Sleep(time.Duration(delay) * ms)
				t1 = c.ProbePCM()
				observed = time.Since(blocked).Milliseconds()
				peakLead = (t1.Sent-base.Sent)*10 - 500
				if delay > 0 {
					if a.follow {
						consumed := time.Duration(t1.Sent-base.Sent) * 10 * ms
						next := max(n+1, int(consumed*30/time.Second))
						skip = next - n - 1
						off = time.Since(begin) - consumed
						n = next - 1
					} else {
						off = time.Since(begin) - time.Duration(n)*time.Second/30
						shift.Store(int64(off))
					}
				}
			}
			if len(videoCalls) > 16 {
				// A sender proxy only: compare issued picture content to PCM
				// consumption at the wrapper return, never a receiver position.
				lead := (c.ProbePCM().Sent-base.Sent)*10 - n*1000/30
				peakLead = max(peakLead, lead)
				if n == 45 {
					late = lead
				}
				if lead >= -34 && lead <= 34 {
					if stable == 0 {
						firstMatch = time.Since(blocked).Milliseconds()
					}
					stable++
					if stable == 3 && realign < 0 {
						realign = firstMatch
					}
				} else {
					stable = 0
				}
			}
			if !a.split {
				gate.Unlock()
			}
		}
	}()
	for deadline := time.Now().Add(5 * time.Second); ; {
		final = c.ProbePCM()
		if final.Sent-base.Sent >= len(pcm) {
			break
		}
		if time.Now().After(deadline) {
			panic("no drain")
		}
		time.Sleep(2 * ms)
	}
	wg.Wait()
	if final.Sent-base.Sent != len(pcm) || final.Pushed-base.Pushed != len(pcm) || final.Dropped != base.Dropped || len(videoCalls)+skip != len(yuv) || maxQueue > reserve {
		panic("accounting")
	}
	time.Sleep(160 * ms)
	overlap := 0
	for _, x := range audioCalls {
		for _, y := range videoCalls {
			if x.start.Before(y.end) && y.start.Before(x.end) {
				overlap++
			}
		}
	}
	fmt.Println("DATA", rep, a.name, reserve*10, delay, t0.Q*10, (t1.Pushed-t0.Pushed)*10, (t1.Sent-t0.Sent)*10, (t1.Miss-t0.Miss)*10, (final.Miss-t1.Miss)*10, (final.Miss-t0.Miss)*10, skip, len(videoCalls), c.ProbeEncoded()-enc, spacing, late, maxAudio, maxVideo, overlap, final.Sent-base.Sent, realign, peakLead, observed)
}

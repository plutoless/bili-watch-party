// A disposable control-order comparison. The caller owns audio writes and clears.
// One independent picture worker may already have entered the SDK.
package main

import (
	"fmt"
	rtc "github.com/AgoraIO-Extensions/Agora-Golang-Server-SDK/v2/go_sdk/rtc"
	"sync"
	"time"
)

type admission struct {
	sync.Mutex
	gen     int
	open    bool
	entered sync.WaitGroup
}

func (g *admission) enter(gen int) bool {
	g.Lock()
	defer g.Unlock()
	if gen != g.gen || !g.open {
		return false
	}
	g.entered.Add(1)
	return true
}
func (g *admission) stop()    { g.Lock(); g.open = false; g.Unlock() }
func (g *admission) restart() { g.Lock(); g.gen++; g.open = true; g.Unlock() }

func controlTrials(c *rtc.RtcConnection) {
	fmt.Println("CONTROL rep op order delay_ms queue_ms clear_ms after_request_ms post_clear_ms ready_ms residual_blocks next_block new_sent stale_rejected")
	for rep := 1; rep <= 3; rep++ {
		for _, op := range []string{"pause", "seek"} {
			for _, delay := range []int{300, 500} {
				for j := 0; j < 2; j++ {
					early := (rep+j)%2 == 0
					controlTrial(c, rep, op, delay, early)
				}
			}
		}
	}
}

func controlTrial(c *rtc.RtcConnection, rep int, op string, delay int, early bool) {
	time.Sleep(90 * ms)
	g := admission{open: true}
	t := int64(10000) + time.Since(epoch).Milliseconds()
	base := c.ProbePCM()
	if base.Q != 0 {
		panic("previous queue")
	}
	picture := func(gen, idx int, pts int64) bool {
		if !g.enter(gen) {
			return false
		}
		defer g.entered.Done()
		check(c.PushVideoFrame(&rtc.ExternalVideoFrame{Type: rtc.VideoBufferRawData, Format: rtc.VideoPixelI420, Buffer: yuv[idx], Stride: W, Height: H, Timestamp: pts, ColorSpace: rtc.ColorSpaceType{PrimariesId: 1, TransferId: 1, MatrixId: 1, RangeId: 1}}))
		return true
	}
	sound := func(gen, idx int, pts int64) bool {
		if !g.enter(gen) {
			return false
		}
		defer g.entered.Done()
		check(c.PushAudioPcmData(pcm[idx], 48000, 1, pts))
		return true
	}
	// Start at 0.5 s and prefill 360 ms. The output time is monotonic even on backward Seek.
	if !picture(0, 15, t) {
		panic("initial picture")
	}
	for i := 0; i < 36; i++ {
		if !sound(0, 50+i, t+int64(i)*10) {
			panic("initial pcm")
		}
	}
	time.Sleep(33 * ms)
	started := make(chan struct{})
	go func() {
		if !g.enter(0) {
			panic("video entry")
		}
		defer g.entered.Done()
		check(c.PushVideoFrame(&rtc.ExternalVideoFrame{Type: rtc.VideoBufferRawData, Format: rtc.VideoPixelI420, Buffer: yuv[16], Stride: W, Height: H, Timestamp: t + 33, ColorSpace: rtc.ColorSpaceType{PrimariesId: 1, TransferId: 1, MatrixId: 1, RangeId: 1}}))
		close(started)
		// Hold the response after the call, not a native lock.
		time.Sleep(time.Duration(delay) * ms)
	}()
	<-started
	time.Sleep(60 * ms)
	// For Seek this is the commit point after an already successful staging step.
	g.stop()
	req := time.Now()
	before := c.ProbePCM()
	order := "wait"
	if !early {
		g.entered.Wait()
	} else {
		order = "early"
	}
	residual := c.ProbeClear()
	cleared := c.ProbePCM()
	clearTime := time.Since(req).Microseconds()
	g.entered.Wait()
	// Account for pending mixer handoff before replacement. No new generation
	// can enter while a prior call is still outstanding.
	for timeout := time.Now().Add(300 * ms); c.ProbePCM().Q > 0; {
		if time.Now().After(timeout) {
			panic("queue did not drain")
		}
		time.Sleep(ms)
	}
	ready := time.Since(req).Milliseconds()
	old := c.ProbePCM()
	if residual > 1 || old.Dropped != base.Dropped || old.Pushed-base.Pushed != 36 {
		panic("old segment accounting")
	}
	next := 50 + old.Sent - base.Sent
	if op == "seek" {
		next = 0
	} else {
		time.Sleep(50 * ms)
	}
	g.restart()
	out := t + 1000
	// Explicitly attempt stale operations after reopening. Both must fail.
	if sound(0, 86, out) || picture(0, 17, out) {
		panic("stale submission")
	}
	beforeNew := c.ProbePCM()
	if beforeNew.Sent != old.Sent || beforeNew.Q != 0 {
		panic("late audio advancement")
	}
	if !picture(1, next*30/100, out) {
		panic("replacement picture")
	}
	for i := 0; i < 12; i++ {
		if !sound(1, next+i, out+int64(i)*10) {
			panic("replacement audio")
		}
	}
	time.Sleep(180 * ms)
	end := c.ProbePCM()
	if end.Pushed-beforeNew.Pushed != 12 || end.Sent-beforeNew.Sent != 12 || end.Q != 0 || end.Dropped != base.Dropped {
		panic("replacement count")
	}
	fmt.Printf("CONTROL %d %s %s %d %d %.3f %d %d %d %d %d %d 2\n", rep, op, order, delay, before.Q*10, float64(clearTime)/1000, (old.Sent-before.Sent)*10, (old.Sent-cleared.Sent)*10, ready, residual, next, end.Sent-beforeNew.Sent)
}

package main

import (
	"bytes"
	"context"
	"os"
	"testing"
	"testing/synctest"
	"time"
)

func TestIndependentPictureRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		held := m.video.frames
		v := make(chan frame)
		m.video.frames = v
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(500 * time.Millisecond)
		played := playedBlocks(s)
		go func() {
			defer close(v)
			for f := range held {
				v <- f
			}
		}()
		<-p.roomPlayback.done
		if played < 49 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
			t.Fatalf("played %d of 50 audio blocks while picture read blocked, replies %s", played, &out)
		}
	})
}

func TestIndependentVideoReturn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		count := 0
		p.native.calls.audio = func(f frame) int {
			if f.sdkTimestamp != 0 {
				t.Errorf("PCM timestamp %d", f.sdkTimestamp)
			}
			return s.push(f)
		}
		p.native.calls.video = func(f frame) int {
			if f.sdkTimestamp != 0 {
				t.Errorf("video timestamp %d", f.sdkTimestamp)
			}
			if f.pts != int64(count)*40000 {
				t.Errorf("picture %d arrived at source pts %d", count, f.pts)
			}
			count++
			if count == 2 {
				time.Sleep(500 * time.Millisecond)
			}
			return 1
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(400 * time.Millisecond)
		played := playedBlocks(s)
		<-p.roomPlayback.done
		if count != 25 || played != 40 || s.peak > 1 {
			t.Fatalf("video calls %d, audio during hold %d, peak queued %d", count, played, s.peak)
		}
	})
}

func TestIndependentAudioRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 25, 100, 40000, false)
		held := m.audio.frames
		a := make(chan frame, 100)
		m.audio.frames = a
		s := new(mixer)
		var out bytes.Buffer
		p := reserveWorker(t, m, s, &out)
		count := 0
		p.native.calls.video = func(f frame) int { count++; return 1 }
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(500 * time.Millisecond)
		synctest.Wait()
		if count != 13 {
			t.Errorf("only %d pictures during PCM read", count)
		}
		for f := range held {
			a <- f
		}
		close(a)
		<-p.roomPlayback.done
		s.tick()
		if len(s.played) != 100 || count != 25 || !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
			t.Fatalf("premature EOF with %d consumed blocks, %d pictures, replies %s", len(s.played), count, &out)
		}
	})
}

func TestIndependentControls(t *testing.T) {
	for _, op := range []string{"pause", "seek", "refuse", "retire"} {
		t.Run(op, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := roomFixture(t, 25, 100, 40000, false)
				s := new(mixer)
				var out bytes.Buffer
				p := reserveWorker(t, m, s, &out)
				p.roomPlayback.cancel()
				r := newRawRoomPlayback(context.Background(), m, rawVideoPlan{})
				p.roomPlayback = r
				defer r.cancel()
				r.prepare = func(context.Context, context.Context, *os.File, rawVideoPlan, *rawRecovery) (*rawMedia, error) {
					if op == "refuse" {
						return nil, invalidRaw
					}
					return roomFixture(t, 2, 40, 200000, false), nil
				}
				entered, release := make(chan struct{}), make(chan struct{})
				var video []int64
				p.native.calls.video = func(f frame) int {
					video = append(video, f.pts)
					if len(video) == 2 {
						close(entered)
						<-release
					}
					return 1
				}
				go p.playRawRoom(1_000_000_000, 0)
				<-entered
				time.Sleep(25 * time.Millisecond)
				if op == "retire" {
					p.mu.Lock()
					p.retired = true
					p.stopNative("retired")
					p.mu.Unlock()
				} else {
					zero := int64(0)
					cmd := command{ID: 13, Op: "seek", PTS: &zero, Sample: &zero}
					if op == "pause" {
						cmd.Op = op
					}
					reserveCommand(p, cmd)
				}
				time.Sleep(100 * time.Millisecond)
				synctest.Wait()
				if bytes.Contains(out.Bytes(), []byte(`"event":"controlled"`)) {
					t.Fatal("acknowledged before video returned")
				}
				close(release)
				synctest.Wait()
				if op == "pause" {
					time.Sleep(200 * time.Millisecond)
					if !bytes.Contains(out.Bytes(), []byte(`"playing":false`)) || len(video) != 2 || len(s.played) != 7 {
						t.Fatalf("pause did not hold both tracks %s, pictures=%v, samples=%v", &out, video, s.played)
					}
					reserveCommand(p, command{ID: 14, Op: "resume"})
				}
				<-r.done
				if op == "retire" {
					if len(video) != 2 || p.native.inFlight || p.native.pictureInFlight {
						t.Fatal("retired with outstanding calls")
					}
					return
				}
				if !bytes.Contains(out.Bytes(), []byte(`"outcome":"finished"`)) {
					t.Fatalf("replies %s", &out)
				}
				want := 100
				if op == "seek" {
					if len(video) != 4 || video[2] != 0 || len(s.played) != 47 {
						t.Fatalf("old frames after seek %v %v", video, s.played)
					}
					s.played = s.played[7:]
					want = 40
				}
				if len(s.played) != want {
					t.Fatalf("consumed %d/%d", len(s.played), want)
				}
				for i, sample := range s.played {
					if sample != int64(480*i) {
						t.Fatalf("unexpected sample at %d: %d", i, sample)
					}
				}
			})
		})
	}
}

func TestIndependentPauseInSilence(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := roomFixture(t, 150, 3, 40000, false)
		gap := make(chan frame, 1)
		gap <- frame{kind: 'A', pts: 5000000, aux: 240000, payload: make([]byte, 960)}
		close(gap)
		m.audio.frames = gap
		m.videoEndPTS = 6000000
		var out bytes.Buffer
		s := new(mixer)
		p := reserveWorker(t, m, s, &out)
		start := time.Now()
		var onset time.Duration
		p.native.calls.audio = func(f frame) int {
			if f.pts == 5000000 {
				onset = time.Since(start)
			}
			return s.push(f)
		}
		go p.playRawRoom(1_000_000_000, 0)
		time.Sleep(3010 * time.Millisecond)
		reserveCommand(p, command{ID: 13, Op: "pause"})
		time.Sleep(time.Second)
		reserveCommand(p, command{ID: 14, Op: "resume"})
		<-p.roomPlayback.done
		if onset != 6*time.Second || !bytes.Contains(out.Bytes(), []byte(`"pts":3010000`)) {
			t.Fatalf("gap moved to %v: %s", onset, &out)
		}
	})
}

func playedBlocks(s *mixer) int {
	synctest.Wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tick()
	return len(s.played)
}

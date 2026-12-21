package main

// #cgo CFLAGS: -I/build/sdk/agora_sdk/include/c/api2 -I/build/sdk/agora_sdk/include/c/base
// #include "native.h"
import "C"

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"sync/atomic"
	"syscall"
)

func traceNow() int64 { return int64(C.boottime_us()) }

// Each FIFO has one writer. Only the active OS thread ID crosses into the
// sampler. Keep frame payload, connection details and SDK logs out of the trace.
type span struct {
	Kind        string `json:"kind"`
	PTS         int64  `json:"pts"`
	Decoded     int64  `json:"decoded"`
	PCMProgress int64  `json:"pcmProgress"`
	Queued      int64  `json:"queued"`
	Depth       int    `json:"depth"`
	Ready       int64  `json:"ready"`
	Wait        int64  `json:"waitStart"`
	Wake        int64  `json:"wake"`
	Dispatch    int64  `json:"dispatch"`
	TID         int    `json:"tid"`
	Begin       int64  `json:"begin"`
	NativeEnter int64  `json:"nativeEnter"`
	NativeExit  int64  `json:"nativeExit"`
	NativeCPU   int64  `json:"nativeCPU"`
	End         int64  `json:"end"`
	Finish      int64  `json:"finish"`
	Code        int    `json:"code"`
	RunWait     int64  `json:"runnableWait"`
	Voluntary   int64  `json:"voluntary"`
	Involuntary int64  `json:"involuntary"`
	Queue       int    `json:"queue"`
	Sent        int    `json:"sent"`
	Dropped     int    `json:"dropped"`
	Missed      int    `json:"missed"`
	ProbeUS     int64  `json:"probeUS"`
}
type laneTrace struct {
	active atomic.Int64
	rows   []span
}

var soundTrace, pictureTrace laneTrace

func (l *laneTrace) push(f frame, call func(frame) int) int {
	s := f.trace
	s.PTS = f.pts
	s.Kind = "audio"
	if f.kind == 'V' {
		s.Kind = "video"
	}
	s.Queue = -1
	runtime.LockOSThread()
	s.TID = syscall.Gettid()
	_, w0 := sched("/proc/thread-self")
	var before, after syscall.Rusage
	err0 := syscall.Getrusage(1, &before)
	l.active.Store(int64(s.TID))
	s.Begin = traceNow()
	rc := call(f)
	s.End = traceNow()
	l.active.Store(0)
	native := C.last_push()
	err1 := syscall.Getrusage(1, &after)
	_, w1 := sched("/proc/thread-self")
	runtime.UnlockOSThread()
	s.NativeEnter = int64(native.enter)
	s.NativeExit = int64(native.exit)
	s.NativeCPU = int64(native.cpu)
	s.Voluntary, s.Involuntary, s.RunWait = -1, -1, -1
	if err0 == nil && err1 == nil {
		s.Voluntary = after.Nvcsw - before.Nvcsw
		s.Involuntary = after.Nivcsw - before.Nivcsw
	}
	if w0 >= 0 && w1 >= w0 {
		s.RunWait = w1 - w0
	}
	s.Code = rc
	s.Finish = traceNow()
	l.rows = append(l.rows, s)
	return rc
}

func (l *laneTrace) probe(start int64, queue, sent, missed, dropped int) {
	row := &l.rows[len(l.rows)-1]
	row.Finish = traceNow()
	row.ProbeUS = row.Finish - start
	row.Queue, row.Sent, row.Missed, row.Dropped = queue, sent, missed, dropped
}

func traceRun() func(int64, int64) error {
	soundTrace.rows = make([]span, 0, 11000)
	pictureTrace.rows = make([]span, 0, 3000)
	var ticks bytes.Buffer
	witness := exec.Command("./witness", strconv.Itoa(os.Getpid()))
	witness.Stdout = &ticks
	err := witness.Start()
	stop := make(chan struct{})
	result := make(chan *samples, 1)
	go observe(stop, result)
	return func(before, after int64) error {
		origin := before + (after-before)/2
		end := traceNow()
		close(stop)
		if err == nil {
			_ = witness.Process.Signal(syscall.SIGTERM)
			err = witness.Wait()
		}
		samples := <-result
		out := bufio.NewWriterSize(os.Stdout, 65536)
		emit := func(value any) {
			data, e := json.Marshal(value)
			if e != nil {
				panic(e)
			}
			fmt.Fprintf(out, "TRACE193 %s\n", data)
		}
		for _, l := range []*laneTrace{&soundTrace, &pictureTrace} {
			for i := range l.rows {
				emit(&l.rows[i])
			}
		}
		for _, r := range samples.threads {
			emit(r)
		}
		for _, r := range samples.system {
			emit(r)
		}
		out.Write(ticks.Bytes())
		emit(map[string]any{
			"kind": "run", "origin": origin, "end": end,
			"epochSpan": after - before, "arm": os.Getenv("ARM"), "injected": os.Getenv("STALL_PCM") == "yes",
			"audio": len(soundTrace.rows), "video": len(pictureTrace.rows),
			"threads": len(samples.threads), "system": len(samples.system),
			"wakes":   bytes.Count(ticks.Bytes(), []byte{'\n'}),
			"omitted": samples.omitted, "complete": err == nil && samples.omitted == 0,
		})
		if e := out.Flush(); e != nil {
			return e
		}
		return err
	}
}

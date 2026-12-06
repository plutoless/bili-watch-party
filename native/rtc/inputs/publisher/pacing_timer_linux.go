package main

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"os"
	"syscall"
	"time"
	"unsafe"
)

const timerAbsolute = 1 // Linux TFD_TIMER_ABSTIME.

type timerSpec struct {
	interval, value syscall.Timespec
}

func newPaceTimer(ctx context.Context) (paceTimer, func(), error) {
	fd, _, errno := syscall.Syscall(syscall.SYS_TIMERFD_CREATE, clockBoottime, syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if errno != 0 {
		return nil, nil, errno
	}
	timer := os.NewFile(fd, "opening CLOCK_BOOTTIME timer")
	// os.File must be pollable so Close can wake a held Read on Retire.
	if err := timer.SetReadDeadline(time.Time{}); err != nil {
		_ = timer.Close()
		return nil, nil, err
	}
	conn, err := timer.SyscallConn()
	if err != nil {
		_ = timer.Close()
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = timer.Close() })
	closeTimer := func() { stop(); _ = timer.Close() }
	return func(due uint64, armed func()) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if due == 0 || due > math.MaxInt64 {
			return errors.New("invalid absolute pacing deadline")
		}
		spec := timerSpec{value: syscall.NsecToTimespec(int64(due))}
		var armErr syscall.Errno
		// Control protects the descriptor from reuse if cancellation closes it.
		if err := conn.Control(func(fd uintptr) {
			_, _, armErr = syscall.Syscall6(syscall.SYS_TIMERFD_SETTIME, fd, timerAbsolute,
				uintptr(unsafe.Pointer(&spec)), 0, 0, 0)
		}); err != nil {
			return err
		}
		if armErr != 0 {
			return armErr
		}
		armed()
		var count [8]byte
		n, err := timer.Read(count[:])
		if err != nil {
			return err
		}
		if n != len(count) || binary.NativeEndian.Uint64(count[:]) != 1 {
			return errors.New("invalid one-shot pacing wake")
		}
		return nil
	}, closeTimer, nil
}

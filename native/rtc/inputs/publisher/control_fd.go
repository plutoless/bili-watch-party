package main

import (
	"errors"
	"os"
	"syscall"
	"time"
)

const publisherReplyFD = 6
const publisherReplyTimeout = 100 * time.Millisecond

// The caller passes a private writable pipe or socket for this one child.
// Failure is terminal in explicit mode, with no stdout fallback.
func publisherReplyPipe() (*os.File, error) {
	if err := validatePublisherPipe(publisherReplyFD, true); err != nil {
		return nil, err
	}
	return os.NewFile(publisherReplyFD, "publisher-replies"), nil
}

type localPublisherReplies struct{ *os.File }

// Set nonblocking before NewFile so the inherited FD participates in Go's
// poller. A stalled reader must not hold the peer's Retire fence indefinitely.
func openLocalPublisherReplies(fd int) (*localPublisherReplies, error) {
	if err := syscall.SetNonblock(fd, true); err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), "publisher-replies")
	if err := file.SetWriteDeadline(time.Time{}); err != nil {
		_ = file.Close()
		return nil, err
	}
	return &localPublisherReplies{file}, nil
}

func (r *localPublisherReplies) Write(data []byte) (int, error) {
	if err := r.SetWriteDeadline(time.Now().Add(publisherReplyTimeout)); err != nil {
		_ = r.Close()
		return 0, err
	}
	n, err := r.File.Write(data)
	if err != nil {
		// An interrupted line makes the stream unusable. Closing exposes
		// transport loss even when another reply needs this same FD.
		_ = r.Close()
	}
	return n, err
}

func validatePublisherPipe(fd int, writes bool) error {
	var stat syscall.Stat_t
	if err := syscall.Fstat(fd, &stat); err != nil {
		return err
	}
	if kind := stat.Mode & syscall.S_IFMT; kind != syscall.S_IFIFO && kind != syscall.S_IFSOCK {
		return errors.New("publisher descriptor is not a pipe or socket")
	}
	flags, _, err := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFL, 0)
	if err != 0 {
		return err
	}
	mode := flags & syscall.O_ACCMODE
	if writes && mode == syscall.O_RDONLY || !writes && mode == syscall.O_WRONLY {
		return errors.New("publisher descriptor has the wrong direction")
	}
	return nil
}

package main

import (
	"errors"
	"os"
	"regexp"
	"strings"
	"syscall"
	"unsafe"
)

// Linux UAPI, also used by the pinned Go toolchain's vendored x/sys/unix.
const clockBoottime = 7

var bootID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var timeNamespace = regexp.MustCompile(`^time:\[[0-9]+\]$`)

func linuxClock() (clockSample, error) {
	bootFile, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return clockSample{}, err
	}
	boot := strings.TrimSuffix(string(bootFile), "\n")
	namespace, err := os.Readlink("/proc/self/ns/time")
	if err != nil {
		return clockSample{}, err
	}
	if !bootID.MatchString(boot) || !timeNamespace.MatchString(namespace) {
		return clockSample{}, errors.New("invalid Linux clock identity")
	}
	ns, err := diagnosticBoottime()
	if err != nil {
		return clockSample{}, err
	}
	return clockSample{domain: "linux-boottime:" + boot + ":" + namespace, ns: ns}, nil
}

// The diagnostic recorder shares this process's already verified BOOTTIME
// namespace. A timestamp on the hot path requires only the clock syscall.
func diagnosticBoottime() (uint64, error) {
	var stamp syscall.Timespec
	_, _, errno := syscall.Syscall(syscall.SYS_CLOCK_GETTIME, clockBoottime, uintptr(unsafe.Pointer(&stamp)), 0)
	if errno != 0 {
		return 0, errno
	}
	const second = 1_000_000_000
	if stamp.Sec < 0 || stamp.Nsec < 0 || stamp.Nsec >= second || uint64(stamp.Sec) > (^uint64(0)-uint64(stamp.Nsec))/second {
		return 0, errors.New("invalid Linux clock reading")
	}
	return uint64(stamp.Sec)*second + uint64(stamp.Nsec), nil
}

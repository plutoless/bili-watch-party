package main

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// Linux reports run time and runnable wait in ns. Unavailable counters
// must remain distinguishable from a measured zero.
func sched(dir string) (int64, int64) {
	raw, err := os.ReadFile(dir + "/schedstat")
	fields := strings.Fields(string(raw))
	if err != nil || len(fields) < 2 {
		return -1, -1
	}
	cpu, e := strconv.ParseInt(fields[0], 10, 64)
	wait, f := strconv.ParseInt(fields[1], 10, 64)
	if e != nil || f != nil {
		return -1, -1
	}
	return cpu / 1000, wait / 1000
}

func counter(path, key string) int64 {
	raw, err := os.ReadFile(path)
	if err != nil {
		return -1
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, key+" ") {
			v, err := strconv.ParseInt(strings.TrimPrefix(line, key+" "), 10, 64)
			if err == nil {
				return v
			}
		}
	}
	return -1
}

func pressure(path string) int64 {
	raw, _ := os.ReadFile(path)
	for _, f := range strings.Fields(string(raw)) {
		if strings.HasPrefix(f, "total=") {
			if n, err := strconv.ParseInt(strings.TrimPrefix(f, "total="), 10, 64); err == nil {
				return n
			}
		}
	}
	return -1
}

func stealTicks() int64 {
	raw, _ := os.ReadFile("/proc/stat")
	fields := strings.Fields(strings.SplitN(string(raw), "\n", 2)[0])
	if len(fields) > 8 && fields[0] == "cpu" {
		if n, e := strconv.ParseInt(fields[8], 10, 64); e == nil {
			return n
		}
	}
	return -1
}

type snapshot struct {
	Kind     string `json:"kind"`
	At       int64  `json:"at"`
	Until    int64  `json:"until"`
	TID      int64  `json:"tid"`
	Role     string `json:"role"`
	Name     string `json:"name"`
	State    string `json:"state"`
	Wait     string `json:"wait"`
	CPU      int64  `json:"cpu"`
	Runnable int64  `json:"runnable"`
}
type samples struct {
	threads []snapshot
	system  []map[string]any
	omitted int
}

func (s *samples) thread(id int64, role string) {
	if len(s.threads) >= 100000 {
		s.omitted++
		return
	}
	dir := "/proc/self/task/" + strconv.FormatInt(id, 10)
	r := snapshot{Kind: "thread", At: traceNow(), TID: id, Role: role, State: "?", Wait: "?"}
	raw, _ := os.ReadFile(dir + "/stat")
	stat := string(raw)
	i, j := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if i >= 0 && j > i && len(stat) > j+2 {
		r.Name = stat[i+1 : j]
		r.State = stat[j+2 : j+3]
	}
	w, _ := os.ReadFile(dir + "/wchan")
	if name := strings.TrimSpace(string(w)); name != "" && name != "0" {
		r.Wait = name
	}
	r.CPU, r.Runnable = sched(dir)
	r.Until = traceNow()
	s.threads = append(s.threads, r)
}

func observe(stop <-chan struct{}, result chan<- *samples) {
	s := &samples{}
	defer func() { result <- s }()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	var last, full int64
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		}
		now := traceNow()
		a, v := soundTrace.active.Load(), pictureTrace.active.Load()
		if a > 0 {
			s.thread(a, "audio")
		}
		if v > 0 {
			s.thread(v, "video")
		}
		// Baseline snapshots plus denser coverage when a push spans a tick.
		if now-full >= 250000 || ((a > 0 || v > 0) && now-full >= 40000) {
			ids, e := os.ReadDir("/proc/self/task")
			if e != nil {
				s.omitted++
			}
			for _, d := range ids {
				id, e := strconv.ParseInt(d.Name(), 10, 64)
				if e == nil && id != a && id != v {
					s.thread(id, "other")
				}
			}
			full = now
		}
		if last == 0 || now-last > 20000 || now == full {
			const stat = "/sys/fs/cgroup/cpu.stat"
			s.system = append(s.system, map[string]any{
				"kind": "system", "at": now, "previous": last,
				"throttled": counter(stat, "nr_throttled"), "throttledUS": counter(stat, "throttled_usec"),
				"usageUS": counter(stat, "usage_usec"), "cpuPressureUS": pressure("/sys/fs/cgroup/cpu.pressure"),
				"ioPressureUS": pressure("/sys/fs/cgroup/io.pressure"), "stealTicks": stealTicks(), "until": traceNow(),
			})
		}
		last = now
	}
}

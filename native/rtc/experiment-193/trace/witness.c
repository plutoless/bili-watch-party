// Separate process. No Go runtime, codec, SDK or network.
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <signal.h>
#include <stdlib.h>
#include <stdio.h>
#include <time.h>
#include <unistd.h>
#include <sys/prctl.h>

static volatile sig_atomic_t done;
static void stop(int sig) { (void)sig; done = 1; }
static long long now(void) {
    struct timespec t;
    clock_gettime(CLOCK_BOOTTIME, &t);
    return t.tv_sec * 1000000LL + t.tv_nsec / 1000;
}
static struct { long long due, at; int cpu; } samples[14000];
int main(int argc, char **argv) {
    if (argc != 2) return 1;
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != atoi(argv[1])) return 1;
    signal(SIGTERM, stop);
    int n = 0;
    while (!done && n < 14000) {
        long long due = now() + 10000;
        struct timespec target = {due / 1000000, (due % 1000000) * 1000};
        int err;
        do {
            err = clock_nanosleep(CLOCK_BOOTTIME, TIMER_ABSTIME, &target, NULL);
        } while (!done && err == EINTR);
        if (done) break;
        if (err) return 1;
        samples[n].due = due;
        samples[n].at = now();
        samples[n++].cpu = sched_getcpu();
    }
    for (int i = 0; i < n; ++i)
        printf("TRACE193 {\"kind\":\"wake\",\"due\":%lld,\"at\":%lld,\"cpu\":%d}\n",
               samples[i].due, samples[i].at, samples[i].cpu);
    return n == 0 || n == 14000;
}

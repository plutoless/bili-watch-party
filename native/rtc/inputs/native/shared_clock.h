#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifdef __APPLE__
#include <mach/mach_time.h>
#include <sys/sysctl.h>
static int read_clock(uint64_t *ns, char *domain, size_t cap) {
    char boot[64];
    size_t size = sizeof(boot);
    mach_timebase_info_data_t scale;
    if (sysctlbyname("kern.bootsessionuuid", boot, &size, NULL, 0) ||
        mach_timebase_info(&scale) != KERN_SUCCESS || scale.denom == 0) return -1;
    *ns = (uint64_t)((__uint128_t)mach_continuous_time() * scale.numer / scale.denom);
    return snprintf(domain, cap, "darwin-continuous:%s", boot) < (int)cap ? 0 : -1;
}
#elif defined(__linux__)
#include <time.h>
#include <unistd.h>
static int read_clock(uint64_t *ns, char *domain, size_t cap) {
    char boot[64], timens[64];
    struct timespec stamp;
    FILE *file = fopen("/proc/sys/kernel/random/boot_id", "r");
    if (!file) return -1;
    int ok = fgets(boot, sizeof(boot), file) != NULL;
    fclose(file);
    if (!ok) return -1;
    boot[strcspn(boot, "\n")] = '\0';
    ssize_t n = readlink("/proc/self/ns/time", timens, sizeof(timens) - 1);
    if (n <= 0 || clock_gettime(CLOCK_BOOTTIME, &stamp)) return -1;
    timens[n] = '\0';
    *ns = (uint64_t)stamp.tv_sec * UINT64_C(1000000000) + (uint64_t)stamp.tv_nsec;
    return snprintf(domain, cap, "linux-boottime:%s:%s", boot, timens) < (int)cap ? 0 : -1;
}
#else
#error Unsupported shared clock platform
#endif

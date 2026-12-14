// Synthetic process for the fixed node entry point and local volume checks.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "RELEASE_SHA") == 0 && getenv("RELEASE_SHA")) {
        puts(getenv("RELEASE_SHA"));
        return 0;
    }
    if (argc == 5 && strcmp(argv[4], "http://127.0.0.1:2019/reverse_proxy/upstreams") == 0) {
        puts("[{\"address\":\"127.0.0.1:3000\"}]");
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "/app/src/server.js") == 0)
        for (;;) pause();
    if (argc == 3 && strcmp(argv[1], "write") == 0) {
        FILE *marker = fopen("/data/marker", "w");
        if (!marker || fputs(argv[2], marker) < 0) return 1;
        return fclose(marker) != 0;
    }
    if (argc == 2 && strcmp(argv[1], "read") == 0) {
        char marker[32];
        FILE *file = fopen("/data/marker", "r");
        if (!file || !fgets(marker, sizeof(marker), file)) return 1;
        puts(marker);
        return 0;
    }
    return !(argc == 2 && strcmp(argv[1], "healthy") == 0);
}

#include <stdint.h>
typedef struct {
    int64_t enter, exit, cpu;
} native_span;

int64_t boottime_us(void);
native_span last_push(void);

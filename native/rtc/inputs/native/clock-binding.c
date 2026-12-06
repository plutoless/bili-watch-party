#include <node_api.h>
#include "shared_clock.h"

static napi_value sample(napi_env env, napi_callback_info info) {
    uint64_t ns;
    char domain[160];
    napi_value result, value;

    (void)info;
    if (read_clock(&ns, domain, sizeof(domain)) != 0) {
        napi_throw_error(env, NULL, "shared clock unavailable");
        return NULL;
    }
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_bigint_uint64(env, ns, &value) != napi_ok ||
        napi_set_named_property(env, result, "ns", value) != napi_ok ||
        napi_create_string_utf8(env, domain, NAPI_AUTO_LENGTH, &value) != napi_ok ||
        napi_set_named_property(env, result, "domain", value) != napi_ok) {
        napi_throw_error(env, NULL, "could not return clock sample");
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    if (napi_create_function(env, "sample", NAPI_AUTO_LENGTH, sample, NULL, &fn) != napi_ok ||
        napi_set_named_property(env, exports, "sample", fn) != napi_ok) {
        napi_throw_error(env, NULL, "could not register clock sampler");
        return NULL;
    }
    return exports;
}

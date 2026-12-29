#include "opentui.h"

#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <dlfcn.h>
#include <limits.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#define OTUI_MAX_NODES 2048
#define OTUI_KEY_QUEUE 256

typedef struct {
    uint32_t code;
    uint32_t modifiers;
    uint32_t action;
} OtuiKey;

typedef struct {
    ot_context *ctx;
    ot_handle session;
    ot_handle nodes[OTUI_MAX_NODES];
    uint32_t child_counts[OTUI_MAX_NODES];
    uint32_t node_count;
    uint32_t next_num;
    uint16_t background[4];
    uint32_t width;
    uint32_t height;
    OtuiKey keys[OTUI_KEY_QUEUE];
    uint32_t key_head;
    uint32_t key_tail;
    uint32_t key_count;
    uint64_t input_deadline;
    int has_root;
} OtApp;

static __typeof__(&ot_context_create) p_ot_context_create;
static __typeof__(&ot_context_destroy) p_ot_context_destroy;
static __typeof__(&ot_session_create) p_ot_session_create;
static __typeof__(&ot_session_attach_renderer) p_ot_session_attach_renderer;
static __typeof__(&ot_session_setup_terminal) p_ot_session_setup_terminal;
static __typeof__(&ot_session_pump) p_ot_session_pump;
static __typeof__(&ot_session_drain_stdout) p_ot_session_drain_stdout;
static __typeof__(&ot_session_close) p_ot_session_close;
static __typeof__(&ot_session_cancel) p_ot_session_cancel;
static __typeof__(&ot_session_destroy) p_ot_session_destroy;
static __typeof__(&ot_session_get_state) p_ot_session_get_state;
static __typeof__(&ot_session_get_terminal_state) p_ot_session_get_terminal_state;
static __typeof__(&ot_session_input_feed) p_ot_session_input_feed;
static __typeof__(&ot_session_resize_renderer) p_ot_session_resize_renderer;
static __typeof__(&ot_session_get_renderer_state) p_ot_session_get_renderer_state;
static __typeof__(&ot_scene_create_node) p_ot_scene_create_node;
static __typeof__(&ot_scene_destroy_node) p_ot_scene_destroy_node;
static __typeof__(&ot_scene_move_node) p_ot_scene_move_node;
static __typeof__(&ot_scene_set_style) p_ot_scene_set_style;
static __typeof__(&ot_scene_set_paint) p_ot_scene_set_paint;
static __typeof__(&ot_scene_set_text) p_ot_scene_set_text;
static __typeof__(&ot_scene_set_text_options) p_ot_scene_set_text_options;
static __typeof__(&ot_scene_paint) p_ot_scene_paint;
static __typeof__(&ot_scene_frame_commit) p_ot_scene_frame_commit;
static __typeof__(&ot_terminal_flush_input) p_ot_terminal_flush_input;

static int load_library_path(const char *path) {
    void *lib = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (lib == NULL) return 0;
    int ok = 1;
    p_ot_context_create = (__typeof__(&ot_context_create))dlsym(lib, "ot_context_create"); if (p_ot_context_create == NULL) ok = 0;
    p_ot_context_destroy = (__typeof__(&ot_context_destroy))dlsym(lib, "ot_context_destroy"); if (p_ot_context_destroy == NULL) ok = 0;
    p_ot_session_create = (__typeof__(&ot_session_create))dlsym(lib, "ot_session_create"); if (p_ot_session_create == NULL) ok = 0;
    p_ot_session_attach_renderer = (__typeof__(&ot_session_attach_renderer))dlsym(lib, "ot_session_attach_renderer"); if (p_ot_session_attach_renderer == NULL) ok = 0;
    p_ot_session_setup_terminal = (__typeof__(&ot_session_setup_terminal))dlsym(lib, "ot_session_setup_terminal"); if (p_ot_session_setup_terminal == NULL) ok = 0;
    p_ot_session_pump = (__typeof__(&ot_session_pump))dlsym(lib, "ot_session_pump"); if (p_ot_session_pump == NULL) ok = 0;
    p_ot_session_drain_stdout = (__typeof__(&ot_session_drain_stdout))dlsym(lib, "ot_session_drain_stdout"); if (p_ot_session_drain_stdout == NULL) ok = 0;
    p_ot_session_close = (__typeof__(&ot_session_close))dlsym(lib, "ot_session_close"); if (p_ot_session_close == NULL) ok = 0;
    p_ot_session_cancel = (__typeof__(&ot_session_cancel))dlsym(lib, "ot_session_cancel"); if (p_ot_session_cancel == NULL) ok = 0;
    p_ot_session_destroy = (__typeof__(&ot_session_destroy))dlsym(lib, "ot_session_destroy"); if (p_ot_session_destroy == NULL) ok = 0;
    p_ot_session_get_state = (__typeof__(&ot_session_get_state))dlsym(lib, "ot_session_get_state"); if (p_ot_session_get_state == NULL) ok = 0;
    p_ot_session_get_terminal_state = (__typeof__(&ot_session_get_terminal_state))dlsym(lib, "ot_session_get_terminal_state"); if (p_ot_session_get_terminal_state == NULL) ok = 0;
    p_ot_session_input_feed = (__typeof__(&ot_session_input_feed))dlsym(lib, "ot_session_input_feed"); if (p_ot_session_input_feed == NULL) ok = 0;
    p_ot_session_resize_renderer = (__typeof__(&ot_session_resize_renderer))dlsym(lib, "ot_session_resize_renderer"); if (p_ot_session_resize_renderer == NULL) ok = 0;
    p_ot_session_get_renderer_state = (__typeof__(&ot_session_get_renderer_state))dlsym(lib, "ot_session_get_renderer_state"); if (p_ot_session_get_renderer_state == NULL) ok = 0;
    p_ot_scene_create_node = (__typeof__(&ot_scene_create_node))dlsym(lib, "ot_scene_create_node"); if (p_ot_scene_create_node == NULL) ok = 0;
    p_ot_scene_destroy_node = (__typeof__(&ot_scene_destroy_node))dlsym(lib, "ot_scene_destroy_node"); if (p_ot_scene_destroy_node == NULL) ok = 0;
    p_ot_scene_move_node = (__typeof__(&ot_scene_move_node))dlsym(lib, "ot_scene_move_node"); if (p_ot_scene_move_node == NULL) ok = 0;
    p_ot_scene_set_style = (__typeof__(&ot_scene_set_style))dlsym(lib, "ot_scene_set_style"); if (p_ot_scene_set_style == NULL) ok = 0;
    p_ot_scene_set_paint = (__typeof__(&ot_scene_set_paint))dlsym(lib, "ot_scene_set_paint"); if (p_ot_scene_set_paint == NULL) ok = 0;
    p_ot_scene_set_text = (__typeof__(&ot_scene_set_text))dlsym(lib, "ot_scene_set_text"); if (p_ot_scene_set_text == NULL) ok = 0;
    p_ot_scene_set_text_options = (__typeof__(&ot_scene_set_text_options))dlsym(lib, "ot_scene_set_text_options"); if (p_ot_scene_set_text_options == NULL) ok = 0;
    p_ot_scene_paint = (__typeof__(&ot_scene_paint))dlsym(lib, "ot_scene_paint"); if (p_ot_scene_paint == NULL) ok = 0;
    p_ot_scene_frame_commit = (__typeof__(&ot_scene_frame_commit))dlsym(lib, "ot_scene_frame_commit"); if (p_ot_scene_frame_commit == NULL) ok = 0;
    p_ot_terminal_flush_input = (__typeof__(&ot_terminal_flush_input))dlsym(lib, "ot_terminal_flush_input"); if (p_ot_terminal_flush_input == NULL) ok = 0;
    if (!ok) {
        dlclose(lib);
        return 0;
    }
    return 1;
}

static int load_library(void) {
    if (p_ot_context_create != NULL) return 1;
    const char *env = getenv("BLOOD_OPENTUI_LIB");
    if (env != NULL && env[0] != '\0') {
        if (load_library_path(env)) return 1;
    }
    char exe[PATH_MAX];
    uint32_t size = (uint32_t)sizeof(exe);
    if (_NSGetExecutablePath(exe, &size) == 0) {
        char real[PATH_MAX];
        if (realpath(exe, real) != NULL) {
            char dir[PATH_MAX];
            strncpy(dir, real, sizeof(dir) - 1);
            dir[sizeof(dir) - 1] = '\0';
            char *slash = strrchr(dir, '/');
            if (slash != NULL) {
                *slash = '\0';
                char candidate[PATH_MAX];
                snprintf(candidate, sizeof(candidate), "%s/libopentui.dylib", dir);
                if (load_library_path(candidate)) return 1;
                snprintf(candidate, sizeof(candidate), "%s/../libs/opentui/libopentui.dylib", dir);
                if (load_library_path(candidate)) return 1;
                snprintf(candidate, sizeof(candidate), "%s/../vendor/opentui/libopentui.dylib", dir);
                if (load_library_path(candidate)) return 1;
            }
        }
    }
    if (load_library_path("libs/opentui/libopentui.dylib")) return 1;
    if (load_library_path("vendor/opentui/libopentui.dylib")) return 1;
    return 0;
}

static uint64_t mono_now(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static void sleep_ms(long ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

static ot_handle *node_handle(OtApp *app, uint32_t node) {
    if (node == 0u || node > app->node_count) return NULL;
    return &app->nodes[node - 1u];
}

static int drain_stdout(OtApp *app) {
    for (int i = 0; i < 128; i++) {
        uint32_t written = 0;
        ot_status st = p_ot_session_drain_stdout(app->ctx, &app->session, 65536u, &written);
        if (st != OT_OK) return (int)st;
        if (written == 0u) break;
    }
    return (int)OT_OK;
}

static int pump_session(OtApp *app, uint64_t now_ns, int max_rounds) {
    for (int i = 0; i < max_rounds; i++) {
        ot_session_pump_result result;
        memset(&result, 0, sizeof(result));
        result.struct_size = sizeof(result);
        result.abi_version = OT_CONTEXT_ABI_VERSION;
        ot_status st = p_ot_session_pump(app->ctx, &app->session, now_ns, 64u, &result);
        if (st != OT_OK) return (int)st;
        int drained = drain_stdout(app);
        if (drained != (int)OT_OK) return drained;
        if (result.status == OT_PUMP_IDLE || result.status == OT_PUMP_WAIT_UNTIL) break;
        now_ns += 1000000ull;
    }
    return (int)OT_OK;
}

static int drain_and_pump(OtApp *app, uint64_t now_ns) {
    int drained = drain_stdout(app);
    if (drained != (int)OT_OK) return drained;
    return pump_session(app, now_ns, 4);
}

static void push_key(OtApp *app, uint32_t code, uint32_t modifiers, uint32_t action) {
    if (app->key_count >= OTUI_KEY_QUEUE) return;
    app->keys[app->key_tail].code = code;
    app->keys[app->key_tail].modifiers = modifiers;
    app->keys[app->key_tail].action = action;
    app->key_tail = (app->key_tail + 1u) % OTUI_KEY_QUEUE;
    app->key_count++;
}

static int feed_bytes(OtApp *app, const uint8_t *bytes, uint32_t len, uint64_t now_ns) {
    uint32_t offset = 0u;
    int guard = 0;
    while (guard++ < 128) {
        ot_input_event events[16];
        uint8_t payload[4384];
        ot_input_drain drain;
        memset(&drain, 0, sizeof(drain));
        drain.struct_size = sizeof(drain);
        drain.abi_version = OT_CONTEXT_ABI_VERSION;
        const uint8_t *at = (offset < len) ? bytes + offset : NULL;
        uint32_t count = (offset < len) ? (len - offset) : 0u;
        ot_status st = p_ot_session_input_feed(app->ctx, &app->session, at, count, now_ns,
            events, 16u, payload, (uint32_t)sizeof(payload), &drain);
        if (st != OT_OK) return (int)st;
        for (uint32_t i = 0u; i < drain.count; i++) {
            const ot_input_event *ev = &events[i];
            if (ev->kind == OT_INPUT_KEY && (ev->action == OT_INPUT_KEY_PRESS || ev->action == OT_INPUT_KEY_REPEAT)) {
                push_key(app, ev->code, ev->modifiers, ev->action);
            }
        }
        app->input_deadline = drain.deadline_ns;
        if (drain.consumed == 0u) break;
        offset += drain.consumed;
        if (offset >= len) break;
    }
    return (int)OT_OK;
}

uint64_t blood_ot_app_new(uint32_t width, uint32_t height) {
    if (!load_library()) return 0u;
    if (width == 0u) width = 80u;
    if (height == 0u) height = 24u;
    OtApp *app = (OtApp *)calloc(1u, sizeof(OtApp));
    if (app == NULL) return 0u;
    app->width = width;
    app->height = height;
    app->background[0] = 16u;
    app->background[1] = 18u;
    app->background[2] = 23u;
    app->background[3] = 255u;

    ot_context_options copts;
    memset(&copts, 0, sizeof(copts));
    copts.struct_size = sizeof(copts);
    copts.abi_version = OT_CONTEXT_ABI_VERSION;
    copts.object_capacity = 1024u;
    copts.render_cells_max = 1048576u;
    if (p_ot_context_create(&copts, &app->ctx) != OT_OK || app->ctx == NULL) {
        free(app);
        return 0u;
    }

    ot_session_options sopts;
    memset(&sopts, 0, sizeof(sopts));
    sopts.struct_size = sizeof(sopts);
    sopts.abi_version = OT_CONTEXT_ABI_VERSION;
    sopts.chunk_size = 8192u;
    sopts.span_capacity = 128u;
    sopts.max_bytes = 8192ull * 128ull;
    sopts.control_capacity = 4096u;
    if (p_ot_session_create(app->ctx, &sopts, &app->session) != OT_OK) {
        p_ot_context_destroy(app->ctx);
        free(app);
        return 0u;
    }

    ot_session_renderer_options ropts;
    memset(&ropts, 0, sizeof(ropts));
    ropts.struct_size = sizeof(ropts);
    ropts.abi_version = OT_CONTEXT_ABI_VERSION;
    ropts.width = width;
    ropts.height = height;
    ropts.remote = 0u;
    if (p_ot_session_attach_renderer(app->ctx, &app->session, &ropts) != OT_OK) {
        p_ot_session_cancel(app->ctx, &app->session);
        p_ot_session_destroy(app->ctx, &app->session);
        p_ot_context_destroy(app->ctx);
        free(app);
        return 0u;
    }

    ot_session_terminal_options topts;
    memset(&topts, 0, sizeof(topts));
    topts.struct_size = sizeof(topts);
    topts.abi_version = OT_CONTEXT_ABI_VERSION;
    topts.flags = OT_TERMINAL_ALTERNATE_SCREEN | OT_TERMINAL_CLEAR_ON_CLOSE | OT_TERMINAL_SYNC_ALWAYS;
    topts.kitty_keyboard_flags = OT_KITTY_KEYBOARD_DISAMBIGUATE | OT_KITTY_KEYBOARD_ALTERNATE_KEYS;
    if (p_ot_session_setup_terminal(app->ctx, &app->session, &topts) != OT_OK) {
        p_ot_session_cancel(app->ctx, &app->session);
        p_ot_session_destroy(app->ctx, &app->session);
        p_ot_context_destroy(app->ctx);
        free(app);
        return 0u;
    }

    uint64_t now = mono_now();
    for (int i = 0; i < 500; i++) {
        uint32_t phase = 0u;
        p_ot_session_get_terminal_state(app->ctx, &app->session, &phase);
        if (phase == OT_TERMINAL_ACTIVE) break;
        pump_session(app, now, 4);
        drain_stdout(app);
        now = mono_now();
        sleep_ms(1);
    }
    return (uint64_t)(uintptr_t)app;
}

int32_t blood_ot_app_close(uint64_t handle) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL) return (int)OT_INVALID_ARGUMENT;
    if (app->ctx != NULL) {
        int status = (int)p_ot_session_close(app->ctx, &app->session);
        if (status == OT_OK) {
            uint64_t now = mono_now();
            for (int i = 0; i < 1000; i++) {
                pump_session(app, now, 4);
                drain_stdout(app);
                uint32_t state = 0u;
                p_ot_session_get_state(app->ctx, &app->session, &state);
                if (state == OT_SESSION_CLOSED_STATE) break;
                uint32_t phase = 0u;
                p_ot_session_get_terminal_state(app->ctx, &app->session, &phase);
                if (phase == OT_TERMINAL_RESTORED || phase == OT_TERMINAL_CANCELLED) {
                    drain_stdout(app);
                    pump_session(app, now, 4);
                    if (state == OT_SESSION_CLOSED_STATE) break;
                }
                now = mono_now();
                sleep_ms(1);
            }
        }
        uint32_t state = 0u;
        p_ot_session_get_state(app->ctx, &app->session, &state);
        if (state != OT_SESSION_CLOSED_STATE && state != OT_SESSION_FAILED && state != OT_SESSION_CANCELLED_STATE) {
            p_ot_session_cancel(app->ctx, &app->session);
        }
        p_ot_session_destroy(app->ctx, &app->session);
        p_ot_context_destroy(app->ctx);
        p_ot_terminal_flush_input();
    }
    free(app);
    return (int)OT_OK;
}

int32_t blood_ot_resize(uint64_t handle, uint32_t width, uint32_t height) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || width == 0u || height == 0u) return (int)OT_INVALID_ARGUMENT;
    if (app->width == width && app->height == height) return (int)OT_OK;
    ot_status st = p_ot_session_resize_renderer(app->ctx, &app->session, width, height);
    if (st != OT_OK) {
        uint64_t now = mono_now();
        drain_and_pump(app, now);
        st = p_ot_session_resize_renderer(app->ctx, &app->session, width, height);
    }
    if (st == OT_OK) {
        app->width = width;
        app->height = height;
    }
    return (int)st;
}

int32_t blood_ot_io_tick(uint64_t handle, uint64_t now_ns) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL) return (int)OT_INVALID_ARGUMENT;
    uint8_t buf[2048];
    struct pollfd pfd;
    pfd.fd = 0;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int ready = poll(&pfd, 1, 0);
    if (ready > 0 && (pfd.revents & POLLIN) != 0) {
        ssize_t n = read(0, buf, sizeof(buf));
        if (n > 0) {
            int fed = feed_bytes(app, buf, (uint32_t)n, now_ns);
            if (fed != (int)OT_OK) return fed;
        }
    }
    if (app->input_deadline != 0u && now_ns >= app->input_deadline) {
        int fed = feed_bytes(app, NULL, 0u, now_ns);
        if (fed != (int)OT_OK) return fed;
    }
    int st = pump_session(app, now_ns, 8);
    if (st != (int)OT_OK) return st;
    return drain_stdout(app);
}

int32_t blood_ot_next_key(uint64_t handle, uint32_t *code, uint32_t *modifiers, uint32_t *action) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || code == NULL || modifiers == NULL || action == NULL) return (int)OT_INVALID_ARGUMENT;
    if (app->key_count == 0u) return 0;
    OtuiKey key = app->keys[app->key_head];
    app->key_head = (app->key_head + 1u) % OTUI_KEY_QUEUE;
    app->key_count--;
    *code = key.code;
    *modifiers = key.modifiers;
    *action = key.action;
    return 1;
}

int32_t blood_ot_set_background(uint64_t handle, uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL) return (int)OT_INVALID_ARGUMENT;
    app->background[0] = r;
    app->background[1] = g;
    app->background[2] = b;
    app->background[3] = a;
    return (int)OT_OK;
}

uint32_t blood_ot_scene_begin(uint64_t handle) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL) return 0u;
    for (uint32_t i = app->node_count; i > 0u; i--) {
        p_ot_scene_destroy_node(app->ctx, &app->nodes[i - 1u]);
    }
    app->node_count = 0u;
    app->has_root = 0;
    uint32_t num = app->next_num;
    if (num == 0u) num = 1u;
    app->next_num = num + 1u;
    ot_handle root = app->nodes[0];
    memset(&root, 0, sizeof(root));
    ot_status st = p_ot_scene_create_node(app->ctx, &app->session, OT_SCENE_ROOT, num, &root);
    if (st != OT_OK) return 0u;
    app->nodes[0] = root;
    app->child_counts[0] = 0u;
    app->node_count = 1u;
    app->has_root = 1;
    return 1u;
}

uint32_t blood_ot_node_new(uint64_t handle, uint32_t kind, uint32_t parent_id) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || parent_id == 0u || parent_id > app->node_count) return 0u;
    if (app->node_count >= OTUI_MAX_NODES) return 0u;
    ot_handle node;
    memset(&node, 0, sizeof(node));
    uint32_t num = app->next_num;
    if (num == 0u) num = 1u;
    app->next_num = num + 1u;
    ot_status st = p_ot_scene_create_node(app->ctx, &app->session, kind, num, &node);
    if (st != OT_OK) return 0u;
    uint32_t idx = app->node_count;
    app->nodes[idx] = node;
    app->child_counts[idx] = 0u;
    app->node_count = idx + 1u;
    ot_handle *parent = node_handle(app, parent_id);
    if (parent == NULL) return 0u;
    uint32_t child_index = app->child_counts[parent_id - 1u];
    st = p_ot_scene_move_node(app->ctx, &node, parent, child_index);
    if (st != OT_OK) return 0u;
    app->child_counts[parent_id - 1u] = child_index + 1u;
    return idx + 1u;
}

int32_t blood_ot_style_enum(uint64_t handle, uint32_t node_id, uint32_t kind, uint32_t value) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    return (int)p_ot_scene_set_style(app->ctx, node, OT_STYLE_ENUM, kind, OT_EDGE_NONE, OT_UNIT_UNDEFINED, (float)value, 0u);
}

int32_t blood_ot_style_float(uint64_t handle, uint32_t node_id, uint32_t kind, float value) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    return (int)p_ot_scene_set_style(app->ctx, node, OT_STYLE_FLOAT, kind, OT_EDGE_NONE, OT_UNIT_UNDEFINED, value, 0u);
}

int32_t blood_ot_style_value(uint64_t handle, uint32_t node_id, uint32_t kind, uint32_t edge, uint32_t unit, float value) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    return (int)p_ot_scene_set_style(app->ctx, node, OT_STYLE_VALUE, kind, edge, unit, value, 0u);
}

int32_t blood_ot_set_paint(
    uint64_t handle, uint32_t node_id,
    uint8_t bg_r, uint8_t bg_g, uint8_t bg_b, uint8_t bg_a,
    uint8_t border_r, uint8_t border_g, uint8_t border_b, uint8_t border_a,
    uint32_t border_sides, uint32_t border_style, uint32_t should_fill, uint32_t focusable, int32_t z_index
) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    ot_scene_paint_options options;
    memset(&options, 0, sizeof(options));
    options.struct_size = sizeof(options);
    options.abi_version = OT_CONTEXT_ABI_VERSION;
    options.opacity = 1.0f;
    options.z_index = z_index;
    options.border_sides = border_sides;
    options.border_style = border_style;
    options.should_fill = should_fill;
    options.focusable = focusable;
    options.background[0] = bg_r;
    options.background[1] = bg_g;
    options.background[2] = bg_b;
    options.background[3] = bg_a;
    options.border_color[0] = border_r;
    options.border_color[1] = border_g;
    options.border_color[2] = border_b;
    options.border_color[3] = border_a;
    return (int)p_ot_scene_set_paint(app->ctx, node, &options);
}

int32_t blood_ot_set_text(uint64_t handle, uint32_t node_id, const uint8_t *bytes, size_t len) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    if (len > 0xFFFFFFFFull) return (int)OT_INVALID_ARGUMENT;
    return (int)p_ot_scene_set_text(app->ctx, node, len == 0u ? NULL : bytes, (uint32_t)len);
}

int32_t blood_ot_set_text_options(
    uint64_t handle, uint32_t node_id,
    uint8_t fg_r, uint8_t fg_g, uint8_t fg_b, uint8_t fg_a,
    uint8_t bg_r, uint8_t bg_g, uint8_t bg_b, uint8_t bg_a,
    uint32_t attributes, uint32_t wrap_mode, uint32_t align, uint32_t truncate
) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    ot_scene_text_options options;
    memset(&options, 0, sizeof(options));
    options.struct_size = sizeof(options);
    options.abi_version = OT_CONTEXT_ABI_VERSION;
    options.foreground[0] = fg_r;
    options.foreground[1] = fg_g;
    options.foreground[2] = fg_b;
    options.foreground[3] = fg_a;
    options.background[0] = bg_r;
    options.background[1] = bg_g;
    options.background[2] = bg_b;
    options.background[3] = bg_a;
    options.attributes = attributes;
    options.wrap_mode = wrap_mode;
    options.text_align = align;
    options.truncate = truncate;
    return (int)p_ot_scene_set_text_options(app->ctx, node, &options);
}

int32_t blood_ot_present(uint64_t handle) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL) return (int)OT_INVALID_ARGUMENT;
    if (!app->has_root) return (int)OT_INVALID_PHASE;
    uint64_t now = mono_now();
    for (int attempt = 0; attempt < 4; attempt++) {
        drain_and_pump(app, now);
        ot_scene_frame_request frame;
        memset(&frame, 0, sizeof(frame));
        frame.struct_size = sizeof(frame);
        frame.abi_version = OT_CONTEXT_ABI_VERSION;
        ot_status st = p_ot_scene_paint(app->ctx, &app->session, app->background, 0u, 0u, &frame);
        if (st != OT_OK) return (int)st;
        uint32_t render_status = 0u;
        st = p_ot_scene_frame_commit(app->ctx, &app->session, &frame, 1u, &render_status);
        if (st != OT_OK) return (int)st;
        int drained = drain_stdout(app);
        if (drained != (int)OT_OK) return drained;
        int pumped = pump_session(app, now, 8);
        if (pumped != (int)OT_OK) return pumped;
        drain_stdout(app);
        ot_session_renderer_state state;
        memset(&state, 0, sizeof(state));
        state.struct_size = sizeof(state);
        state.abi_version = OT_CONTEXT_ABI_VERSION;
        if (p_ot_session_get_renderer_state(app->ctx, &app->session, &state) == OT_OK) {
            if (state.frame_pending == 0u && render_status != OT_RENDER_SKIPPED && render_status != OT_RENDER_FAILED) {
                return (int)OT_OK;
            }
        } else {
            return (int)OT_OK;
        }
        now = mono_now();
        sleep_ms(1);
    }
    return (int)OT_OK;
}
#include "opentui.h"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <direct.h>
#include <fcntl.h>
#include <io.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifndef ENABLE_VIRTUAL_TERMINAL_INPUT
#define ENABLE_VIRTUAL_TERMINAL_INPUT 0x0200
#endif
#ifndef ENABLE_VIRTUAL_TERMINAL_PROCESSING
#define ENABLE_VIRTUAL_TERMINAL_PROCESSING 0x0004
#endif
#ifndef PATH_MAX
#define PATH_MAX 4096
#endif
typedef intptr_t ssize_t;
#define OTUI_DIR_SEP "\\"
#else
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <dlfcn.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
#define OTUI_DIR_SEP "/"
#endif

#ifdef _WIN32
#define OTUI_LIB_NAME "opentui.dll"
#elif defined(__APPLE__)
#define OTUI_LIB_NAME "libopentui.dylib"
#else
#define OTUI_LIB_NAME "libopentui.so"
#endif

#define OTUI_MAX_NODES 2048
#define OTUI_KEY_QUEUE 256
#define OTUI_MOUSE_QUEUE 256

typedef struct {
    uint32_t code;
    uint32_t modifiers;
    uint32_t action;
} OtuiKey;

typedef struct {
    uint32_t code;
    uint32_t action;
    uint32_t x;
    uint32_t y;
} OtuiMouse;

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
    OtuiMouse mice[OTUI_MOUSE_QUEUE];
    uint32_t mouse_head;
    uint32_t mouse_tail;
    uint32_t mouse_count;
    uint64_t input_deadline;
    int has_root;
    int split;
    uint32_t terminal_width;
    uint32_t terminal_height;
    uint32_t footer_height;
    uint32_t pinned_offset;
    uint32_t published_rows;
    ot_handle snapshot_buffer;
    int has_snapshot_buffer;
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
static __typeof__(&ot_session_input_expect) p_ot_session_input_expect;
static __typeof__(&ot_session_control) p_ot_session_control;
static __typeof__(&ot_scene_create_node) p_ot_scene_create_node;
static __typeof__(&ot_scene_destroy_node) p_ot_scene_destroy_node;
static __typeof__(&ot_scene_move_node) p_ot_scene_move_node;
static __typeof__(&ot_scene_set_style) p_ot_scene_set_style;
static __typeof__(&ot_scene_set_paint) p_ot_scene_set_paint;
static __typeof__(&ot_scene_set_text) p_ot_scene_set_text;
static __typeof__(&ot_scene_set_styled_text) p_ot_scene_set_styled_text;
static __typeof__(&ot_scene_set_text_options) p_ot_scene_set_text_options;
static __typeof__(&ot_scene_paint) p_ot_scene_paint;
static __typeof__(&ot_scene_frame_commit) p_ot_scene_frame_commit;
static __typeof__(&ot_scene_get_cursor_state) p_ot_scene_get_cursor_state;
static __typeof__(&ot_session_render_split) p_ot_session_render_split;
static __typeof__(&ot_session_split_control) p_ot_session_split_control;
static __typeof__(&ot_session_set_screen) p_ot_session_set_screen;
static __typeof__(&ot_buffer_create) p_ot_buffer_create;
static __typeof__(&ot_buffer_destroy) p_ot_buffer_destroy;
static __typeof__(&ot_buffer_resize) p_ot_buffer_resize;
static __typeof__(&ot_buffer_draw) p_ot_buffer_draw;
static __typeof__(&ot_terminal_flush_input) p_ot_terminal_flush_input;

#ifdef _WIN32
typedef HMODULE ot_library;
static ot_library open_library(const char *path) { return LoadLibraryA(path); }
static void *load_symbol(ot_library lib, const char *name) {
    return (void *)(uintptr_t)GetProcAddress(lib, name);
}
static void close_library(ot_library lib) { FreeLibrary(lib); }
#else
typedef void *ot_library;
static ot_library open_library(const char *path) { return dlopen(path, RTLD_NOW | RTLD_LOCAL); }
static void *load_symbol(ot_library lib, const char *name) { return dlsym(lib, name); }
static void close_library(ot_library lib) { dlclose(lib); }
#endif

static int load_library_path(const char *path) {
    ot_library lib = open_library(path);
    if (lib == NULL) return 0;
    int ok = 1;
    p_ot_context_create = (__typeof__(&ot_context_create))load_symbol(lib, "ot_context_create"); if (p_ot_context_create == NULL) ok = 0;
    p_ot_context_destroy = (__typeof__(&ot_context_destroy))load_symbol(lib, "ot_context_destroy"); if (p_ot_context_destroy == NULL) ok = 0;
    p_ot_session_create = (__typeof__(&ot_session_create))load_symbol(lib, "ot_session_create"); if (p_ot_session_create == NULL) ok = 0;
    p_ot_session_attach_renderer = (__typeof__(&ot_session_attach_renderer))load_symbol(lib, "ot_session_attach_renderer"); if (p_ot_session_attach_renderer == NULL) ok = 0;
    p_ot_session_setup_terminal = (__typeof__(&ot_session_setup_terminal))load_symbol(lib, "ot_session_setup_terminal"); if (p_ot_session_setup_terminal == NULL) ok = 0;
    p_ot_session_pump = (__typeof__(&ot_session_pump))load_symbol(lib, "ot_session_pump"); if (p_ot_session_pump == NULL) ok = 0;
    p_ot_session_drain_stdout = (__typeof__(&ot_session_drain_stdout))load_symbol(lib, "ot_session_drain_stdout"); if (p_ot_session_drain_stdout == NULL) ok = 0;
    p_ot_session_close = (__typeof__(&ot_session_close))load_symbol(lib, "ot_session_close"); if (p_ot_session_close == NULL) ok = 0;
    p_ot_session_cancel = (__typeof__(&ot_session_cancel))load_symbol(lib, "ot_session_cancel"); if (p_ot_session_cancel == NULL) ok = 0;
    p_ot_session_destroy = (__typeof__(&ot_session_destroy))load_symbol(lib, "ot_session_destroy"); if (p_ot_session_destroy == NULL) ok = 0;
    p_ot_session_get_state = (__typeof__(&ot_session_get_state))load_symbol(lib, "ot_session_get_state"); if (p_ot_session_get_state == NULL) ok = 0;
    p_ot_session_get_terminal_state = (__typeof__(&ot_session_get_terminal_state))load_symbol(lib, "ot_session_get_terminal_state"); if (p_ot_session_get_terminal_state == NULL) ok = 0;
    p_ot_session_input_feed = (__typeof__(&ot_session_input_feed))load_symbol(lib, "ot_session_input_feed"); if (p_ot_session_input_feed == NULL) ok = 0;
    p_ot_session_resize_renderer = (__typeof__(&ot_session_resize_renderer))load_symbol(lib, "ot_session_resize_renderer"); if (p_ot_session_resize_renderer == NULL) ok = 0;
    p_ot_session_get_renderer_state = (__typeof__(&ot_session_get_renderer_state))load_symbol(lib, "ot_session_get_renderer_state"); if (p_ot_session_get_renderer_state == NULL) ok = 0;
    p_ot_session_input_expect = (__typeof__(&ot_session_input_expect))load_symbol(lib, "ot_session_input_expect"); if (p_ot_session_input_expect == NULL) ok = 0;
    p_ot_session_control = (__typeof__(&ot_session_control))load_symbol(lib, "ot_session_control"); if (p_ot_session_control == NULL) ok = 0;
    p_ot_scene_create_node = (__typeof__(&ot_scene_create_node))load_symbol(lib, "ot_scene_create_node"); if (p_ot_scene_create_node == NULL) ok = 0;
    p_ot_scene_destroy_node = (__typeof__(&ot_scene_destroy_node))load_symbol(lib, "ot_scene_destroy_node"); if (p_ot_scene_destroy_node == NULL) ok = 0;
    p_ot_scene_move_node = (__typeof__(&ot_scene_move_node))load_symbol(lib, "ot_scene_move_node"); if (p_ot_scene_move_node == NULL) ok = 0;
    p_ot_scene_set_style = (__typeof__(&ot_scene_set_style))load_symbol(lib, "ot_scene_set_style"); if (p_ot_scene_set_style == NULL) ok = 0;
    p_ot_scene_set_paint = (__typeof__(&ot_scene_set_paint))load_symbol(lib, "ot_scene_set_paint"); if (p_ot_scene_set_paint == NULL) ok = 0;
    p_ot_scene_set_text = (__typeof__(&ot_scene_set_text))load_symbol(lib, "ot_scene_set_text"); if (p_ot_scene_set_text == NULL) ok = 0;
    p_ot_scene_set_styled_text = (__typeof__(&ot_scene_set_styled_text))load_symbol(lib, "ot_scene_set_styled_text"); if (p_ot_scene_set_styled_text == NULL) ok = 0;
    p_ot_scene_set_text_options = (__typeof__(&ot_scene_set_text_options))load_symbol(lib, "ot_scene_set_text_options"); if (p_ot_scene_set_text_options == NULL) ok = 0;
    p_ot_scene_paint = (__typeof__(&ot_scene_paint))load_symbol(lib, "ot_scene_paint"); if (p_ot_scene_paint == NULL) ok = 0;
    p_ot_scene_frame_commit = (__typeof__(&ot_scene_frame_commit))load_symbol(lib, "ot_scene_frame_commit"); if (p_ot_scene_frame_commit == NULL) ok = 0;
    p_ot_scene_get_cursor_state = (__typeof__(&ot_scene_get_cursor_state))load_symbol(lib, "ot_scene_get_cursor_state"); if (p_ot_scene_get_cursor_state == NULL) ok = 0;
    p_ot_session_render_split = (__typeof__(&ot_session_render_split))load_symbol(lib, "ot_session_render_split"); if (p_ot_session_render_split == NULL) ok = 0;
    p_ot_session_split_control = (__typeof__(&ot_session_split_control))load_symbol(lib, "ot_session_split_control"); if (p_ot_session_split_control == NULL) ok = 0;
    p_ot_session_set_screen = (__typeof__(&ot_session_set_screen))load_symbol(lib, "ot_session_set_screen"); if (p_ot_session_set_screen == NULL) ok = 0;
    p_ot_buffer_create = (__typeof__(&ot_buffer_create))load_symbol(lib, "ot_buffer_create"); if (p_ot_buffer_create == NULL) ok = 0;
    p_ot_buffer_destroy = (__typeof__(&ot_buffer_destroy))load_symbol(lib, "ot_buffer_destroy"); if (p_ot_buffer_destroy == NULL) ok = 0;
    p_ot_buffer_resize = (__typeof__(&ot_buffer_resize))load_symbol(lib, "ot_buffer_resize"); if (p_ot_buffer_resize == NULL) ok = 0;
    p_ot_buffer_draw = (__typeof__(&ot_buffer_draw))load_symbol(lib, "ot_buffer_draw"); if (p_ot_buffer_draw == NULL) ok = 0;
    p_ot_terminal_flush_input = (__typeof__(&ot_terminal_flush_input))load_symbol(lib, "ot_terminal_flush_input"); if (p_ot_terminal_flush_input == NULL) ok = 0;
    if (!ok) {
        close_library(lib);
        return 0;
    }
    return 1;
}

static int try_library_in_dir(const char *dir) {
    char candidate[PATH_MAX];
    snprintf(candidate, sizeof(candidate), "%s" OTUI_DIR_SEP "%s", dir, OTUI_LIB_NAME);
    if (load_library_path(candidate)) return 1;
    snprintf(candidate, sizeof(candidate), "%s" OTUI_DIR_SEP ".." OTUI_DIR_SEP "libs" OTUI_DIR_SEP "opentui" OTUI_DIR_SEP "%s", dir, OTUI_LIB_NAME);
    if (load_library_path(candidate)) return 1;
    snprintf(candidate, sizeof(candidate), "%s" OTUI_DIR_SEP ".." OTUI_DIR_SEP "vendor" OTUI_DIR_SEP "opentui" OTUI_DIR_SEP "%s", dir, OTUI_LIB_NAME);
    if (load_library_path(candidate)) return 1;
    return 0;
}

static int exe_dir(char *dir, size_t cap) {
#ifdef _WIN32
    DWORD n = GetModuleFileNameA(NULL, dir, (DWORD)cap);
    if (n == 0 || (size_t)n >= cap) return 0;
    char *slash = strrchr(dir, '\\');
    char *fwd = strrchr(dir, '/');
    if (fwd != NULL && (slash == NULL || fwd > slash)) slash = fwd;
    if (slash == NULL) return 0;
    *slash = '\0';
    return 1;
#elif defined(__APPLE__)
    char raw[PATH_MAX];
    uint32_t size = (uint32_t)sizeof(raw);
    if (_NSGetExecutablePath(raw, &size) != 0) return 0;
    char resolved[PATH_MAX];
    const char *src = realpath(raw, resolved) != NULL ? resolved : raw;
    if (strlen(src) >= cap) return 0;
    strncpy(dir, src, cap - 1);
    dir[cap - 1] = '\0';
    char *slash = strrchr(dir, '/');
    if (slash == NULL) return 0;
    *slash = '\0';
    return 1;
#else
    char raw[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", raw, sizeof(raw) - 1);
    if (n <= 0) return 0;
    raw[n] = '\0';
    if ((size_t)n >= cap) return 0;
    strncpy(dir, raw, cap - 1);
    dir[cap - 1] = '\0';
    char *slash = strrchr(dir, '/');
    if (slash == NULL) return 0;
    *slash = '\0';
    return 1;
#endif
}

static int load_library(void) {
    if (p_ot_context_create != NULL) return 1;
    const char *env = getenv("BLOOD_OPENTUI_LIB");
    if (env != NULL && env[0] != '\0') {
        if (load_library_path(env)) return 1;
    }
    char dir[PATH_MAX];
    if (exe_dir(dir, sizeof(dir))) {
        if (try_library_in_dir(dir)) return 1;
    }
    char candidate[PATH_MAX];
    snprintf(candidate, sizeof(candidate), "libs/opentui/%s", OTUI_LIB_NAME);
    if (load_library_path(candidate)) return 1;
    snprintf(candidate, sizeof(candidate), "vendor/opentui/%s", OTUI_LIB_NAME);
    if (load_library_path(candidate)) return 1;
    return load_library_path(OTUI_LIB_NAME);
}

static uint64_t mono_now(void) {
#ifdef _WIN32
    LARGE_INTEGER freq;
    LARGE_INTEGER counter;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&counter);
    return (uint64_t)((double)counter.QuadPart * 1000000000.0 / (double)freq.QuadPart);
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
#endif
}

static void sleep_ms(long ms) {
#ifdef _WIN32
    Sleep((DWORD)ms);
#else
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
#endif
}

#ifdef _WIN32
static DWORD saved_stdin_mode = 0;
static DWORD saved_stdout_mode = 0;
static int saved_stdin_mode_ok = 0;
static int saved_stdout_mode_ok = 0;
static int console_ready = 0;

static void console_setup(void) {
    if (console_ready) return;
    console_ready = 1;
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    HANDLE hin = GetStdHandle(STD_INPUT_HANDLE);
    DWORD mode = 0;
    if (hin != NULL && hin != INVALID_HANDLE_VALUE && GetConsoleMode(hin, &mode)) {
        saved_stdin_mode = mode;
        saved_stdin_mode_ok = 1;
        DWORD raw = ENABLE_VIRTUAL_TERMINAL_INPUT;
        if (!SetConsoleMode(hin, raw)) {
            SetConsoleMode(hin, mode & ~(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT));
        }
    }
    HANDLE hout = GetStdHandle(STD_OUTPUT_HANDLE);
    if (hout != NULL && hout != INVALID_HANDLE_VALUE && GetConsoleMode(hout, &mode)) {
        saved_stdout_mode = mode;
        saved_stdout_mode_ok = 1;
        SetConsoleMode(hout, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
    }
}

static void console_restore(void) {
    if (!console_ready) return;
    if (saved_stdin_mode_ok) {
        HANDLE hin = GetStdHandle(STD_INPUT_HANDLE);
        if (hin != NULL && hin != INVALID_HANDLE_VALUE) SetConsoleMode(hin, saved_stdin_mode);
        saved_stdin_mode_ok = 0;
    }
    if (saved_stdout_mode_ok) {
        HANDLE hout = GetStdHandle(STD_OUTPUT_HANDLE);
        if (hout != NULL && hout != INVALID_HANDLE_VALUE) SetConsoleMode(hout, saved_stdout_mode);
        saved_stdout_mode_ok = 0;
    }
    console_ready = 0;
}
#else
static void console_setup(void) {}
static void console_restore(void) {}
#endif

static int stdin_readable(long timeout_ms) {
#ifdef _WIN32
    HANDLE hin = GetStdHandle(STD_INPUT_HANDLE);
    if (hin == NULL || hin == INVALID_HANDLE_VALUE) return 0;
    DWORD wait = WaitForSingleObject(hin, timeout_ms < 0 ? INFINITE : (DWORD)timeout_ms);
    return wait == WAIT_OBJECT_0 ? 1 : 0;
#else
    struct pollfd pfd;
    pfd.fd = 0;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int ready = poll(&pfd, 1, (int)timeout_ms);
    return ready > 0 && (pfd.revents & POLLIN) != 0;
#endif
}

static ssize_t stdin_read_bytes(uint8_t *buf, size_t len) {
#ifdef _WIN32
    HANDLE hin = GetStdHandle(STD_INPUT_HANDLE);
    if (hin == NULL || hin == INVALID_HANDLE_VALUE) return -1;
    DWORD n = 0;
    if (!ReadFile(hin, buf, (DWORD)len, &n, NULL)) {
        DWORD err = GetLastError();
        if (err == ERROR_OPERATION_ABORTED || err == ERROR_BROKEN_PIPE || err == ERROR_HANDLE_EOF) return 0;
        return -1;
    }
    return (ssize_t)n;
#else
    return read(0, buf, len);
#endif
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

static void push_mouse(OtApp *app, uint32_t code, uint32_t action, uint32_t x, uint32_t y) {
    if (app->mouse_count >= OTUI_MOUSE_QUEUE) return;
    app->mice[app->mouse_tail].code = code;
    app->mice[app->mouse_tail].action = action;
    app->mice[app->mouse_tail].x = x;
    app->mice[app->mouse_tail].y = y;
    app->mouse_tail = (app->mouse_tail + 1u) % OTUI_MOUSE_QUEUE;
    app->mouse_count++;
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
            } else if (ev->kind == OT_INPUT_MOUSE && ev->action == OT_INPUT_MOUSE_SCROLL) {
                push_mouse(app, ev->code, ev->action, ev->x, ev->y);
            } else if (ev->kind == OT_INPUT_REPLY && ev->raw_len > 0u) {
                ot_session_control_options control;
                memset(&control, 0, sizeof(control));
                control.struct_size = sizeof(control);
                control.abi_version = OT_CONTEXT_ABI_VERSION;
                control.kind = OT_CONTROL_CAPABILITY_RESPONSE;
                if ((uint64_t)ev->raw_offset + (uint64_t)ev->raw_len <= (uint64_t)sizeof(payload)) {
                    p_ot_session_control(app->ctx, &app->session, &control, payload + ev->raw_offset, ev->raw_len);
                }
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
    console_setup();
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
    topts.flags = OT_TERMINAL_ALTERNATE_SCREEN | OT_TERMINAL_CLEAR_ON_CLOSE | OT_TERMINAL_SYNC_ALWAYS | OT_TERMINAL_MOUSE;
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

uint64_t blood_ot_split_app_new(uint32_t terminal_width, uint32_t terminal_height, uint32_t footer_height) {
    if (!load_library()) return 0u;
    console_setup();
    if (terminal_width == 0u) terminal_width = 80u;
    if (terminal_height == 0u) terminal_height = 24u;
    if (footer_height == 0u) footer_height = 1u;
    if (footer_height > terminal_height) footer_height = terminal_height;
    OtApp *app = (OtApp *)calloc(1u, sizeof(OtApp));
    if (app == NULL) return 0u;
    app->split = 1;
    app->width = terminal_width;
    app->height = footer_height;
    app->terminal_width = terminal_width;
    app->terminal_height = terminal_height;
    app->footer_height = footer_height;
    app->pinned_offset = terminal_height - footer_height;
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
    ropts.width = terminal_width;
    ropts.height = footer_height;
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
    topts.flags = OT_TERMINAL_SYNC_ALWAYS;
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

    uint32_t cursor_y = 0u;
    p_ot_session_input_expect(app->ctx, &app->session, OT_INPUT_EXPECT_CURSOR_POSITION);
    for (int i = 0; i < 12; i++) {
        if (stdin_readable(10)) {
            uint8_t input[512];
            ssize_t count = stdin_read_bytes(input, sizeof(input));
            if (count > 0) feed_bytes(app, input, (uint32_t)count, mono_now());
        }
        pump_session(app, mono_now(), 4);
        drain_stdout(app);
        ot_scene_cursor_state cursor;
        memset(&cursor, 0, sizeof(cursor));
        cursor.struct_size = sizeof(cursor);
        cursor.abi_version = OT_CONTEXT_ABI_VERSION;
        if (p_ot_scene_get_cursor_state(app->ctx, &app->session, &cursor) == OT_OK && cursor.y > 0u) {
            cursor_y = cursor.y;
            if (cursor_y > 1u) break;
        }
    }
    p_ot_session_input_expect(app->ctx, &app->session, 0u);
    if (cursor_y == 0u) cursor_y = 1u;
    if (cursor_y > terminal_height) cursor_y = terminal_height;
    uint32_t seed_rows = cursor_y;

    ot_split_control ctl;
    memset(&ctl, 0, sizeof(ctl));
    ctl.struct_size = sizeof(ctl);
    ctl.abi_version = OT_CONTEXT_ABI_VERSION;
    ctl.command = 0u;
    ctl.arguments[0] = seed_rows;
    ctl.arguments[1] = app->pinned_offset;
    uint32_t offset = 0u;
    p_ot_session_split_control(app->ctx, &app->session, &ctl, &offset);
    app->published_rows = seed_rows;
    pump_session(app, mono_now(), 4);
    drain_stdout(app);

    ot_buffer_options bopts;
    memset(&bopts, 0, sizeof(bopts));
    bopts.struct_size = sizeof(bopts);
    bopts.abi_version = OT_CONTEXT_ABI_VERSION;
    bopts.width = terminal_width;
    bopts.height = 1u;
    bopts.width_method = OT_WIDTH_METHOD_WCWIDTH;
    bopts.flags = 0u;
    if (p_ot_buffer_create(app->ctx, &bopts, &app->snapshot_buffer) == OT_OK) {
        app->has_snapshot_buffer = 1;
    }
    return (uint64_t)(uintptr_t)app;
}

int32_t blood_ot_split_append_line(
    uint64_t handle, const uint8_t *bytes, size_t len,
    uint8_t r, uint8_t g, uint8_t b, uint32_t attributes, uint32_t flags
) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || !app->split || !app->has_snapshot_buffer) return (int)OT_INVALID_ARGUMENT;
    if (len > 0xFFFFFFFFull) return (int)OT_INVALID_ARGUMENT;
    ot_buffer_draw_clear clear;
    memset(&clear, 0, sizeof(clear));
    clear.header.struct_size = sizeof(clear);
    clear.header.abi_version = OT_CONTEXT_ABI_VERSION;
    clear.header.operation = OT_BUFFER_DRAW_CLEAR;
    clear.header.flags = 0u;
    clear.background[0] = 0u;
    clear.background[1] = 0u;
    clear.background[2] = 0u;
    clear.background[3] = 0u;
    p_ot_buffer_draw(app->ctx, &app->snapshot_buffer, NULL, (const ot_buffer_draw_header *)&clear, NULL, NULL, 0u, NULL, 0u);

    ot_buffer_draw_text_record rec;
    memset(&rec, 0, sizeof(rec));
    rec.header.struct_size = sizeof(rec);
    rec.header.abi_version = OT_CONTEXT_ABI_VERSION;
    rec.header.operation = OT_BUFFER_DRAW_TEXT;
    rec.header.flags = 0u;
    rec.x = 0;
    rec.y = 0;
    rec.attributes = attributes;
    rec.foreground[0] = r;
    rec.foreground[1] = g;
    rec.foreground[2] = b;
    rec.foreground[3] = 255u;
    rec.background[0] = 0u;
    rec.background[1] = 0u;
    rec.background[2] = 0u;
    rec.background[3] = 0u;
    rec.max_width = 0u;
    ot_status st = p_ot_buffer_draw(
        app->ctx, &app->snapshot_buffer, NULL, (const ot_buffer_draw_header *)&rec,
        NULL, len == 0u ? NULL : bytes, (uint32_t)len, NULL, 0u
    );
    if (st != OT_OK) return (int)st;

    ot_split_snapshot snap;
    memset(&snap, 0, sizeof(snap));
    snap.buffer = app->snapshot_buffer;
    snap.row_columns = app->terminal_width;
    snap.flags = flags & 3u;
    for (int attempt = 0; attempt < 8; attempt++) {
        uint64_t now = mono_now();
        drain_and_pump(app, now);
        uint32_t out_status = 0u;
        st = p_ot_session_render_split(app->ctx, &app->session, NULL, &snap, 1u, app->pinned_offset, 1u, &out_status);
        if (st != OT_OK) return (int)st;
        drain_and_pump(app, mono_now());
        ot_session_renderer_state state;
        memset(&state, 0, sizeof(state));
        state.struct_size = sizeof(state);
        state.abi_version = OT_CONTEXT_ABI_VERSION;
        int pending = 0;
        if (p_ot_session_get_renderer_state(app->ctx, &app->session, &state) == OT_OK) {
            pending = (int)state.frame_pending;
        }
        if (out_status != OT_RENDER_SKIPPED && pending == 0) {
            if (app->published_rows < 0xFFFFFFFFu) app->published_rows += 1u;
            return (int)OT_OK;
        }
        sleep_ms(1);
    }
    return (int)OT_OK;
}

int32_t blood_ot_present_split(uint64_t handle) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || !app->split) return (int)OT_INVALID_ARGUMENT;
    if (!app->has_root) return (int)OT_INVALID_PHASE;
    for (int attempt = 0; attempt < 4; attempt++) {
        uint64_t now = mono_now();
        drain_and_pump(app, now);
        ot_scene_frame_request frame;
        memset(&frame, 0, sizeof(frame));
        frame.struct_size = sizeof(frame);
        frame.abi_version = OT_CONTEXT_ABI_VERSION;
        ot_status st = p_ot_scene_paint(app->ctx, &app->session, app->background, 0u, 0u, &frame);
        if (st != OT_OK) return (int)st;
        uint32_t out_status = 0u;
        st = p_ot_session_render_split(
            app->ctx, &app->session, &frame, NULL, 0u, app->pinned_offset, 1u, &out_status
        );
        if (st != OT_OK) return (int)st;
        drain_and_pump(app, mono_now());
        ot_session_renderer_state state;
        memset(&state, 0, sizeof(state));
        state.struct_size = sizeof(state);
        state.abi_version = OT_CONTEXT_ABI_VERSION;
        if (p_ot_session_get_renderer_state(app->ctx, &app->session, &state) == OT_OK) {
            if (state.frame_pending == 0u) return (int)OT_OK;
        } else {
            return (int)OT_OK;
        }
        sleep_ms(1);
    }
    return (int)OT_OK;
}

int32_t blood_ot_app_close(uint64_t handle) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL) return (int)OT_INVALID_ARGUMENT;
    if (app->split && app->ctx != NULL) {
        ot_split_control query;
        memset(&query, 0, sizeof(query));
        query.struct_size = sizeof(query);
        query.abi_version = OT_CONTEXT_ABI_VERSION;
        query.command = 2u;
        query.arguments[0] = app->pinned_offset;
        uint32_t current_offset = app->published_rows < app->pinned_offset ? app->published_rows : app->pinned_offset;
        uint32_t queried_offset = current_offset;
        if (p_ot_session_split_control(app->ctx, &app->session, &query, &queried_offset) == OT_OK) {
            current_offset = queried_offset;
        }
        char clear_seq[64];
        int count = snprintf(clear_seq, sizeof(clear_seq), "\x1b[%u;1H\x1b[J", current_offset + 1u);
        if (count > 0) {
            p_ot_session_set_screen(
                app->ctx, &app->session, 0u, app->terminal_width, app->terminal_height,
                (const uint8_t *)clear_seq, (uint32_t)count
            );
            pump_session(app, mono_now(), 8);
            drain_stdout(app);
        }
        ot_split_control ctl;
        memset(&ctl, 0, sizeof(ctl));
        ctl.struct_size = sizeof(ctl);
        ctl.abi_version = OT_CONTEXT_ABI_VERSION;
        ctl.command = 5u;
        uint32_t offset = 0u;
        p_ot_session_split_control(app->ctx, &app->session, &ctl, &offset);
        ctl.command = 3u;
        ctl.arguments[0] = 0u;
        p_ot_session_split_control(app->ctx, &app->session, &ctl, &offset);
        pump_session(app, mono_now(), 4);
        drain_stdout(app);
    }
    if (app->ctx != NULL && app->has_snapshot_buffer) {
        p_ot_buffer_destroy(app->ctx, &app->snapshot_buffer);
        app->has_snapshot_buffer = 0;
    }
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
    console_restore();
    free(app);
    return (int)OT_OK;
}

int32_t blood_ot_resize(uint64_t handle, uint32_t width, uint32_t height) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || width == 0u || height == 0u) return (int)OT_INVALID_ARGUMENT;
    if (app->split) {
        if (app->terminal_width == width && app->terminal_height == height) return (int)OT_OK;
        app->terminal_width = width;
        app->terminal_height = height;
        app->width = width;
        app->height = app->footer_height;
        app->pinned_offset = height > app->footer_height ? height - app->footer_height : 0u;
        ot_status st = p_ot_session_resize_renderer(app->ctx, &app->session, width, app->footer_height);
        if (st != OT_OK) {
            uint64_t now = mono_now();
            drain_and_pump(app, now);
            st = p_ot_session_resize_renderer(app->ctx, &app->session, width, app->footer_height);
        }
        if (app->has_snapshot_buffer) {
            p_ot_buffer_resize(app->ctx, &app->snapshot_buffer, width, 1u);
        }
        ot_split_control ctl;
        memset(&ctl, 0, sizeof(ctl));
        ctl.struct_size = sizeof(ctl);
        ctl.abi_version = OT_CONTEXT_ABI_VERSION;
        ctl.command = 1u;
        ctl.arguments[0] = app->pinned_offset;
        uint32_t offset = 0u;
        p_ot_session_split_control(app->ctx, &app->session, &ctl, &offset);
        return (int)st;
    }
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
    if (stdin_readable(0)) {
        ssize_t n = stdin_read_bytes(buf, sizeof(buf));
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

int32_t blood_ot_next_mouse(uint64_t handle, uint32_t *code, uint32_t *action, uint32_t *x, uint32_t *y) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    if (app == NULL || code == NULL || action == NULL || x == NULL || y == NULL) return (int)OT_INVALID_ARGUMENT;
    if (app->mouse_count == 0u) return 0;
    OtuiMouse mouse = app->mice[app->mouse_head];
    app->mouse_head = (app->mouse_head + 1u) % OTUI_MOUSE_QUEUE;
    app->mouse_count--;
    *code = mouse.code;
    *action = mouse.action;
    *x = mouse.x;
    *y = mouse.y;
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

int32_t blood_ot_set_link_text(
    uint64_t handle, uint32_t node_id,
    const uint8_t *bytes, size_t len,
    const uint8_t *url, size_t url_len,
    uint8_t r, uint8_t g, uint8_t b, uint8_t a,
    uint32_t attributes
) {
    OtApp *app = (OtApp *)(uintptr_t)handle;
    ot_handle *node = node_handle(app, node_id);
    if (node == NULL) return (int)OT_INVALID_ARGUMENT;
    if (len == 0u || len > 0xFFFFFFFFull || url_len == 0u || url_len > 0xFFFFFFFFull) {
        return (int)OT_INVALID_ARGUMENT;
    }
    ot_styled_text_chunk chunk;
    memset(&chunk, 0, sizeof(chunk));
    chunk.struct_size = sizeof(chunk);
    chunk.abi_version = OT_CONTEXT_ABI_VERSION;
    chunk.byte_count = (uint32_t)len;
    chunk.flags = OT_SCENE_TEXT_FOREGROUND | OT_SCENE_TEXT_LINK;
    chunk.foreground[0] = r;
    chunk.foreground[1] = g;
    chunk.foreground[2] = b;
    chunk.foreground[3] = a;
    chunk.background[0] = 0u;
    chunk.background[1] = 0u;
    chunk.background[2] = 0u;
    chunk.background[3] = 0u;
    chunk.attributes = attributes;
    chunk.link_offset = 0u;
    chunk.link_byte_count = (uint32_t)url_len;
    return (int)p_ot_scene_set_styled_text(
        app->ctx, node, bytes, (uint32_t)len, &chunk, 1u, url, (uint32_t)url_len
    );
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
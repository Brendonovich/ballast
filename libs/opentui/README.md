# opentui (Blood FFI bindings)

Typed Blood bindings over the OpenTUI C ABI (`opentui.h`, ABI version 2) plus a
small `shim.c` that adapts the pointer-heavy C record API to Blood's typed
extern-service calls (the same shape as Blood's `pkg/sqlite` binding).

Vendored from `@opentui/core-darwin-arm64@0.9.18`:

- `opentui.h` — OpenTUI C ABI header (MIT; see LICENSE)
- `libopentui.dylib` — macOS arm64 prebuilt library

`shim.c` resolves `libopentui.dylib` at runtime with `dlopen` (env
`BLOOD_OPENTUI_LIB` overrides the search path; otherwise it looks beside the
executable, in `../libs/opentui`, `../vendor/opentui`, and the current directory).
This avoids linking `-lopentui` directly because the prebuilt dylib exports a
`___dso_handle` symbol that conflicts with Blood's runtime object.

The bindings currently cover the scene/session subset needed by Ballast's TUI:
context/session lifecycle, renderer attach/resize, terminal setup and restore,
input feeding/key events, scene nodes, Yoga styles, paint/text options, frame
commit/present, and stdout output draining.

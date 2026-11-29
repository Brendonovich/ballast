# @ballast/module-keyboard

Global keyboard input and synthetic key simulation on the streamer's machine.

## Script API

```ts
import * as Ballast from "@ballast/core";
import * as Keyboard from "@ballast/module-keyboard";
import { Effect } from "effect";

export default Effect.gen(function* () {
  // Events need no connection or resource. This subscribes to the one
  // machine-wide hook the service owns.
  yield* Keyboard.KeyDown.subscribe("key-down", (event) =>
    Effect.log(`${event.key} with ctrl=${event.ctrl}`),
  );

  yield* Keyboard.Hotkey.subscribe(
    "hotkey",
    (event) => Effect.log(event.combo),
    { keys: ["Ctrl", "Shift", "F1"] },
  );

  // Synthetic output is the only reason to acquire a handle.
  const keyboard = yield* Keyboard.output;
  yield* keyboard.tap({ key: "F1" });
  yield* keyboard.toggle({ key: "A", state: "down" });
}) satisfies Ballast.Project;
```

- `KeyDown` / `KeyUp` payloads: `{ key, code, ctrl, shift, alt, meta, at }`.
  `key` is a physical `KeyName`; aliases such as `Cmd`, `Esc` and `/` are
  accepted by `KeyName` parsing in hotkeys and options.
- `Hotkey.subscribe(name, handler, { keys, state? })` records
  `condition: { keys: "Ctrl+Shift+F1", state: "down" }` in the manifest. The
  driver filters before delivery, so two hotkeys do not send each handler the
  other's combos. The bus key for a hotkey is
  `keyboard/local/keyboard/Hotkey#<combo>/<state>`.
- **No connection.** Keyboard is service-level. Its topics use the fixed
  `keyboard/local` bus address, not a bindable connection slot, and the service
  starts one hook while any running script subscribes. There is no connection
  row to create, configure or bind.
- **No key history by default.** All keyboard topics set `history: false`
  because storing keystrokes amounts to a keylogger. A subscription can opt in
  explicitly, but that is a deliberate user/author choice.
- **Exact modifiers**: Ctrl+F1 does not fire while Shift is also held. A key
  release reports the modifiers held at its press.
- `Keyboard.output` declares `keyboard/tap` and `keyboard/toggle` and returns
  their typed client. It is backed by libuiohook's `keyTap` / `keyToggle`.
  `toggle` is a matching down/up pair for push-to-talk. Event-only scripts do
  not need it. The macOS Accessibility permission is service-wide.
- `keys()` returns a `ParamOptionSource` containing every `KeyName`, resolved
  from the service-level keyboard driver.

## Driver (`@ballast/module-keyboard/driver`)

`Driver` is a standalone Effect service (`connect`, `disconnect`, `events`,
`status`, `request`, `options`) with the native addon behind
`KeyboardBackend`. Tests inject a test backend with `layerWith`. The driver
does not import anything from `apps/cli`.

The integration entry exposes a service-level `reconcile` instead of a
per-connection `start`. It collects keyboard topics (and whether synthetic
output was declared) from every running script, starts one listener, and
publishes events with no `connectionId`. Requests and option sources are served
from the same shared instance while no connection record exists.

`connect({ slot, topics, permission? })` takes the manifest topics, including
conditions. Each event carries the agent bus `key` (ordinary topics are
`keyboard/local/<topic>`; hotkeys use the combo key above), so the adapter can
route it without recomputing conditions.

`status` reports `disconnected | connecting | listening | error`, the platform,
the permission state and a macOS hint. `request` returns `{ ok: true }`.

## Native addon

`uiohook-napi` 1.5.5 (libuiohook) is imported lazily inside `listen`, so a
missing prebuild is a driver error rather than a service crash.

- Prebuilds: `napi` for macOS arm64/x64, Windows x64/arm64 and Linux
  x64/arm64/loong64 (X11 only; Wayland is unsupported).
- N-API is ABI-stable. Verified loading under both plain Node 24 and the
  Electron 44.9.1 `ELECTRON_RUN_AS_NODE=1` runtime (Node 24.22, ABI 149)
  without rebuilding. In a packaged Electron app, keep `.node` files (and
  preferably the whole `uiohook-napi/prebuilds` directory) outside asar.
- macOS needs **Accessibility** (and commonly **Input Monitoring**) for the
  process running the service. `uIOhook.start()` succeeds without permission
  and simply delivers no events, so plain Node cannot detect it. The driver
  reports `permission: "unknown"` on macOS; the service passes the permission
  the Electron shell reports (`systemPreferences.isTrustedAccessibilityClient`)
  or overrides `KeyboardBackend` to report the real state. Input Monitoring has
  no public Electron query; a native helper is needed for that half.
- Windows has no extra permission. Some anti-cheat/security software blocks
  global hooks; start errors are reported by the driver.
- The hook is a process singleton, and the service runs one keyboard listener.

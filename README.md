# Ballast

A desktop agent that runs typed Effect scripts against your streaming tools (OBS, VTube Studio,
MIDI, keyboard, WebSocket) and cloud services (Twitch, Ko-fi-style webhooks), with
a cloud that handles OAuth, webhooks and relaying events to your machine.

Scripts are written with Effect and `@ballast/core`. Running a script in plan mode works out the
events, permissions, accounts and settings it needs before it runs.
The desktop shell owns install/update of the background service; the service owns projects,
scripts, connections and local state.

- [docs/PLAN.md](docs/PLAN.md): product and architecture plan
- [docs/HANDOFF.md](docs/HANDOFF.md): current status, decisions and next steps
- [docs/decisions](docs/decisions): decision records 0001–0005

## Install the CLI

macOS arm64, Linux x64 and Windows x64. Needs Node >= 22.18 and tar (curl, cp and ln on macOS
and Linux).

```sh
curl -fsSL https://ballast-release.brendonovich.workers.dev/release/ballast/cli/stable/install.sh | sh
```

```powershell
irm https://ballast-release.brendonovich.workers.dev/release/ballast/cli/stable/install.ps1 | iex
```

`BALLAST_PREFIX` chooses the prefix (`~/.local` on macOS and Linux, `%LOCALAPPDATA%\ballast-cli`
on Windows). Use `.../cli/dev/...` for dev builds; [docs/releasing.md](docs/releasing.md) covers
releases and upgrades.

Status: the agent service, web UI, desktop shell and integrations are implemented and tested;
real-world integration validation and Windows/release packaging are next.

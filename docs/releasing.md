# Releasing Ballast desktop

Ballast ships **macOS arm64** and **Windows x64** from `.github/workflows/release.yml`. Each
release is signed, published to Ballast's own release service (`apps/release`, the anomalyco/release
protocol and publish API on a Cloudflare Worker), and installed by the app's own updater (`apps/desktop/src/main/update.ts`). Like OpenCode and Rune,
build jobs run repository code without secrets. Sign and publish jobs run in the `release`
environment, check out only `.github/release/`, and treat artifacts as data checked against
SHA-256 digests.

| Trigger | Channel | Version | Signed | Published |
| --- | --- | --- | --- | --- |
| Pull request | none | `0.0.0-pr-<run>` | no | no. Builds both platforms and tests the Windows setup. |
| Push to `dev` | `dev` | `0.0.0-dev-<run>` | yes | `ballast/desktop/dev` |
| Dispatch on `dev` with `version: X.Y.Z` | `stable` | `X.Y.Z` | yes | `ballast/desktop/stable`, plus tag and GitHub release `vX.Y.Z` |

## What each release contains

| Target | File | Used by |
| --- | --- | --- |
| `macos-arm64` | `Ballast-<v>-macos-arm64.zip` (notarized and stapled `Ballast.app`) | the updater (Squirrel.Mac) |
| `macos-arm64-dmg` | `Ballast-<v>-macos-arm64.dmg` (signed, notarized, stapled) | people |
| `windows-x64-setup` | `Ballast-<v>-windows-x64-setup.exe` (one-click, per-user NSIS; Authenticode-signed once Azure is configured) | people and the updater |

Download links that always point at a channel's current build:
`<RELEASE>/ballast/desktop/<channel>/macos-arm64-dmg` and `…/windows-x64-setup`. `<RELEASE>` is the
service URL, `https://ballast-release.brendonovich.workers.dev/release` unless the
`BALLAST_RELEASE_ORIGIN` repository variable says otherwise.

Job graph: `plan` → `build-macos` and `build-windows` (unsigned, in parallel). `build-macos` →
`sign-macos` (sign inside out, wrap in a signed DMG, notarize the DMG once, staple the DMG and the
app, zip the app). On Windows, an unsigned run packs and tests the setup (NSIS, then a silent
install/uninstall test) in `build-windows`; a signed run goes `build-windows` → `sign-windows`
(Authenticode every exe, dll and node file) → `package-windows` (the setup around the signed app,
then the same test) → `sign-windows-setup`. Then `publish` (both platforms in one release) →
`tag` (stable only).

## How the app updates

- Only CI builds check for updates. `script/pack.mjs` stamps `out/release.json` with the
  channel and the service URL (`BALLAST_RELEASE_ORIGIN`). Dev and local builds report `unavailable`.
- The app checks `<RELEASE>/ballast/desktop/<channel>.json` 10 seconds after launch,
  then hourly (every 10 minutes on dev). It sends `User-Agent: ballast/<channel>/<version>` and
  applies the protocol's client rules (`src/main/update/protocol.ts`, tested against the
  service's vectors in `test/fixtures/release-protocol/`). It never orders versions: whatever
  release is current on the channel gets installed, so a rollback is a `promote`.
- Only a **direct** install updates itself:
  - **macOS:** `Ballast.app` is in a writable location and isn't translocated. Otherwise the app
    links to the DMG.
  - **Windows:** the NSIS setup wrote `install.json` (UTF-16LE: `{"app":"ballast","artifact":"desktop",
    "channel":…,"method":"direct","root":<install dir>}`) and its root matches the running app.
    Otherwise the app links to the setup.
- The download is checked against the manifest's size and SHA-256, then:
  - **macOS:** handed to Squirrel.Mac through a loopback feed. Squirrel also requires the new
    bundle to satisfy the running app's code-signing requirement.
  - **Windows:** run as `setup.exe --updated /S --force-run` after the app quits.
- Install stops the background service first (`prepareForAppUpdate`). The relaunched app starts
  its own service.

## One-time setup

1. **Repository.** Push to `github.com/brendonovich/ballast` and create the `dev` branch.
2. **Signing today.** macOS is signed with the Developer ID *Spacedrive Technology Inc. (XF923AZS22)*
   and notarized with an individual App Store Connect key, so `APPLE_NOTARY_ISSUER_ID` is empty.
   Windows ships **unsigned** until the `AZURE_CLIENT_ID` repository variable exists. Then the
   `sign-windows` jobs turn on by themselves.
3. **`release` environment** (Settings → Environments). Limit deployment branches to `dev`.
   Optionally add required reviewers for stable.
   - Secrets:
     - `APPLE_SIGNING_CERTIFICATE`: base64 of a **Developer ID Application** `.p12`
     - `APPLE_SIGNING_CERTIFICATE_PASSWORD`: only if the `.p12` has a password
     - `APPLE_NOTARY_KEY`: App Store Connect API key `.p8`, as PEM or base64
   - Variables:
     - `APPLE_TEAM_ID`, `APPLE_NOTARY_KEY_ID`, `APPLE_NOTARY_ISSUER_ID`
     - `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`
     - `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`,
       `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE`
4. **Azure Artifact Signing** (not set up yet). Give the app registration (`AZURE_CLIENT_ID`) a federated credential
   for subject `repo:brendonovich/ballast:environment:release`, and the *Artifact Signing
   Certificate Profile Signer* role on the profile. The workflow logs in over OIDC, so there is no
   client secret.
5. **Deploy the release service** with `pnpm --filter @ballast/release deploy`, using the same
   Cloudflare credentials as `apps/cloud`. The deploy prints the Worker URL. If it isn't
   `https://ballast-release.brendonovich.workers.dev`, set the repository variable
   `BALLAST_RELEASE_ORIGIN` to `<url>/release`. See `apps/release/README.md`.

6. **Settle the bundle id before the first release.** It's `dev.ballast.agent` (`BALLAST_APP_ID`).
   Squirrel.Mac only accepts an update whose signature satisfies the installed app's designated
   requirement, which includes the bundle id and team. Changing either later strands existing
   installs on their current version.

## Cloud deployments

`.github/workflows/cloud.yml` deploys the cloud from `dev` on every push (and on manual
dispatch). It applies the remote-dev stack once against the Ballast-owned state store, so it
updates the existing dev stage in place rather than creating a second set of resources. The same
run locally is `pnpm --filter @ballast/cloud run deploy:dev`.

The stage and its public URL come from repository variables:

- `BALLAST_CLOUD_STAGE` (default `dev-brendonovich`)
- `BALLAST_CLOUD_ORIGIN` (default `https://ballast-cloud-dev-brendonovich.brendonovich.workers.dev`)

Desktop and CLI builds stamp `BALLAST_CLOUD_ORIGIN` as `BALLAST_CLOUD_URL`;
`apps/cli/scripts/build-service.mjs` bakes it into the service as `defaultCloudUrl`, so a CI
build signs in to the cloud deployed from `dev` without any user configuration.

Create the `cloud` environment (Settings → Environments) with the Cloudflare credentials and
cloud secrets — the same values as `apps/cloud/.env`:

- Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TWITCH_CLIENT_ID`,
  `TWITCH_CLIENT_SECRET`, `BALLAST_TOKEN_KEY`, `BALLAST_TOKEN_PEPPER`, and
  `ANOMALY_CLIENT_KEY` (optional only if Anomaly sign-in should answer 503).
- Variables: `ANOMALY_ISSUER`, `ANOMALY_CLIENT_ID` (optional), and optionally
  `BALLAST_CLOUD_STAGE` / `BALLAST_CLOUD_ORIGIN`.

The API token must be able to manage the account's Workers, D1 databases, Durable Object
namespaces, the Arc/Artifacts namespace used by sharing, and the `alchemy-state-store-ballast`
state Worker. After each deploy the workflow checks `/health` and repeats the agent's device
authorization request, so a stale scope table fails the run instead of breaking sign-in.

## CLI releases

The `ballast` CLI is a self-contained service distribution: the bundled CLI (`main.mjs`), the
planner worker, the web UI, runtime dependencies and `tsgo` for project typechecking. There is no
npm publish. `.github/workflows/cli.yml` packages it for **Linux x64**, **macOS arm64** and
**Windows x64** and publishes it to the same release service, as artifact `cli` (separate from
`desktop`, so the two release on their own schedules).

| Trigger | Channel | Version | Published |
| --- | --- | --- | --- |
| Pull request | none | `0.0.0-pr-<run>` | no. Builds all three targets. |
| Push to `dev` | `dev` | `0.0.0-dev-<run>` | `ballast/cli/dev` |
| Dispatch on `dev` with `version: X.Y.Z` | `stable` | `X.Y.Z` | `ballast/cli/stable` |
| Dispatch on `dev` without a version | `dev` | `0.0.0-dev-<run>` | `ballast/cli/dev` |

`pnpm --filter @ballast/cli build:cli` (or
`node apps/cli/scripts/build-cli.mjs --out <dir>`) builds one archive locally:
`ballast-cli-<version>-<target>.tar.gz` on Linux and macOS, `ballast-cli-<version>-windows-x64.zip`
on Windows (currently about 35 MiB). `BALLAST_VERSION` stamps the version; without it the build
hashes the service stage.

Download links that always point at a channel's current build:

```sh
curl -fL "$RELEASE/ballast/cli/dev/linux-x64"          -o ballast-cli.tar.gz
curl -fL "$RELEASE/ballast/cli/stable/macos-arm64"     -o ballast-cli.tar.gz
curl -fL "$RELEASE/ballast/cli/dev/windows-x64"        -o ballast-cli.zip
```

They redirect to the current archive; `$RELEASE/ballast/cli/<channel>.json` is its manifest.

Install with the hosted script (macOS arm64, Linux x64 and Windows x64; Node >= 22.18):

```sh
# macOS and Linux. Use .../cli/dev/install.sh for dev builds and BALLAST_PREFIX to
# install elsewhere than ~/.local.
curl -fsSL "$RELEASE/ballast/cli/stable/install.sh" | sh
```

```powershell
# Windows. BALLAST_PREFIX overrides %LOCALAPPDATA%\ballast-cli.
irm "$RELEASE/ballast/cli/stable/install.ps1" | iex
```

The script picks this machine's target, downloads the channel's current archive, checks its
SHA-256 against the release service and runs the archive's own installer.

To install the archive by hand on a machine with Node >= 22.18 (`install.sh` needs `node`,
`tar` and `cp`):

```sh
mkdir -p ballast-cli && tar -xzf ballast-cli.tar.gz -C ballast-cli --strip-components=1
ballast-cli/install.sh
# installs ~/.local/share/ballast-cli/<version>, links ~/.local/bin/ballast
# BALLAST_PREFIX=/opt/ballast ./install.sh changes the prefix
```

On Windows (`tar` is Windows' bsdtar; it extracts the paths past MAX_PATH that the stage contains,
where Explorer and Expand-Archive may not):

```powershell
$RELEASE = "https://ballast-release.brendonovich.workers.dev/release"
curl.exe -fL "$RELEASE/ballast/cli/dev/windows-x64" -o ballast-cli.zip
New-Item -ItemType Directory -Force ballast-cli | Out-Null
tar -xf ballast-cli.zip -C ballast-cli --strip-components=1
ballast-cli\install.cmd
# installs %LOCALAPPDATA%\ballast-cli\<version>, writes %LOCALAPPDATA%\ballast-cli\bin\ballast.cmd
# and adds that bin directory to the user PATH (open a new terminal afterwards)
# -Prefix <dir> or BALLAST_PREFIX changes the prefix
```

Then `ballast service start`, `ballast projects create <name>` and `ballast projects start <id>`;
the web UI is at the `http://127.0.0.1:<port>` in `ballast status`.

Release builds stamp `release.json` (`{ app: "ballast", artifact: "cli", channel, origin }`)
from `BALLAST_CHANNEL` and `BALLAST_RELEASE_ORIGIN`. `ballast upgrade` reads it, downloads the
current release for this channel and target, checks its size and SHA-256 against the manifest,
runs the archive's `install.sh` (on Windows, its `install.ps1`) into the same prefix, and stops
the running service so the next command starts the new build. Local builds have no stamp and refuse to upgrade themselves.

```sh
ballast upgrade                      # current release on this build's channel
ballast upgrade --channel dev        # override the channel
ballast upgrade --release <url>      # override the release service (rehearsals)
```

`BALLAST_PREFIX` overrides the install prefix detected from the installation layout. The command
does not install the CLI on a machine without a release layout; use the archive's `install.sh`
(`install.cmd` on Windows) first.

The release service registry (`apps/release/registry/ballast.json`) allows
`.github/workflows/cli.yml` and the `cli` artifact; changing either needs a
`pnpm --filter @ballast/release deploy`.

## Rehearsing locally

`BALLAST_VERSION=0.0.0-dev-1 BALLAST_CHANNEL=dev node apps/desktop/script/pack.mjs --out <dir>`
builds a release-stamped app. Point it at any server that serves a protocol manifest with
`BALLAST_RELEASE_URL=http://127.0.0.1:<port>/release`. Squirrel needs both builds signed with the same
identity; a local Apple Development identity works.

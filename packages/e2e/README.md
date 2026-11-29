# @ballast/e2e

Every integration-dependent test lives here, so `apps/cli` has no dependency
on any integration package. The suite drives project planning, consent,
workers, artifacts, params, timers, event history, WebSocket and HTTP drivers
through the real CLI and `ballast serve`.

Integration packages are discovered at run time through their
`ballast.integration` field, exactly as the service discovers them. Tests that
need deterministic input point `BALLAST_INTEGRATION_PATH` at the dev harness
(`packages/dev-harness`), which is never packaged with the app.

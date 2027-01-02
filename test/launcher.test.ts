import assert from "node:assert/strict";
import test from "node:test";
import {
  unixInstallSh,
  unixLauncher,
  windowsInstallCmd,
  windowsInstallPs1,
  windowsInstallShim,
  windowsInstallShimLines,
  windowsLauncher,
} from "../scripts/launcher-templates.mjs";

const assertCleanCrlf = (text: string): string[] => {
  assert.ok(text.endsWith("\r\n"));
  const lines = text.slice(0, -2).split("\r\n");
  for (const line of lines) {
    assert.ok(!line.includes("\r"), `bare CR in ${JSON.stringify(line)}`);
    assert.ok(!line.includes("\n"), `bare LF in ${JSON.stringify(line)}`);
  }
  return lines;
};

const assertNoNewlinesInQuotes = (text: string) => {
  for (const line of text.split(/\r?\n/)) {
    for (const match of line.matchAll(/"([^"]*)"/g)) {
      const quoted = match[1] ?? "";
      assert.ok(!quoted.includes("\r"), `CR inside quoted text: ${match[0]}`);
      assert.ok(!quoted.includes("\n"), `LF inside quoted text: ${match[0]}`);
      assert.ok(
        !/\\r\\n/.test(quoted),
        `literal backslash escape inside quoted text: ${match[0]}`,
      );
    }
  }
};

test("Windows launchers pass a file:/// URL for sdk-hook.mjs", () => {
  for (const native of [true, false]) {
    const launcher = windowsLauncher({ native });
    const lines = assertCleanCrlf(launcher);
    assert.ok(
      lines.includes('set "BALLAST_HOOK_URL=file:///!BALLAST_HOOK_PATH:\\=/!"'),
      "converts backslashes to forward slashes in the file URL",
    );
    assert.ok(lines.includes('set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL:%%=%%25!"'));
    assert.ok(lines.includes('set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL: =%%20!"'));
    assert.ok(lines.includes('set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL:#=%%23!"'));
    assert.ok(lines.includes('set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL:?=%%3F!"'));
    assert.ok(
      launcher.includes('--import "%BALLAST_HOOK_URL%"'),
      "passes the encoded file URL to Node",
    );
    assert.ok(
      !launcher.includes('--import "%~dp0..\\sdk-hook.mjs"'),
      "does not pass a Windows path to --import",
    );
    assertNoNewlinesInQuotes(launcher);
  }
});

test("Unix launchers keep working LF line endings and absolute hook paths", () => {
  for (const native of [true, false]) {
    const launcher = unixLauncher({ native });
    assert.ok(launcher.startsWith("#!/bin/sh\n"));
    assert.ok(!launcher.includes("\r"));
    assert.ok(launcher.includes('--import "$root/sdk-hook.mjs"'));
    assert.ok(launcher.endsWith("\n") && !launcher.endsWith("\n\n"));
  }
});

test("Windows install shim follows the current version pointer without embedded newlines", () => {
  const shim = windowsInstallShim();
  const lines = assertCleanCrlf(shim);
  assert.deepEqual(lines, [...windowsInstallShimLines]);
  assert.ok(lines.includes('set "BALLAST_VERSION="'));
  assert.ok(
    lines.includes(
      'for /f "usebackq delims=" %%V in ("%BALLAST_INSTALL_ROOT%\\current") do if not defined BALLAST_VERSION set "BALLAST_VERSION=%%V"',
    ),
  );
  assert.ok(
    lines.includes('call "%BALLAST_INSTALL_ROOT%\\%BALLAST_VERSION%\\bin\\ballast.cmd" %*'),
  );
  assert.ok(!shim.includes("0.3.0"), "wrapper must not pin a version");
  assertNoNewlinesInQuotes(shim);
});

test("Windows install.ps1 writes the shim with PowerShell single-quoted strings and CRLF joins", () => {
  const installer = windowsInstallPs1();
  const lines = assertCleanCrlf(installer);
  assert.ok(lines.includes('[IO.File]::WriteAllText($current, $version + "`r`n", [Text.Encoding]::ASCII)'));
  assert.ok(
    lines.includes('[IO.File]::WriteAllText($launcher, ($script -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)'),
  );
  assertNoNewlinesInQuotes(installer);

  const start = lines.indexOf("$script = @(");
  const end = lines.indexOf(")", start);
  assert.ok(start !== -1 && end > start, "expected the shim array block");
  const shimLines = lines.slice(start + 1, end).map((line) => {
    const trimmed = line.trim();
    const literal = trimmed.endsWith(",") ? trimmed.slice(0, -1) : trimmed;
    assert.ok(literal.startsWith("'") && literal.endsWith("'"), `not a PS single-quoted string: ${line}`);
    return literal.slice(1, -1).replaceAll("''", "'");
  });
  assert.equal(shimLines.join("\r\n") + "\r\n", windowsInstallShim());

  assert.ok(installer.includes('Join-Path $Prefix "current"'));
  assert.ok(installer.includes('Test-Path -LiteralPath (Join-Path $_.FullName "version.json")'));
});

test("Windows install.cmd uses CRLF and forwards args to install.ps1", () => {
  const installer = windowsInstallCmd();
  const lines = assertCleanCrlf(installer);
  assert.ok(lines.includes('powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*'));
  assertNoNewlinesInQuotes(installer);
});

test("Unix installer keeps the current symlink and cleans stale versions", () => {
  const installer = unixInstallSh();
  assert.ok(installer.startsWith("#!/bin/sh\n"));
  assert.ok(!installer.includes("\r"));
  assert.ok(installer.includes('ln -sfn "$destination" "$prefix/share/ballast-cli/current"'));
  assert.ok(installer.includes('ln -sf "$prefix/share/ballast-cli/current/bin/ballast" "$prefix/bin/ballast"'));
  assert.ok(installer.includes('rm -rf "$candidate"'));
  assert.ok(installer.includes('name=${candidate##*/}'));
});

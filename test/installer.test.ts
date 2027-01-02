import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  unixInstallSh,
  windowsInstallCmd,
  windowsInstallPs1,
  windowsInstallShim,
  windowsInstallShimLines,
} from "../scripts/installer-templates.mjs";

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
    }
  }
};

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
  assert.ok(!shim.includes("0.5.0"), "wrapper must not pin a version");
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

test("Unix installer keeps the current symlink and cleans stale versions", { skip: process.platform === "win32" }, () => {
  const installer = unixInstallSh();
  assert.ok(installer.startsWith("#!/bin/sh\n"));
  assert.ok(!installer.includes("\r"));
  assert.ok(installer.includes('ln -sfn "$destination" "$prefix/share/ballast-cli/current"'));
  assert.ok(installer.includes('ln -sf "$prefix/share/ballast-cli/current/bin/ballast" "$prefix/bin/ballast"'));
  assert.ok(installer.includes('rm -rf "$candidate"'));
  assert.ok(installer.includes("name=${candidate##*/}"));

  const work = mkdtempSync(join(tmpdir(), "ballast-install-sh-test-"));
  try {
    const build = join(work, "build");
    const prefix = join(work, "prefix");
    mkdirSync(join(build, "bin"), { recursive: true });
    writeFileSync(join(build, "version.json"), '{"version":"0.5.3","target":"linux-x64"}\n');
    writeFileSync(join(build, "bin", "ballast"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(build, "install.sh"), installer);
    const stale = join(prefix, "share", "ballast-cli", "0.5.2");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "version.json"), '{"version":"0.5.2"}\n');
    const result = spawnSync("sh", [join(build, "install.sh")], {
      env: { ...process.env, BALLAST_PREFIX: prefix },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.ok(existsSync(join(prefix, "bin", "ballast")));
    assert.equal(
      readFileSync(join(prefix, "share", "ballast-cli", "current", "version.json"), "utf8").includes("0.5.3"),
      true,
    );
    assert.equal(existsSync(stale), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
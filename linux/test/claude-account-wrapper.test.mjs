import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const wrapper = fileURLToPath(new URL(
  `../src-tauri/src/claude_account_wrapper.${windows ? "ps1" : "sh"}`, import.meta.url,
));
const id = "abcdef0123456789abcdef0123456789";

test("Claude wrapper selects the active profile and only opts in for print + resume", () => {
  const root = mkdtempSync(join(tmpdir(), "birdnion claude "));
  try {
    const profile = join(root, "accounts", id);
    const bin = join(root, "bin");
    mkdirSync(profile, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(bin, windows ? "claude.ps1" : "claude"), windows
      ? 'Write-Output "config=$env:CLAUDE_CONFIG_DIR"; $args | ForEach-Object { Write-Output $_ }'
      : '#!/bin/sh\nprintf "config=%s\\n" "$CLAUDE_CONFIG_DIR"; printf "%s\\n" "$@"\n', { mode: 0o700 });
    const launch = join(root, windows ? "launch.ps1" : "launch.sh");
    writeFileSync(launch, windows ? [
      '$env:PATH = Join-Path $PSScriptRoot "bin"',
      'Copy-Item -LiteralPath $env:WRAPPER -Destination (Join-Path $PSScriptRoot "wrapper.ps1")',
      '. (Join-Path $PSScriptRoot "wrapper.ps1")',
      '$forward = ConvertFrom-Json $env:FIXTURE_ARGS',
      'claude @forward',
      'Write-Output "after=$env:CLAUDE_CONFIG_DIR"',
    ].join("\n") : [
      'export PATH="$PROFILE_ROOT/bin:$PATH"',
      '_birdnion_claude_root="$PROFILE_ROOT"',
      '. "$WRAPPER"',
      'claude "$@"',
      'printf "after=%s\\n" "$CLAUDE_CONFIG_DIR"',
    ].join("\n"));
    const run = (...args) => {
      const result = spawnSync(windows ? "powershell.exe" : "bash", windows
        ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launch]
        : [launch, ...args], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: "original", PROFILE_ROOT: root, WRAPPER: wrapper, FIXTURE_ARGS: JSON.stringify(args) },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      const output = result.stdout.trim().split(/\r?\n/);
      if (output[0]?.startsWith("config=") && output[0] !== "config=") {
        const actual = statSync(output[0].slice("config=".length), { bigint: true });
        const expected = statSync(profile, { bigint: true });
        assert.equal(actual.dev, expected.dev);
        assert.equal(actual.ino, expected.ino);
        output[0] = `config=${profile}`;
      }
      return output;
    };
    writeFileSync(join(root, "active"), id);
    assert.deepEqual(run("-p", "-r", "a session"), [`config=${profile}`, "-p", "-r", "a session", "after=original"]);
    writeFileSync(join(root, "allow-resume"), "1");
    for (const args of [["-p", "--resume=abc"], ["--print", "--continue"], ["-p", "-c"]]) {
      assert.deepEqual(run(...args), [`config=${profile}`, "--allow-account-switch", ...args, "after=original"]);
    }
    for (const args of [["--resume", "abc"], ["-p", "prompt"], ["-p", "--", "--continue"], ["-p", "--continue", "--allow-account-switch"]]) {
      assert.deepEqual(run(...args), [`config=${profile}`, ...args, "after=original"]);
    }
    writeFileSync(join(root, "active"), "system");
    assert.deepEqual(run("auth", "status"), ["config=", "auth", "status", "after=original"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

test("code signing requires publishing CI on main and a commit on origin/main", () => {
  const jobs = readFileSync(new URL("../.ado/windows-jobs.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const script = jobs.match(/- pwsh: \|\n((?: {12}[^\n]*\n)+) {10}displayName: Signing policy\n/)![1];
  // Git hooks can point git at their own repository regardless of cwd.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  env.GIT_CONFIG_NOSYSTEM = "1";
  // Git for Windows accepts NUL, not Node's \\.\nul spelling.
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : devNull;
  const cwd = mkdtempSync(path.join(tmpdir(), "ci-signing-"));
  const options = { cwd, encoding: "utf8", timeout: 30_000, env } as const;
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid",
      "-c", "commit.gpgsign=false", ...args], options);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git("init", "--initial-branch=main");
    git("commit", "--allow-empty", "-m", "Ancestor");
    const ancestor = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "Main tip");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "--detach", ancestor);
    git("commit", "--allow-empty", "-m", "Topic tip");
    const topic = git("rev-parse", "HEAD");

    const mainRef = "refs/heads/main", topicRef = "refs/heads/topic";
    const policy = /Signing must be enabled exactly for main CI/;
    const ancestry = /Cannot verify that the source commit is on origin\/main/;
    // Cover exact ref spelling, policy mismatches, and git's distinct ancestry failures.
    for (const [name, branch, sha, publish, sign, error] of [
      ["main ancestor", mainRef, ancestor, "True", "True", null],
      ["off-main commit", mainRef, topic, "True", "True", ancestry],
      ["signed topic", topicRef, ancestor, "True", "True", policy],
      ["signed case-variant main", "refs/heads/Main", ancestor, "True", "True", policy],
      ["unsigned main CI", mainRef, ancestor, "True", "False", policy],
      ["unsigned topic CI", topicRef, topic, "True", "False", null],
      ["unsigned PR", "refs/pull/1/merge", topic, "False", "False", null],
      ["sign without publish", mainRef, ancestor, "False", "True", policy],
      ["missing main ref", mainRef, ancestor, "True", "True", ancestry],
    ] as const) {
      if (name === "missing main ref") git("update-ref", "-d", "refs/remotes/origin/main");
      const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
        ...options,
        env: { ...env, SIGN: sign, IS_PUBLISH: publish, BUILD_SOURCEBRANCH: branch, BUILD_SOURCEVERSION: sha },
      });
      assert.ifError(result.error);
      assert.equal(result.status, error ? 1 : 0, `${name}: ${result.stderr}`);
      assert.ok(result.stdout.includes(`Code signing: ${sign === "True" ? "on" : "off"} (${branch} at ${sha.slice(0, 8)})`), name);
      if (error) assert.match(result.stderr, error, name);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

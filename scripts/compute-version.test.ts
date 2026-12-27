// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

const marker = "V8JSI-Release-Branch: main";
const config = '{\r\n  "version": "0.79.102",\r\n  "v8jsi_version": "26.3.31",\r\n  "nodejs_version": "26.15.0"\r\n}\r\n';

function fixture(t: TestContext, introduce = true) {
  const cwd = mkdtempSync(path.join(tmpdir(), "v8jsi-version-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = {
    ...process.env,
    BUILD_REASON: undefined,
    BUILD_SOURCEBRANCH: undefined,
    BUILD_SOURCEBRANCHNAME: undefined,
    GIT_AUTHOR_NAME: "Version Test",
    GIT_AUTHOR_EMAIL: "version-test@example.invalid",
    GIT_COMMITTER_NAME: "Version Test",
    GIT_COMMITTER_EMAIL: "version-test@example.invalid",
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
    cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
  }).trim();
  const write = (file: string, text: string) => writeFileSync(path.join(cwd, file), text);
  const read = (file: string) => readFileSync(path.join(cwd, file), "utf8");
  const carrier = (family: "v8" | "legacy", version: string) => write(
    family === "v8" ? "package.json" : "src/legacy/package.json", JSON.stringify({ version }));
  const commit = (subject: string, body?: string) => {
    git("add", ".");
    git("commit", "--allow-empty", "--cleanup=verbatim", "-m", subject, ...(body ? ["-m", body] : []));
    return git("rev-parse", "HEAD");
  };
  const cli = (args: string[], overrideEnv: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ["scripts/compute-version.ts", ...args], {
      cwd, env: { ...env, ...overrideEnv }, encoding: "utf8", timeout: 30_000,
    });
  const compute = (args: string[] = [], overrideEnv: NodeJS.ProcessEnv = {}) => {
    const result = cli(["--json", ...args], overrideEnv);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  git("init", "--initial-branch=main");
  mkdirSync(path.join(cwd, "scripts"));
  mkdirSync(path.join(cwd, "src/legacy"), { recursive: true });
  write("scripts/package.json", '{"type":"module"}');
  for (const script of ["compute-version.ts", "build-common.ts"]) {
    copyFileSync(new URL(script, import.meta.url), path.join(cwd, "scripts", script));
  }
  write("config.json", config);
  commit("Initial files");
  carrier("v8", "26.3.31");
  carrier("legacy", "0.79.102");
  if (introduce) commit("Introduce version carriers");
  return { carrier, cli, commit, compute, cwd, env, git, read, write };
}

test("ordinary main commits use the next dev versions", t => {
  const repo = fixture(t);
  const commit = repo.commit("Update source");
  assert.deepEqual(repo.compute(), {
    schema: 1, commit, isReleaseBuild: false, versionCommit: null, families: [],
    versions: { v8: `26.3.32-g${commit.slice(0, 8)}`, legacy: `0.79.103-g${commit.slice(0, 8)}` },
  });
  assert.equal(repo.read("config.json"), config);
});

test("computation requires committed carriers", t => {
  const repo = fixture(t, false);
  const result = repo.cli(["--json"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /package\.json: version carrier is missing from HEAD/);
});

test("introducing carriers cannot release, even with a marker or a forced build", t => {
  const repo = fixture(t, false);
  const commit = repo.commit("Introduce version carriers", marker);
  for (const args of [[], ["--is-release-build", "true"]]) {
    const info = repo.compute(args);
    assert.equal(info.isReleaseBuild, true);
    assert.equal(info.versionCommit, null);
    assert.deepEqual(info.families, []);
    assert.equal(info.versions.v8, `26.3.32-g${commit.slice(0, 8)}`);
  }
});

// Each family must release independently; a combined release must list both.
for (const changed of [["v8"], ["legacy"], ["v8", "legacy"]] as const) {
  test(`a marked version commit releases only ${changed.join(" and ")}`, t => {
    const repo = fixture(t);
    for (const family of changed) repo.carrier(family, family === "v8" ? "26.3.32" : "0.79.103");
    const commit = repo.commit("Bump versions", `Release notes\n\n${marker}`);
    const suffix = `-g${commit.slice(0, 8)}`;
    const released = new Set<string>(changed);
    assert.deepEqual(repo.compute(), {
      schema: 1, commit, isReleaseBuild: true, versionCommit: commit, families: [...changed],
      versions: {
        v8: `26.3.32${released.has("v8") ? "" : suffix}`,
        legacy: `0.79.103${released.has("legacy") ? "" : suffix}`,
      },
    });
    const forcedDev = repo.compute(["--is-release-build", "false"]);
    assert.equal(forcedDev.isReleaseBuild, false);
    assert.equal(forcedDev.versionCommit, commit);
    assert.deepEqual(forcedDev.families, []);
  });
}

// Only an exact, unique marker line in the body can opt into a release.
for (const [description, body] of [
  ["missing", undefined],
  ["duplicated", `${marker}\n${marker}`],
  ["conflicting", `${marker}\nV8JSI-Release-Branch: topic`],
  ["for another branch", "V8JSI-Release-Branch: topic"],
  ["not on its own line", `Notes: ${marker}`],
  ["padded", `${marker} `],
] as const) {
  test(`a marker ${description} keeps the version commit a dev build`, t => {
    const repo = fixture(t);
    repo.carrier("v8", "26.3.32");
    const commit = repo.commit(marker, body);
    const info = repo.compute();
    assert.equal(info.isReleaseBuild, false);
    assert.equal(info.versionCommit, commit);
    assert.deepEqual(info.families, []);
    assert.equal(info.versions.v8, `26.3.33-g${commit.slice(0, 8)}`);
    if (body === undefined) {
      const forced = repo.compute(["--is-release-build", "true"]);
      assert.deepEqual(forced.families, ["v8"]);
      assert.equal(forced.versions.v8, "26.3.32");
    }
  });
}

test("copied markers and forced flags do not release after a version commit", t => {
  const repo = fixture(t);
  repo.carrier("v8", "26.3.32");
  const versionCommit = repo.commit("Bump V8", marker);
  repo.write("package.json", '{ "version": "26.3.32", "description": "V8" }');
  const commit = repo.commit("Edit carrier metadata", marker);
  for (const args of [[], ["--is-release-build", "true"]]) {
    const info = repo.compute(args);
    assert.equal(info.commit, commit);
    assert.equal(info.isReleaseBuild, true);
    assert.equal(info.versionCommit, versionCommit);
    assert.deepEqual(info.families, []);
    assert.equal(info.versions.v8, `26.3.33-g${commit.slice(0, 8)}`);
  }
});

test("a marked commit cannot reuse an older legacy release version after an unmarked downgrade", t => {
  const repo = fixture(t);
  repo.carrier("legacy", "0.79.103");
  repo.commit("Bump legacy", marker);
  assert.equal(repo.compute().versions.legacy, "0.79.103");
  repo.carrier("legacy", "0.79.104");
  repo.commit("Bump legacy again", marker);
  assert.equal(repo.compute().versions.legacy, "0.79.104");
  repo.carrier("legacy", "0.79.102");
  repo.commit("Lower the legacy version for a dev build");
  assert.deepEqual(repo.compute().families, []);
  repo.carrier("v8", "26.3.32");
  repo.carrier("legacy", "0.79.103");
  repo.commit("Bump V8 and reuse the older legacy version", marker);
  const result = repo.cli(["--json", "--write", "--release-info", "release-info.json"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /src\/legacy\/package\.json: release version 0\.79\.103 must be greater than the highest previous version 0\.79\.104/);
  assert.equal(repo.read("config.json"), config);
  assert.equal(existsSync(path.join(repo.cwd, "release-info.json")), false);
});

test("merges compare to the first parent and ignore changes not brought into its tree", t => {
  const repo = fixture(t);
  repo.git("switch", "-c", "discarded");
  repo.carrier("v8", "26.3.34");
  repo.commit("Bump V8", marker);
  repo.git("switch", "main");
  repo.git("merge", "-s", "ours", "--no-ff", "discarded", "-m", "Merge without the bump");
  assert.equal(repo.compute().versionCommit, null);

  repo.git("switch", "-c", "release");
  repo.carrier("v8", "26.3.32");
  repo.commit("Bump V8");
  repo.git("switch", "main");
  repo.git("merge", "--no-ff", "release", "-m", "Merge V8 bump", "-m", marker);
  const info = repo.compute();
  assert.equal(info.versionCommit, repo.git("rev-parse", "HEAD"));
  assert.deepEqual(info.families, ["v8"]);
});

test("a release must exceed a version merged without a release marker", t => {
  const repo = fixture(t);
  repo.git("switch", "-c", "bump");
  repo.carrier("v8", "26.3.32");
  repo.commit("Bump V8");
  repo.git("switch", "main");
  repo.git("merge", "--no-ff", "bump", "-m", "Merge V8 bump");
  repo.carrier("v8", "26.3.31");
  repo.commit("Lower the V8 version for a dev build");
  repo.carrier("v8", "26.3.32");
  repo.commit("Restore the previous V8 version", marker);
  const result = repo.cli(["--json"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /release version 26\.3\.32 must be greater than the highest previous version 26\.3\.32/);
});

test("correcting an invalid carrier restores builds without lowering the release high-water mark", t => {
  const repo = fixture(t);
  repo.carrier("v8", "26.3.34");
  const versionCommit = repo.commit("Release V8", marker);
  assert.equal(repo.compute().versions.v8, "26.3.34");

  // Both noncanonical numbers and unsupported suffixes must fail at HEAD.
  for (const version of ["26.3.032", "26.3.99+build.7"]) {
    repo.carrier("v8", version);
    repo.commit("Set an invalid V8 version");
    const invalid = repo.cli(["--json"]);
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /package\.json: expected a version of the form X\.Y\.Z or X\.Y\.Z-0/);
  }
  repo.write("package.json", "{");
  repo.commit("Set an invalid carrier document");
  assert.equal(repo.cli(["--json"]).status, 1);
  repo.carrier("v8", "26.3.31");
  const correction = repo.commit("Correct the V8 carrier");
  assert.deepEqual(repo.compute(), {
    schema: 1, commit: correction, isReleaseBuild: false, versionCommit, families: [],
    versions: { v8: `26.3.32-g${correction.slice(0, 8)}`, legacy: `0.79.103-g${correction.slice(0, 8)}` },
  });

  // A release below or equal to the earlier valid version must still fail.
  for (const version of ["26.3.32", "26.3.34"]) {
    repo.carrier("v8", version);
    repo.commit("Bump V8 without exceeding the previous release", marker);
    const rejected = repo.cli(["--json"]);
    assert.equal(rejected.status, 1, rejected.stderr);
    const message = `package.json: release version ${version} must be greater than the highest previous version 26.3.34`;
    assert.ok(rejected.stderr.includes(message), rejected.stderr);
  }
  repo.carrier("v8", "26.3.35");
  const release = repo.commit("Release a newer V8 version", marker);
  const info = repo.compute();
  assert.equal(info.versionCommit, release);
  assert.deepEqual(info.families, ["v8"]);
  assert.equal(info.versions.v8, "26.3.35");
});

test("a major-line seed uses its own patch for dev builds and can advance to stable", t => {
  const repo = fixture(t);
  repo.carrier("v8", "28.0.0-0");
  const commit = repo.commit("Seed the new major");
  const info = repo.compute();
  assert.equal(info.versionCommit, commit);
  assert.equal(info.versions.v8, `28.0.0-g${commit.slice(0, 8)}`);
  const forced = repo.cli(["--is-release-build", "true"]);
  assert.notEqual(forced.status, 0);
  assert.match(forced.stderr, /a release requires a version without a prerelease suffix/);
  repo.carrier("v8", "28.0.0");
  repo.commit("Release the new major", marker);
  assert.equal(repo.compute().versions.v8, "28.0.0");
});

test("non-main and detached builds release only when CI identifies the branch as main", t => {
  const repo = fixture(t);
  repo.git("switch", "-c", "topic");
  repo.carrier("v8", "26.3.32");
  const mainMarker = repo.commit("Bump V8", marker);
  repo.git("branch", "topic-main-marker");
  repo.carrier("v8", "26.3.33");
  const topicMarker = repo.commit("Bump V8 on topic", "V8JSI-Release-Branch: topic");
  // Distinguish the checkout, the CI ref, and the short branch name.
  for (const [label, checkout, args, env, releases] of [
    ["topic marker on topic", ["topic"], [], {}, false],
    ["forced on topic", ["topic"], ["--is-release-build", "true"], {}, false],
    ["main marker on topic", ["topic-main-marker"], [], {}, false],
    ["detached with short name", ["--detach", mainMarker], [], { BUILD_SOURCEBRANCHNAME: "main" }, false],
    ["detached PR", ["--detach", mainMarker], [], { BUILD_SOURCEBRANCH: "refs/pull/42/merge" }, false],
    ["detached main", ["--detach", mainMarker], [], { BUILD_SOURCEBRANCH: "refs/heads/main" }, true],
  ] satisfies [string, string[], string[], NodeJS.ProcessEnv, boolean][]) {
    repo.git("switch", ...checkout);
    const onTopic = checkout[0] === "topic";
    const info = repo.compute(args, env);
    assert.equal(info.isReleaseBuild, releases, label);
    assert.deepEqual(info.families, releases ? ["v8"] : [], label);
    assert.equal(info.versions.v8, releases ? "26.3.32" :
      onTopic ? `26.3.34-g${topicMarker.slice(0, 8)}` : `26.3.33-g${mainMarker.slice(0, 8)}`, label);
  }
});

test("--write preserves config formatting and writes release metadata only to an explicit path", t => {
  const repo = fixture(t);
  repo.carrier("legacy", "0.79.103");
  const commit = repo.commit("Bump legacy", marker);
  repo.carrier("legacy", "0.79.104");
  const info = repo.compute(["--write"]);
  assert.equal(repo.read("config.json"), config.replace("0.79.102", "0.79.103")
    .replace("26.3.31", `26.3.32-g${commit.slice(0, 8)}`));
  assert.equal(existsSync(path.join(repo.cwd, "release-info.json")), false);
  assert.deepEqual(repo.compute(["--write", "--release-info", "metadata.json"]), info);
  assert.deepEqual(JSON.parse(repo.read("metadata.json")), info);
  assert.equal(info.versions.legacy, "0.79.103");
});

test("CI stages versions and enables tag jobs only for selected families on main", t => {
  const repo = fixture(t);
  const jobs = readFileSync(new URL("../.ado/build-template.yml", import.meta.url), "utf8");
  const versionJob = jobs.split("- job: V8JsiComputeVersion")[1];
  const step = /- pwsh: \|\r?\n([\s\S]*?)\s+name: versions/.exec(versionJob);
  assert.ok(step);
  const script = step[1].replace("$(Build.StagingDirectory)\\version-config", "stage/version-config");
  const invoke = (commit: string, branch: string, mode: string, reason?: string) =>
    spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
      cwd: repo.cwd, encoding: "utf8", timeout: 30_000,
      env: {
        ...repo.env,
        BUILD_BUILDNUMBER: "ci_123",
        BUILD_REASON: reason,
        BUILD_SOURCEBRANCH: branch,
        BUILD_SOURCEVERSION: commit,
        RELEASE_MODE: mode,
      },
    });
  const run = (commit: string, branch: string, mode: string, v8: boolean, legacy: boolean, reason?: string) => {
    const result = invoke(commit, branch, mode, reason);
    assert.equal(result.status, 0, result.stderr);
    const info = JSON.parse(repo.read("stage/version-config/release-info.json"));
    const staged = JSON.parse(repo.read("stage/version-config/config.json"));
    assert.equal(info.commit, commit);
    assert.equal(staged.version, info.versions.legacy);
    assert.equal(staged.v8jsi_version, info.versions.v8);
    const adoBool = (value: boolean) => value ? "True" : "False";
    assert.ok(result.stdout.includes(`##vso[task.setvariable variable=tagV8;isOutput=true]${adoBool(v8)}`));
    assert.ok(result.stdout.includes(`##vso[task.setvariable variable=tagLegacy;isOutput=true]${adoBool(legacy)}`));
    assert.ok(result.stdout.includes(`##vso[build.updatebuildnumber]ci_123 - ${info.versions.v8}`));
    return info;
  };
  repo.carrier("legacy", "0.79.103");
  const release = repo.commit("Bump legacy", marker);
  run(release, "refs/heads/main", "auto", false, true);
  const scheduled = run(release, "refs/heads/main", "auto", false, false, "Schedule");
  assert.equal(scheduled.isReleaseBuild, false);
  assert.deepEqual(scheduled.families, []);
  assert.equal(scheduled.versions.legacy, `0.79.104-g${release.slice(0, 8)}`);
  run(release, "refs/heads/main", "true", false, true, "Schedule");
  run(release, "refs/heads/topic", "true", false, false, "Schedule");
  rmSync(path.join(repo.cwd, "stage"), { recursive: true });
  run(repo.commit("Ordinary merge"), "refs/heads/main", "true", false, false);
  rmSync(path.join(repo.cwd, "stage"), { recursive: true });
  repo.carrier("v8", "26.3.29");
  run(repo.commit("Lower the V8 version for a dev build"), "refs/heads/main", "auto", false, false);
  rmSync(path.join(repo.cwd, "stage"), { recursive: true });
  repo.carrier("v8", "26.3.30");
  const rejected = invoke(repo.commit("Release V8 below the baseline", marker), "refs/heads/main", "auto");
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /package\.json: release version 26\.3\.30 must be greater than the highest previous version 26\.3\.31/);
  assert.equal(rejected.stdout, "");
  assert.equal(existsSync(path.join(repo.cwd, "stage/version-config/config.json")), false);
  assert.equal(existsSync(path.join(repo.cwd, "stage/version-config/release-info.json")), false);
  assert.match(jobs, /- job: V8JsiTagRelease\s+condition: and\(succeeded\(\), eq\(dependencies\.V8JsiComputeVersion\.outputs\['versions\.tagV8'\], 'True'\)\)\r?$/m);
  assert.match(jobs, /- job: V8JsiTagReleaseLegacy\s+condition: and\(succeeded\(\), eq\(dependencies\.V8JsiComputeVersion\.outputs\['versions\.tagLegacy'\], 'True'\)\)\r?$/m);
});

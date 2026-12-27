// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const v8 = "microsoft.javascript.v8";
const legacy = "reactnative.v8jsi.windows";
const beachball = fileURLToPath(new URL("./node_modules/beachball/bin/beachball.js", import.meta.url));

function fixture(t: TestContext) {
  const cwd = mkdtempSync(path.join(tmpdir(), "v8jsi-beachball-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Beachball Test",
    GIT_AUTHOR_EMAIL: "beachball-test@example.invalid",
    GIT_COMMITTER_NAME: "Beachball Test",
    GIT_COMMITTER_EMAIL: "beachball-test@example.invalid",
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
    cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
  }).trim();
  const commit = (subject: string) => {
    git("add", ".");
    git("commit", "-m", subject);
  };
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  };
  const read = (file: string) => readFileSync(path.join(cwd, file), "utf8");
  const json = (file: string) => JSON.parse(read(file));
  const cli = (command: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [beachball, command, "--branch", "origin/main", ...args], {
      cwd, env, encoding: "utf8", timeout: 30_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };

  git("init", "--initial-branch=main");
  write("package.json", JSON.stringify({ name: v8, version: "26.3.31" }));
  write("src/legacy/package.json", JSON.stringify({ name: legacy, version: "0.79.102" }));
  write("config.json", '{\n  "version":  "0.79.102",\n  "v8jsi_version":  "26.3.31",\n  "nodejs_version":  "26.15.0"\n}\n');
  copyFileSync(new URL("../beachball.config.js", import.meta.url), path.join(cwd, "beachball.config.js"));
  commit("Add version carriers");
  git("remote", "add", "origin", ".");
  git("switch", "-c", "contribution");
  return {
    cli, commit, git, json, read, write,
    fragments: () => readdirSync(cwd).includes("change")
      ? readdirSync(path.join(cwd, "change")).filter(file => file.endsWith(".json"))
      : [],
    fragment: (pkg: string, type: string, comment = "Describe the change") =>
      write(`change/${pkg}.json`, JSON.stringify({ packageName: pkg, type, comment })),
  };
}

// Each location must generate a fragment for its own carrier, not both.
for (const [file, packageName] of [
  ["src/legacy/runtime.cpp", legacy],
  ["src/runtime.cpp", v8],
  [".github/workflows/ci.yml", v8],
  [".ado/pipeline.yml", v8],
  [".tools/.helpers/build.js", v8],
]) {
  test(`change and check use ${packageName} for ${file}`, t => {
    const repo = fixture(t);
    repo.write(file, "int runtime;\n");
    repo.commit("Update runtime");
    const missing = repo.cli("check", "--changehint", "Run 'npm run change'");
    assert.equal(missing.status, 1, missing.output);
    assert.ok(missing.output.includes("Run 'npm run change'"), missing.output);

    const change = repo.cli("change", "--no-commit", "--message", "Update runtime", "--type", "patch");
    assert.equal(change.status, 0, change.output);
    const fragments = repo.fragments();
    assert.equal(fragments.length, 1);
    assert.equal(repo.json(`change/${fragments[0]}`).packageName, packageName);
    const checked = repo.cli("check");
    assert.equal(checked.status, 0, checked.output);
  });
}

// Package discovery must not depend on the fixture's directory name or visibility.
for (const dir of ["tests/fixture", "tests/.fixtures/.nested/[fixture]", ".tools/@(fixture)"]) {
  test(`code beside ${dir}/package.json uses only the root carrier`, t => {
    const repo = fixture(t);
    const manifest = '{"name":"example-fixture","version":"1.0.0"}';
    repo.write(`${dir}/package.json`, manifest);
    repo.write(`${dir}/example.js`, "export const example = 1;\n");
    repo.commit("Add example fixture");

    const change = repo.cli("change", "--no-commit", "--message", "Add example", "--type", "patch");
    assert.equal(change.status, 0, change.output);
    const fragments = repo.fragments();
    assert.equal(fragments.length, 1);
    assert.equal(repo.json(`change/${fragments[0]}`).packageName, v8);
    const checked = repo.cli("check");
    assert.equal(checked.status, 0, checked.output);

    const bumped = repo.cli("bump", "--yes");
    assert.equal(bumped.status, 0, bumped.output);
    assert.equal(repo.json("package.json").version, "26.3.32");
    assert.equal(repo.json("config.json").v8jsi_version, "26.3.32");
    assert.equal(repo.read(`${dir}/package.json`), manifest);
  });
}

test("documentation, hidden metadata, tooling manifests, lockfiles, and baselines need no change file", t => {
  const repo = fixture(t);
  repo.write("docs/usage.md", "# Usage\n");
  repo.write("docs/.markdownlint.yml", "{}\n");
  repo.write("docs/.hidden/meta.yml", "{}\n");
  repo.write("AGENTS.md", "# Guide\n");
  repo.write("CODEOWNERS", "# Owners\n");
  repo.write(".config/1espt/pipeline.yml", "name: example\n");
  repo.write(".config/1espt/.meta.yml", "{}\n");
  repo.write(".config/1espt/.hidden/meta.yml", "{}\n");
  repo.write(".ado/guardian/sdl/.gdnbaselines", "{}");
  repo.write("scripts/package-lock.json", "{}");
  const unrelatedManifest = '{"name":"unrelated","version":"1.0.0"}';
  repo.write("src/package.json", unrelatedManifest);
  repo.write("deps/vendor/test/package.json", unrelatedManifest);
  repo.write("scripts/package.json", unrelatedManifest);
  repo.commit("Update non-shipping files");
  const result = repo.cli("check");
  assert.equal(result.status, 0, result.output);
});

test("metadata below multiple hidden directories in docs needs no change file", t => {
  const repo = fixture(t);
  repo.write("docs/.hidden/metadata/.nested/meta.yml", "{}\n");
  repo.commit("Update metadata");
  const result = repo.cli("check");
  assert.equal(result.status, 0, result.output);
});

// Cover the common rules and the extra legacy restriction using hand-written fragments.
for (const [packageName, type] of [[v8, "major"], [v8, "prerelease"], [v8, "premajor"], [legacy, "minor"]]) {
  test(`check rejects ${type} change files for ${packageName}`, t => {
    const repo = fixture(t);
    repo.fragment(packageName, type);
    repo.commit("Add change file");
    const result = repo.cli("check");
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, new RegExp(`Disallowed change type detected.*"${type}"`));
  });
}

test("bump stamps both carrier versions and writes release notes in each package", t => {
  const repo = fixture(t);
  repo.fragment(v8, "minor", "Add V8 feature");
  repo.fragment(legacy, "patch", "Fix legacy runtime");
  repo.commit("Add release notes");
  const head = repo.git("rev-parse", "HEAD");
  const result = repo.cli("bump", "--yes");
  assert.equal(result.status, 0, result.output);
  assert.equal(repo.json("package.json").version, "26.4.0");
  assert.equal(repo.json("src/legacy/package.json").version, "0.79.103");
  assert.equal(repo.read("config.json"), '{\n  "version":  "0.79.103",\n  "v8jsi_version":  "26.4.0",\n  "nodejs_version":  "26.15.0"\n}\n');
  assert.deepEqual(repo.fragments(), []);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("tag", "--list"), "");
  for (const [dir, version, type, comment] of [
    ["", "26.4.0", "minor", "Add V8 feature"],
    ["src/legacy/", "0.79.103", "patch", "Fix legacy runtime"],
  ]) {
    const [entry] = repo.json(`${dir}CHANGELOG.json`).entries;
    assert.equal(entry.version, version);
    assert.equal(entry.comments[type][0].comment, comment);
    const markdown = repo.read(`${dir}CHANGELOG.md`);
    assert.ok(markdown.includes(version) && markdown.includes(comment), markdown);
  }
});

test("the PR job installs Beachball and runs release configuration tests and the change check for non-exempt PRs", () => {
  const yaml = readFileSync(new URL("../.ado/build-template.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const job = yaml.match(/^ {6}- \$\{\{ if ne\(parameters\.pipelineKind, 'officeCI'\) \}\}:\n {8}- job: V8JsiCheckChanges\n((?: {10}.*\n|\n)+)/m)?.[1];
  assert.ok(job, "The change check must be included in PR pipeline kinds");
  assert.match(job, /^ {10}condition: and\(succeeded\(\), eq\(variables\['Build.Reason'\], 'PullRequest'\)\)$/m);
  const step = job.match(/- pwsh: \|\n((?: {14}.*\n|\n)+) {12}displayName: Validate change files\n/)?.[1];
  assert.ok(step);
  assert.match(step, /npm run beachball -- check/);
  const script = `function npm {
    Write-Output ($args -join ' ')
    $global:LASTEXITCODE = 0
  }
  function node {
    Write-Output ($args -join ' ')
    $global:LASTEXITCODE = 0
  }\n${step}`;

  // Only an explicit same-repository release head is exempt, including when metadata is absent.
  for (const [isFork, source, skip] of [
    ["False", "refs/heads/prepare-release/main", true],
    ["True", "prepare-release/main", false],
    ["", "prepare-release/main", false],
    ["False", "refs/heads/Prepare-Release/main", false],
    ["False", "refs/heads/user/example/update", false],
  ] as const) {
    const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 30_000, env: {
        ...process.env,
        SYSTEM_PULLREQUEST_ISFORK: isFork,
        SYSTEM_PULLREQUEST_SOURCEBRANCH: source,
        SYSTEM_PULLREQUEST_TARGETBRANCH: "refs/heads/release/test",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    if (skip) {
      assert.equal(result.stdout.trim(), "Change files are not required for release PRs.");
    } else {
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
        "--prefix scripts ci --ignore-scripts",
        "--test scripts/release-config.test.ts",
        "run beachball check --branch origin/release/test --changehint Run 'npm run change'",
      ]);
    }
  }
});

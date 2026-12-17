// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { globSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const jobs = read(".ado/build-template.yml");
const job = (name: string) => jobs.split(`- job: ${name}\n`)[1]?.split(/\n\s*- job:/)[0] ?? "";
const runPowerShell = (script: string, env = {}) => spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script],
  { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env } });

test("combined build option is documented and rejects the sandbox engine", () => {
  const cli = new URL("./build.ts", import.meta.url);
  const invoke = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(cli), ...args],
    { encoding: "utf8", timeout: 30_000 });
  const help = invoke("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--with-legacy/);
  const rejected = invoke("--with-legacy", "--build-v8jsisb", "--no-build", "--no-test");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /--with-legacy cannot be combined with --build-v8jsisb/);
  const configure = read("deps/nodejs/configure.py");
  assert.match(configure, /if options\.build_v8jsi_legacy and options\.build_v8jsisb:\s+parser\.error/);
  assert.doesNotMatch(configure, /if options\.build_v8jsi_legacy and .*options\.build_v8jsi\b/);
  const legacyGyp = read("src/legacy/v8jsi_legacy.gyp");
  assert.doesNotMatch(legacyGyp, /<\(v8jsi_source_link_json\)/);
  assert.match(legacyGyp, /pdbstream:sourcelink=<\(v8jsi_legacy_source_link_json\)/);
  assert.match(configure, /output\['variables'\]\['v8jsi_legacy_source_link_json'\]/);
});

test("six combined build cells retain both artifact contracts and downstream gates", () => {
  const cells = [...jobs.matchAll(/- Name: (Desktop_\w+)\n\s+BuildConfiguration: (\w+)\n\s+BuildPlatform: (\w+)/g)];
  assert.equal(cells.length, 6);
  assert.doesNotMatch(jobs, /V8JsiBuildLegacy_/);
  const build = job("V8JsiBuildNew_${{ matrix.Name }}");
  assert.match(build, /displayName: Build v8jsi\.dll \+ v8jsi2\.dll/);
  assert.match(build, /artifactName: \$\{\{ matrix\.Name \}\}-legacy\n\s+targetPath: \$\(Build\.StagingDirectory\)\\out/);
  assert.match(build, /artifactName: \$\{\{ matrix\.Name \}\}-new/);
  assert.match(build, /artifactName: cet-tests-\$\{\{ matrix\.Name \}\}/);
  assert.match(build, /if ne\(parameters\.pipelineKind, 'msPR'\)[\s\S]*?NuGetAuthenticate@1/);
  assert.match(job("V8JsiCreateNugetLegacy"), /each matrix in parameters\.BuildMatrix[\s\S]*?V8JsiBuildNew_\$\{\{ matrix\.Name \}\}/);
  assert.match(job("V8JsiCetServer_${{ matrix.Name }}"), /dependsOn:\s+- V8JsiBuildNew_\$\{\{ matrix\.Name \}\}\s+timeoutInMinutes/);
  for (const [host, platforms] of [["x64host", ["x64", "x86"]], ["ARM64", ["ARM64"]]] as const) {
    const acceptance = job(`V8JsiAcceptanceLegacy_${host}`);
    assert.match(acceptance, /- V8JsiCreateNugetLegacy/);
    for (const platform of platforms) assert.ok(acceptance.includes(`- V8JsiBuildNew_Desktop_${platform}_Release`));
  }
  const order = ["build-v8jsi.yml@self", "Stage x64 CET runtime payload", "esrp-codesign-binaries.yml@self",
    "build-v8jsi-legacy.yml@self", "Stage legacy CET startup payload"].map(label => build.indexOf(label));
  assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1])));
  const steps = read(".ado/templates/build-v8jsi.yml");
  assert.equal((steps.match(/overlay-version-config/g) ?? []).length, 1);
  assert.doesNotMatch(build + steps, /withLegacy/);
  assert.match(steps, /^\s+--with-legacy$/m);
  assert.ok(steps.indexOf("--with-legacy") < steps.indexOf("--no-build --test"));
  const stepOrder = ["--with-legacy", "--no-build --test", "--no-build --no-test --pack", "--no-build --no-test --test-e2e"]
    .map(label => steps.indexOf(label));
  assert.ok(stepOrder.every((index, i) => index >= 0 && (i === 0 || index > stepOrder[i - 1])));
});

test("fake builds create empty legacy output and skip legacy suites staging and signing", () => {
  const steps = read(".ado/templates/build-v8jsi-legacy.yml");
  assert.doesNotMatch(steps, /overlay-version-config/);
  const [setup, guarded] = steps.split("- ${{ if eq(parameters.fakeBuild, false) }}:\n");
  assert.ok(guarded);
  assert.ok(guarded.split("\n").every(line => !line.trim() || line.startsWith("  ")));
  assert.equal((guarded.match(/--no-build --test --check/g) ?? []).length, 1);
  assert.match(guarded, /--no-build --stage/);
  assert.match(guarded, /if eq\(parameters\.sign, true\)[\s\S]*?esrp-codesign-binaries/);
  assert.match(guarded, /displayName: CodeSign legacy binaries/);
  for (const command of guarded.matchAll(/node scripts\/legacy-build\.ts ([^\n]+)/g)) assert.match(command[1], /^--no-build /);
  const build = job("V8JsiBuildNew_${{ matrix.Name }}");
  assert.match(build, /build-v8jsi-legacy\.yml@self[\s\S]*?fakeBuild: \$\{\{ parameters\.fakeBuild \}\}/);
  // Both fakeBuild values must prepare the same artifact root without staging any fake binaries.
  for (const fakeBuild of [false, true]) {
    const expanded = fakeBuild ? setup : setup + guarded;
    assert.equal((expanded.match(/node scripts\/legacy-build\.ts/g) ?? []).length, fakeBuild ? 0 : 2);
    assert.equal(expanded.includes("esrp-codesign-binaries"), !fakeBuild);
    const root = mkdtempSync(path.join(tmpdir(), "legacy-output-"));
    try {
      const script = setup.match(/- pwsh: \|\n([\s\S]*?)\n  displayName:/)![1].replaceAll("$(Build.StagingDirectory)", root);
      assert.equal(runPowerShell(script).status, 0, `fakeBuild=${fakeBuild}`);
      assert.equal(globSync("**/*", { cwd: path.join(root, "out") }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("compiled CodeQL traces only x64 and x86 Release combined cells", () => {
  const build = job("V8JsiBuildNew_${{ matrix.Name }}");
  const expression = build.match(/\$\{\{ if ([^\n]+) \}\}:\n\s+sdl:\n\s+codeql:\n\s+compiled:\n\s+enabled: false/)?.[1];
  assert.ok(expression);
  const traced = [];
  // Expand all six matrix cells so changes to either architecture or configuration affect scan coverage.
  for (const [, name, configuration, platform] of jobs.matchAll(/- Name: (Desktop_\w+)\n\s+BuildConfiguration: (\w+)\n\s+BuildPlatform: (\w+)/g)) {
    const disabled = runInNewContext(expression, {
      matrix: { BuildPlatform: platform, BuildConfiguration: configuration },
      or: (...values: boolean[]) => values.some(Boolean),
      notIn: (value: string, ...values: string[]) => !values.includes(value),
      ne: (left: string, right: string) => left !== right,
    });
    if (!disabled) traced.push(name);
  }
  assert.deepEqual(traced, ["Desktop_x64_Release", "Desktop_x86_Release"]);
});

test("only the CI pipeline names the AcesShared pool", () => {
  const references = globSync(["**/*.yml", "**/*.yaml"], { cwd: new URL("../.ado/", import.meta.url) })
    .filter(file => /\bAcesShared\b/.test(read(`.ado/${file}`))).sort();
  assert.deepEqual(references, ["ci-pipeline.yml"]);
});

test("PR, CI, and Release reference existing local templates and .ado scripts", () => {
  const pending = [".ado/pr-pipeline.yml", ".ado/ci-pipeline.yml", ".ado/release-pipeline.yml"];
  const visited = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const text = read(file);
    const templates = [...text.matchAll(/^[ \t]*(?:-[ \t]+)?template:[ \t]+['"]?([^\s'"]+)/gm)]
      .map(([, reference]) => reference.split("@"))
      .filter(([, repository]) => !repository || repository === "self")
      .map(([target]) => target.startsWith("/") ? target.slice(1) :
        target.startsWith(".ado/") ? target : path.posix.join(path.posix.dirname(file), target));
    const scripts = [...text.matchAll(/(?<![\w./-])\.\/(\.ado\/[\w./-]+\.ps1)(?![\w./-])/g)].map(([, target]) => target);
    for (const target of [...templates, ...scripts]) {
      assert.ok(statSync(new URL("../" + target, import.meta.url), { throwIfNoEntry: false })?.isFile(),
        `${file} references missing file ${target}`);
    }
    pending.push(...templates);
  }
});

test("pipeline pool maps and job references use the same host roles", () => {
  const roles = ["X64Light", "X64Build", "X64Heavy", "Arm64Light", "Arm64Build", "Arm64Heavy", "X64Cet", "MacOS", "MacOSX64"];
  const libnode = read(".ado/jobs/libnode.yml");
  const defaultPool = /^([ ]*)- name: AgentPool\n\1  type: object\n\1  default:[ ]*$/m;
  const suppliedPool = /^([ ]*)AgentPool:[ ]*$/m;
  const maps = [
    ["build-template", jobs, defaultPool, roles.filter(role => role !== "Arm64Light")],
    ["ci-pipeline", read(".ado/ci-pipeline.yml"), suppliedPool, roles.filter(role => role !== "MacOSX64")],
    ["pr-pipeline", read(".ado/pr-pipeline.yml"), suppliedPool, roles.filter(role => role !== "MacOS" && role !== "MacOSX64")],
  ] as const;
  for (const [name, yaml, header, expected] of maps) {
    const match = header.exec(yaml);
    assert.ok(match, `${name}: missing AgentPool map`);
    const indent = match[1].length + (header === defaultPool ? 4 : 2);
    const lines = yaml.slice(match.index + match[0].length + 1).split("\n");
    const keys = [];
    for (const line of lines) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (line.length - line.trimStart().length < indent) break;
      const key = line.match(new RegExp(`^ {${indent}}(\\w+):`));
      if (key) keys.push(key[1]);
    }
    assert.deepEqual(keys.sort(), [...expected].sort(), `${name}: AgentPool map keys`);
  }
  assert.doesNotMatch(libnode, defaultPool, "LibNode receives its pool map from the caller");
  for (const [name, yaml] of [...maps.map(([name, yaml]) => [name, yaml]), ["jobs/libnode", libnode]]) {
    for (const [, role] of yaml.matchAll(/\bparameters\.AgentPool\.(\w+)/g)) {
      assert.ok(roles.includes(role), `${name}: unknown AgentPool role ${role}`);
    }
  }
  for (const [name, yaml] of [["Windows ARM64 acceptance", jobs], ["LibNode ARM64 smoke", libnode]]) {
    const fallbacks = [...yaml.matchAll(/\bcoalesce\(\s*parameters\.AgentPool\.Arm64Light\s*,\s*([^)]*)\)/g)];
    assert.ok(fallbacks.length > 0, `${name}: missing Arm64Light fallback`);
    for (const [, fallback] of fallbacks) {
      assert.equal(fallback.trim(), "parameters.AgentPool.Arm64Build", `${name}: Arm64Light must fall back to Arm64Build`);
    }
  }
});

test("legacy Guardian receives adjacent PDBs only after packaging", () => {
  const pack = job("V8JsiCreateNugetLegacy");
  const copy = pack.match(/Copy-Item .*v8jsi\.dll\.pdb.*-ErrorAction Stop/)![0];
  assert.ok(pack.indexOf(copy) > pack.indexOf("if ($LASTEXITCODE -ne 0) { throw 'Legacy pack failed' }"));
  const root = mkdtempSync(path.join(tmpdir(), "legacy-guardian-"));
  try {
    // One-byte symbols in all six cells verify the expanded pipeline paths without binary fixtures.
    for (const platform of ["x64", "x86", "arm64"]) for (const configuration of ["Debug", "Release"]) {
      const name = `Desktop_${platform === "arm64" ? "ARM64" : platform}_${configuration}`;
      const source = path.join(root, "legacy-cells", name, "symbols", `${platform}-${configuration}`, "v8jsi.dll.pdb");
      const destination = path.join(root, "out/pkg-staging/lib/win32", configuration, platform, "v8jsi.dll.pdb");
      mkdirSync(path.dirname(source), { recursive: true });
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(source, platform[0]);
      const script = copy.replaceAll("$(Build.StagingDirectory)", root)
        .replaceAll("${{ matrix.Name }}", name).replaceAll("${{ matrix.BuildPlatform }}", platform)
        .replaceAll("${{ matrix.BuildConfiguration }}", configuration);
      const result = runPowerShell(script);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(destination, "utf8"), platform[0]);
      rmSync(source);
      assert.notEqual(runPowerShell(script).status, 0, "Missing symbols must fail the job");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const release = read(".ado/release-pipeline.yml");
const releaseJob = (name: string) => release.split(`- job: ${name}\n`)[1]?.split(/\n\s*- job:/)[0] ?? "";

test("snapshot tools ship and sign from the Release build cells only", () => {
  const sandbox = job("V8JsiBuildSandbox_${{ sb.Name }}");
  assert.match(sandbox, /displayName: Stage sandbox binaries/);
  assert.match(sandbox, /displayName: CodeSign Sandbox Binaries/);
  assert.doesNotMatch(psStep(sandbox, "Stage sandbox binaries") + sandbox.slice(sandbox.indexOf("displayName: CodeSign Sandbox Binaries")), /mkv8snapshot/);
  const build = job("V8JsiBuildNew_${{ matrix.Name }}");
  const signing = build.indexOf("- template: /.ado/templates/esrp-codesign-binaries.yml@self");
  assert.ok(build.indexOf("displayName: Stage x64 CET runtime payload") >= 0);
  assert.ok(signing > build.indexOf("displayName: Stage x64 CET runtime payload"));
  assert.match(build.slice(signing), /folderPath: \$\(Build\.StagingDirectory\)\\out-new\\pkg-staging\n\s+pattern: \|\n\s+\*\*\\v8jsi2\.dll\n\s+\*\*\\mkv8snapshot\.exe/);
  assert.match(build.slice(0, signing), /\$tool\.PackagedTool = "\$\(Build\.StagingDirectory\)\/out-new\/pkg-staging\/build\/native\/win-x64\/mkv8snapshot\.exe"/);
  assert.deepEqual([...releaseJob("publish_symbols_job_new").matchAll(/artifactName: (Desktop_\w+_Release-new)/g)].map(([, name]) => name),
    ["Desktop_x64_Release-new", "Desktop_x86_Release-new", "Desktop_ARM64_Release-new"]);
});

const sandbox = job("V8JsiBuildSandbox_${{ sb.Name }}");
const sandboxTests = job("V8JsiSandboxTests_${{ sb.Name }}");
const psStep = (body: string, label: string) => {
  const end = body.indexOf(`displayName: ${label}`);
  assert.ok(end >= 0, label);
  const start = body.lastIndexOf("- pwsh: |\n", end);
  assert.ok(start >= 0, label);
  return body.slice(start + "- pwsh: |\n".length, end).trimEnd();
};

test("Sandbox heavy builds retain independent coverage without building the normal engine", () => {
  const builds = sandbox.match(/node scripts\/build\.ts[\s\S]*?(?=\n\s+if \(\$LASTEXITCODE)/g)!;
  assert.equal(builds.length, 2);
  for (const build of builds) assert.match(build, /--build-v8jsisb/);
  assert.match(sandbox, /foreach \(\$pass in 1, 2\)/);
  for (const suite of ["protocol", "run_envelope", "dispatcher", "config", "spawn_config", "layout_release"]) {
    assert.match(sandbox, new RegExp(`'v8sbhost_${suite}_tests'`));
    assert.doesNotMatch(sandboxTests, new RegExp(`'v8sbhost_${suite}_tests'`));
  }
  for (const retained of ["v8sbhost_all_tests", "sbox_trust_transition_test", "v8sbhost_protocol_fuzz",
    "--check", "--release-trust", "side-by-side-update-rollback", "x86-client-x64-payload", "arm64ec-client-arm64-payload",
    "CodeSign Sandbox Binaries", "sandbox-binaries-${{ sb.Rid }}"]) assert.ok(sandbox.includes(retained), retained);
  assert.doesNotMatch(sandbox, /run-worker|stage-cet-tests|cet-tests-sandbox/);
  assert.doesNotMatch(psStep(sandbox, "Sandbox suites"), /v8sbhost_client_tests|v8sbhost_broker_tests/);
  assert.match(sandboxTests, /foreach \(\$suite in 'v8sbhost_client_tests', 'v8sbhost_broker_tests'\)[\s\S]*?--all[\s\S]*?if \(\$LASTEXITCODE -ne 0\)/);
  for (const label of ["Sandbox client and broker suites", "Sandbox worker coverage"]) {
    assert.match(psStep(sandboxTests, label), /Get-ChildItem env:CODEQL_\* \| Where-Object Name -notin 'CODEQL_DIST', 'CODEQL_PLATFORM' \| Remove-Item/);
  }
  assert.match(sandboxTests, /if eq\(sb.BuildPlatform, 'x64'\)[\s\S]*?run-worker\.ps1 -SandboxOut .*sb.SboxOutDir.*\n\s+-EngineOut .*deps\/nodejs\/out\/Release/);
  assert.match(sandboxTests, /if and\(parameters.AgentPool.X64Cet, eq\(sb.BuildPlatform, 'x64'\)\)[\s\S]*?stage-cet-tests.ps1[\s\S]*?-Sandbox/);
});

test("Sandbox follow-on jobs join Release cells on light native hosts and gate packaging and CET", () => {
  assert.match(sandboxTests, /dependsOn:\s+- V8JsiBuildSandbox_\$\{\{ sb.Name \}\}/);
  for (const arch of ["x64", "ARM64"]) {
    assert.ok(sandboxTests.includes(`- V8JsiBuildNew_Desktop_${arch}_Release`));
    assert.ok(sandboxTests.includes(`artifactName: Desktop_${arch}_Release-new`));
  }
  assert.match(sandboxTests, /parameters.AgentPool.X64Light/);
  assert.match(sandboxTests, /coalesce\(parameters.AgentPool.Arm64Light, parameters.AgentPool.Arm64Build\)/);
  assert.match(sandboxTests, /image: windows-2025-1espt-arm64\s+os: windows\s+hostArchitecture: arm64/);
  assert.match(sandboxTests, /codeql:\s+compiled:\s+enabled: false/);
  assert.match(sandboxTests, /checkout: self\s+lfs: false/);
  assert.match(sandboxTests, /version: '24.x'/);
  assert.equal((sandboxTests.match(/patterns:/g) ?? []).length, 1);
  assert.match(sandboxTests, /patterns: '\*\*\/v8jsi2.dll'/);
  const extraction = psStep(sandboxTests, "Extract sandbox test payload on sources volume");
  assert.match(extraction, /icacls.exe \$sandboxOut \/grant '\*S-1-15-2-1:\(OI\)\(CI\)\(RX\)' '\*S-1-15-2-2:\(OI\)\(CI\)\(RX\)' \/T \/Q/);
  assert.match(extraction, /if \(\$LASTEXITCODE -ne 0\) \{ throw "Sandbox test permissions failed/);
  assert.match(job("V8JsiCetServerSandbox_${{ sb.Name }}"), /dependsOn: V8JsiSandboxTests_\$\{\{ sb.Name \}\}/);
  const guard = "and(ne(sb.BuildPlatform, 'x86'), eq(parameters.fakeBuild, false))";
  assert.ok(sandbox.includes(`if ${guard} }}:\n              - output: pipelineArtifact\n                artifactName: sandbox-tests-`));
  assert.ok(jobs.includes(`if ${guard} }}:\n          - job: V8JsiSandboxTests_`));
  assert.ok(job("V8JsiCreateNugetNew").includes(`if ${guard} }}:\n            - V8JsiSandboxTests_`));
  assert.match(sandbox, /if eq\(parameters.fakeBuild, false\)[\s\S]*?if ne\(sb.BuildPlatform, 'x86'\)[\s\S]*?displayName: Archive sandbox test payload/);
  assert.ok(sandboxTests.includes("${{ if and(parameters.AgentPool.X64Cet, eq(sb.BuildPlatform, 'x64')) }}:\n                outputs:\n                - output: pipelineArtifact"));
});

test("Sandbox tar handoff restores only required repo-relative files and rejects incomplete inputs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sandbox-handoff-"));
  const put = (file: string, content = "x") => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content); };
  const expand = (script: string, arch = "x64") => script.replaceAll("$(Build.SourcesDirectory)", `${root}/sources`)
    .replaceAll("$(Agent.TempDirectory)", `${root}/temp`).replaceAll("$(Build.StagingDirectory)", `${root}/publish`)
    .replaceAll("${{ sb.SboxOutDir }}", `deps/chromium/out/sandbox-${arch}`).replaceAll("${{ sb.BuildPlatform }}", arch);
  const stage = psStep(sandbox, "Archive sandbox test payload");
  const extract = psStep(sandboxTests, "Extract sandbox test payload on sources volume");
  const place = psStep(sandboxTests, "Place Release engine beside sandbox plugin");
  try {
    // Tiny generated inventories cover both native layouts, including nested built JS and an addon.
    for (const arch of ["x64", "arm64"]) {
      const base = `deps/chromium/out/sandbox-${arch}`;
      const files = ["sbox.exe", "v8sbhost.dll", "v8jsi2sb.dll", "v8sbhost_client_tests.exe", "v8sbhost_broker_tests.exe", "data.bin"];
      for (const file of [...files, "v8jsi2.dll", "ignored.pdb", "ignored.lib", "obj/ignored.exe",
        ".ninja_deps", ".ninja_log", "build.ninja", "toolchain.ninja", "build.ninja.d", "build.ninja.stamp", "args.gn"]) {
        put(`${root}/sources/${base}/${file}`);
      }
      const engine = "deps/nodejs/out/Release";
      const nodeFiles = ["mkv8snapshot.exe", "v8jsi2sb.dll", "v8jsi_test.exe", "node_api_tests.exe", "node_lite.exe", "cetrun.exe",
        "addon.dll", "test-js-files/nested/test.js"];
      put(`${root}/sources/src/node-api/test/node_api_tests.gyp`, "'target_name': 'addon', 'type': 'loadable_module'");
      put(`${root}/sources/src/node-api/test/nested/test.js`);
      for (const file of nodeFiles) put(`${root}/sources/${engine}/${file}`);
      const result = runPowerShell(expand(stage, arch));
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(globSync("**/*", { cwd: `${root}/publish/sandbox-tests` }), ["sandbox-tests.tar"]);
      mkdirSync(`${root}/temp/sandbox-tests-download`, { recursive: true });
      writeFileSync(`${root}/temp/sandbox-tests-download/sandbox-tests.tar`, readFileSync(`${root}/publish/sandbox-tests/sandbox-tests.tar`));
      rmSync(`${root}/sources`, { recursive: true });
      mkdirSync(`${root}/sources`);
      const restored = runPowerShell(expand(extract, arch));
      assert.equal(restored.status, 0, restored.stderr);
      assert.deepEqual(globSync("**/*", { cwd: `${root}/sources`, withFileTypes: true }).filter(f => f.isFile())
        .map(f => path.relative(`${root}/sources`, path.join(f.parentPath, f.name)).replaceAll("\\", "/")).sort(),
      [...files.map(f => `${base}/${f}`), ...(arch === "x64" ? nodeFiles.map(f => `${engine}/${f}`) : [])].sort());
      assert.notEqual(runPowerShell(expand(place, arch)).status, 0, "Missing Release engine must fail");
      put(`${root}/temp/sandbox-engine-download/build/native/v8jsi2.dll`, "release-engine");
      assert.equal(runPowerShell(expand(place, arch)).status, 0);
      assert.equal(readFileSync(`${root}/sources/${base}/v8jsi2.dll`, "utf8"), "release-engine");
      put(`${root}/temp/sandbox-engine-download/duplicate/v8jsi2.dll`);
      assert.notEqual(runPowerShell(expand(place, arch)).status, 0, "Duplicate Release engines must fail");
      put(`${root}/temp/sandbox-tests-download/extra.dll`);
      assert.notEqual(runPowerShell(expand(extract, arch)).status, 0, "Loose artifact binaries must fail");
      rmSync(`${root}/temp/sandbox-tests-download/extra.dll`);
      writeFileSync(`${root}/temp/sandbox-tests-download/sandbox-tests.tar`, "not a tar");
      assert.notEqual(runPowerShell(expand(extract, arch)).status, 0, "Tar extraction errors must fail");
      rmSync(`${root}/publish`, { recursive: true }); rmSync(`${root}/temp`, { recursive: true });
      rmSync(`${root}/sources/${base}/v8sbhost.dll`);
      assert.notEqual(runPowerShell(expand(stage, arch)).status, 0, "Missing required plugin must fail");
      for (const dir of ["sources", "publish", "temp"]) rmSync(`${root}/${dir}`, { recursive: true, force: true });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("release gate rejects non-main and unresolved branches", () => {
  const gate = release.match(/- pwsh: \|\n([\s\S]*?)\n          name: gate/)![1];
  // Exercise resolved, non-main, missing, and unresolved resource branches against the real gate script.
  for (const branch of ["refs/heads/main", "refs/heads/legacy/test", "", "$(resources.pipeline.microsoft.v8-jsi.ci.sourceBranch)"]) {
    const result = runPowerShell(gate, { CI_SOURCE_BRANCH: branch, CI_RUN_NAME: "123 - 0.79.44", BUILD_BUILDNUMBER: "v8jsi_release_0.0.1" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`variable=shouldRelease;isOutput=true]${branch === "refs/heads/main" ? "True" : "False"}`));
  }
});

test("legacy packages publish only to internal feeds and nuget.org stays LibNode-only", () => {
  const glob = "$(Pipeline.Workspace)/published-packages-legacy/ReactNative.V8Jsi.Windows.*.nupkg";
  for (const prefix of ["ms_react_native_nuget", "office_nuget"]) {
    const body = releaseJob(`${prefix}_job_legacy`);
    const pushes = [...body.matchAll(/packagesToPush: ['"]?([^'"\n]+)/g)].map(match => match[1].trim());
    assert.deepEqual(pushes, [glob]);
    assert.deepEqual([...body.matchAll(/- template: ([^\n]+)/g)].map(match => match[1]),
      [`.ado/templates/publish-nuget-to-${prefix === "office_nuget" ? "office" : "ado"}-feed.yml@self`]);
    assert.deepEqual([...body.matchAll(/nugetFeedUrl: ['"]?([^'"\n]+)/g)].map(match => match[1].trim()),
      prefix === "office_nuget" ? [] : ["https://pkgs.dev.azure.com/ms/react-native/_packaging/react-native-public/nuget/v3/index.json"]);
    assert.doesNotMatch(body, /nuget\.org|EsrpRelease|libnode-packages/);
  }
  const publicJobs = release.split(/\n      - job: /).slice(1).filter(body => /nuget\.org|EsrpRelease@/.test(body));
  assert.equal(publicJobs.length, 1);
  assert.match(publicJobs[0], /Contents: 'Microsoft\.JavaScript\.LibNode\.\*\.nupkg'/);
  assert.doesNotMatch(publicJobs[0], /ReactNative\.V8Jsi\.Windows|published-packages-legacy/);
});

test("legacy symbols compare every cell with the packed package and reject absent or differing images", () => {
  const script = releaseJob("publish_symbols_job_legacy").match(/- pwsh: \|\n([\s\S]*?)\n          displayName:/)![1]
    .replace(/\$vswhere = [\s\S]*?if \(-not \$dumpbin[^\n]+/, "$dumpbin = 'ReadHeaders'; $pdbutil = 'ReadPdb'");
  // Six one-byte cells and textual PDB-tool outputs exercise the real ZIP, path selection, and hashes.
  for (const mode of ["valid", "mismatch", "missing-entry", "missing-package", "multiple-packages"]) {
    const root = mkdtempSync(path.join(tmpdir(), "legacy-symbol-package-"));
    try {
      for (const platform of ["x64", "x86", "arm64"]) for (const configuration of ["Debug", "Release"]) {
        const name = `Desktop_${platform === "arm64" ? "ARM64" : platform}_${configuration}-legacy`;
        const source = path.join(root, "legacy-symbol-inputs", name, "symbols", `${platform}-${configuration}`);
        mkdirSync(source, { recursive: true });
        writeFileSync(path.join(source, "v8jsi.dll"), platform[0]);
        writeFileSync(path.join(source, "v8jsi.dll.pdb"), "p");
        const payload = path.join(root, "payload/lib/win32", configuration, platform);
        mkdirSync(payload, { recursive: true });
        if (mode !== "missing-entry" || platform !== "x86" || configuration !== "Release") {
          writeFileSync(path.join(payload, "v8jsi.dll"), mode === "mismatch" && platform === "arm64" && configuration === "Debug" ? "!" : platform[0]);
        }
      }
      const packages = path.join(root, "published-packages-legacy");
      mkdirSync(packages);
      const setup = `
        $ErrorActionPreference = 'Stop'
        Compress-Archive -Path '${root}/payload/*' -DestinationPath '${root}/package.zip'
        if ('${mode}' -ne 'missing-package') {
          Copy-Item '${root}/package.zip' '${packages}/ReactNative.V8Jsi.Windows.0.79.8.nupkg'
        }
        if ('${mode}' -eq 'multiple-packages') {
          Copy-Item '${root}/package.zip' '${packages}/ReactNative.V8Jsi.Windows.0.79.9.nupkg'
        }
        function Get-AuthenticodeSignature { [pscustomobject]@{ Status = 'Valid' } }
        function ReadHeaders { $global:LASTEXITCODE = 0; 'Format: RSDS, {AABB-CCDD}, 1' }
        function ReadPdb {
          $global:LASTEXITCODE = 0
          'GUID: {AABB-CCDD}'; 'Age: 1'; 'Is stripped: false'; 'Has Types: true'; 'Has Debug Info: true'
        }
      `;
      const result = runPowerShell(setup + script.replaceAll("$(Pipeline.Workspace)", root));
      assert.equal(result.status === 0, mode === "valid", `${mode}: ${result.stderr}`);
      if (mode === "valid") assert.equal((result.stdout.match(/Verified /g) ?? []).length, 6);
      if (mode === "mismatch") assert.match(result.stderr, /Symbol image differs from package/);
      if (mode === "missing-entry") assert.match(result.stderr, /Cannot find path/);
      if (mode.endsWith("packages") || mode === "missing-package") assert.match(result.stderr, /Exactly one legacy package is required/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("legacy symbol validation rejects missing unreadable mismatched stripped or unsigned pairs", () => {
  const helper = releaseJob("publish_symbols_job_legacy").match(/function Assert-LegacySymbolPair[\s\S]*?\n            }/)![0];
  // Small textual tool outputs isolate every publication rejection without storing large PDB fixtures.
  const failures: Record<string, string> = { missing: "Missing artifact", unsigned: "Invalid signature", image: "Symbol image differs from package",
    unreadable: "Cannot read PDB", guid: "DLL/PDB identity mismatch", age: "DLL/PDB identity mismatch",
    stripped: "Full PDB required", "no-types": "Full PDB required", "no-debug": "Full PDB required" };
  for (const mode of ["valid", ...Object.keys(failures)]) {
    const script = `
      $ErrorActionPreference = 'Stop'; $global:LASTEXITCODE = 0; $mode = '${mode}'
      $dumpbin = 'ReadHeaders'; $pdbutil = 'ReadPdb'
      function Get-Item { if ($mode -eq 'missing') { throw 'Missing artifact' }; [pscustomobject]@{ Length = 1024 } }
      function Get-AuthenticodeSignature { [pscustomobject]@{ Status = $(if ($mode -eq 'unsigned') { 'NotSigned' } else { 'Valid' }) } }
      function Get-FileHash($file) { [pscustomobject]@{ Hash = $(if ($mode -eq 'image' -and $file -eq 'package') { 'different' } else { 'same' }) } }
      function ReadHeaders { 'Format: RSDS, {AABB-CCDD}, 1' }
      function ReadPdb {
        if ($mode -eq 'unreadable') { $global:LASTEXITCODE = 1 }
        "GUID: {$(if ($mode -eq 'guid') { 'EEEE-FFFF' } else { 'aabb-ccdd' })}"
        "Age: $(if ($mode -eq 'age') { 2 } else { 1 })"
        "Is stripped: $($mode -eq 'stripped')".ToLower()
        "Has Types: $($mode -ne 'no-types')".Replace('True', 'true').Replace('False', 'false')
        "Has Debug Info: $($mode -ne 'no-debug')".Replace('True', 'true').Replace('False', 'false')
      }
      ${helper}
      Assert-LegacySymbolPair dll pdb package`;
    const result = runPowerShell(script);
    assert.equal(result.status === 0, mode === "valid", `${mode}: ${result.stderr}`);
    if (mode !== "valid") assert.ok(result.stderr.includes(failures[mode]), result.stderr);
  }
});

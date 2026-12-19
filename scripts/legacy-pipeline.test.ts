// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { globSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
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
  const steps = read(".ado/templates/build-v8jsi.yml");
  assert.equal((steps.match(/overlay-version-config/g) ?? []).length, 1);
  assert.match(steps, /^\s+--with-legacy$/m);
});

test("fake builds create empty legacy output and skip legacy suites staging and signing", () => {
  const steps = read(".ado/templates/build-v8jsi-legacy.yml");
  assert.doesNotMatch(steps, /overlay-version-config/);
  assert.equal((steps.match(/--no-build --test --check/g) ?? []).length, 1);
  assert.match(steps, /--no-build --stage/);
  assert.match(steps, /if eq\(parameters\.sign, true\)[\s\S]*?esrp-codesign-binaries/);
  for (const command of steps.matchAll(/node scripts\/legacy-build\.ts ([^\n]+)/g)) assert.match(command[1], /^--no-build /);
  const build = job("V8JsiBuildNew_${{ matrix.Name }}");
  assert.match(build, /- \$\{\{ if eq\(parameters\.fakeBuild, false\) \}\}:\n\s+- template: \/\.ado\/templates\/build-v8jsi-legacy\.yml@self/);
  const setup = build.match(/- pwsh: \|\n\s+(New-Item[^\n]+)\n\s+displayName:[^\n]+\n\s+- \$\{\{ if eq\(parameters\.fakeBuild, false\) \}\}:/);
  assert.ok(setup, "Legacy output setup must be outside the fakeBuild guard");
  const root = mkdtempSync(path.join(tmpdir(), "legacy-output-"));
  try {
    assert.equal(runPowerShell(setup[1].replaceAll("$(Build.StagingDirectory)", root)).status, 0);
    assert.equal(globSync("**/*", { cwd: path.join(root, "out") }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compiled CodeQL traces only x64 and x86 Release combined cells", () => {
  const build = job("V8JsiBuildNew_${{ matrix.Name }}");
  assert.match(build.replace(/\s+/g, ""),
    /\$\{\{ifor\(notIn\(matrix\.BuildPlatform,'x64','x86'\),ne\(matrix\.BuildConfiguration,'Release'\)\)\}\}:sdl:codeql:compiled:enabled:false/);
});

test("only the CI pipeline names the AcesShared pool", () => {
  const references = globSync(["**/*.yml", "**/*.yaml"], { cwd: new URL("../.ado/", import.meta.url) })
    .filter(file => /\bAcesShared\b/.test(read(`.ado/${file}`))).sort();
  assert.deepEqual(references, ["ci-pipeline.yml"]);
});

const templateReferences = (yaml: string) =>
  [...yaml.matchAll(/^[ \t]*(?:-[ \t]+)?['"]?template['"]?[ \t]*:[ \t]+['"]?([^\s'"]+)/gm)].map(([, reference]) => reference);

function* localPipelineFiles(...pending: string[]) {
  const visited = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const text = read(file);
    const templates = templateReferences(text)
      .map(reference => reference.split("@"))
      .filter(([, repository]) => !repository || repository === "self")
      .map(([target]) => target.startsWith("/") ? target.slice(1) :
        target.startsWith(".ado/") ? target : path.posix.join(path.posix.dirname(file), target));
    const scripts = [...text.matchAll(/(?<![\w./-])\.\/(\.ado\/[\w./-]+\.ps1)(?![\w./-])/g)].map(([, target]) => target);
    for (const target of [...templates, ...scripts]) {
      assert.ok(statSync(new URL("../" + target, import.meta.url), { throwIfNoEntry: false })?.isFile(),
        `${file} references missing file ${target}`);
    }
    pending.push(...templates);
    yield { file, text };
  }
}

test("PR, CI, and Release reference existing local templates and .ado scripts", () => {
  for (const _ of localPipelineFiles(".ado/pr-pipeline.yml", ".ado/ci-pipeline.yml", ".ado/release-pipeline.yml")) {
    // Visiting each file checks its local references.
  }
});

const officeTemplateRepository = /(?:^|[{,])[ \t]*(?:-[ \t]+)?['"]?(?:repository|name)['"]?[ \t]*:[ \t]*['"]?(?:[^'"\s,{}]+\/)?OfficePipelineTemplates(?=['"\s,}]|$)/im;

test("PR validation does not declare Office templates or load Prepare Release or OGX templates", () => {
  for (const { file, text } of localPipelineFiles(".ado/pr-pipeline.yml")) {
    assert.doesNotMatch(text, /ogx-oss-templates|prepare-release-pipeline\.yml/i, file);
    assert.doesNotMatch(text, officeTemplateRepository, file);
  }
});

const prepareRelease = read(".ado/prepare-release-pipeline.yml");

// The build tooling gate runs without installing scripts/node_modules.
const pipelineBlock = (key: string, text?: string) => {
  const start = new RegExp(`^(${text === undefined ? "" : " *"})['"]?${key}['"]?[ \\t]*:[ \\t]*(?:#.*)?$`, "m")
    .exec(text ?? prepareRelease);
  assert.ok(start, `Missing ${key}`);
  return (text ?? prepareRelease).slice(start.index + start[0].length)
    .split(new RegExp(`\\n {0,${start[1].length}}[^ \\t#\\n-]`), 1)[0];
};
const pipelineFields = (text: string) => Object.fromEntries([...text.matchAll(
  /^[ \t]*(?:-[ \t]+)?['"]?(\w+)['"]?[ \t]*:[ \t]*(.*\S)[ \t]*$/gm,
)].map(([, key, value]) => [key, value.replace(/[ \t]+#.*$/, "").trimEnd().replace(/^(['"])(.*)\1$/, "$2")]));

test("Prepare Release batches pushes to main and is not triggered by pull requests", () => {
  const trigger = pipelineBlock("trigger").split("\n")
    .map(line => line.replace(/(?:^|[ \t]+)#.*$/, "").trim()).filter(Boolean);
  const batch = /^['"]?batch['"]?[ \t]*:[ \t]*true$/;
  assert.equal(trigger.filter(line => batch.test(line)).length, 1);
  assert.match(trigger.filter(line => !batch.test(line)).join("\n"),
    /^['"]?branches['"]?[ \t]*:\n['"]?include['"]?[ \t]*:(?:\n-[ \t]+['"]?main['"]?|[ \t]*\[[ \t]*['"]?main['"]?[ \t]*\])$/);
  assert.match(prepareRelease, /^['"]?pr['"]?[ \t]*:[ \t]*['"]?none['"]?[ \t]*(?:#.*)?$/m);
  const parameters = pipelineBlock("parameters").split(/^[ \t]*-[ \t]+/m).map(pipelineFields);
  assert.deepEqual(parameters.find(parameter => parameter.name === "dryRun"),
    { name: "dryRun", type: "boolean", default: "false" });
  assert.equal(pipelineFields(pipelineBlock("extends")).dryRun, "${{ parameters.dryRun }}");
});

test("Prepare Release uses the promoted OGX template and a separate writer resource", () => {
  assert.deepEqual(templateReferences(prepareRelease), ["/v1/pipelines/prepare-release.yml@ogx-oss-templates"]);
  const resources = pipelineBlock("resources");
  assert.doesNotMatch(resources, officeTemplateRepository);
  assert.doesNotMatch(resources, /(?:^|[{,])[ \t]*['"]?pipelines['"]?[ \t]*:/m);
  const repositories = pipelineBlock("repositories", resources).split(/^[ \t]*-[ \t]+/m).map(pipelineFields);
  assert.partialDeepStrictEqual(repositories.find(repository => repository.repository === "ogx-oss-templates"), {
    type: "git", name: "ISS/ogx-oss-templates", ref: "refs/tags/release",
  });
  assert.partialDeepStrictEqual(repositories.find(repository => repository.repository === "writer"), {
    type: "github", name: "microsoft/v8-jsi", endpoint: "v8-jsi-prepare-release", ref: "refs/heads/main",
  });
  const parameters = pipelineBlock("parameters", pipelineBlock("extends"));
  assert.partialDeepStrictEqual(pipelineFields(parameters), {
    repository: "microsoft/v8-jsi",
    writerRepository: "writer",
    targetBranch: "main",
    marker: "V8JSI-Release-Branch",
    bumpCommand: "npm run beachball -- bump --branch origin/main --yes",
  });
  assert.partialDeepStrictEqual(pipelineFields(pipelineBlock("installSteps", parameters)), {
    pwsh: "npm ci --ignore-scripts",
    displayName: "Install Beachball",
    workingDirectory: "$(prepareRelease.repoDir)/scripts",
  });
});

test("Prepare Release branch ruleset JSON matches the namespace and main review configuration", () => {
  const ruleset = (name: string) => JSON.parse(read(`.ado/repo-rules/${name}-ruleset.json`));
  const namespace = ruleset("branch-namespace");
  const head = ruleset("prepare-release-branch");
  const pr = ruleset("pr-validation");
  const target = "refs/heads/prepare-release/**/*";
  assert.ok(namespace.conditions.ref_name.exclude.includes(target));
  assert.deepEqual(head.conditions.ref_name, { include: [target], exclude: [] });
  assert.equal(head.target, "branch");
  assert.equal(head.enforcement, "active");
  assert.deepEqual(head.bypass_actors, [{ actor_id: 9426, actor_type: "Integration", bypass_mode: "always" }]);
  assert.deepEqual(head.rules, [{ type: "creation" }, { type: "update" }, { type: "deletion" }]);

  assert.equal(pr.enforcement, "active");
  assert.ok(pr.conditions.ref_name.include.includes("~DEFAULT_BRANCH"));
  const review = pr.rules.find((rule: { type: string }) => rule.type === "pull_request")?.parameters;
  assert.ok(review?.required_approving_review_count >= 1);
  assert.equal(review.require_last_push_approval, true);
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
const releaseJob = (name: string) => release.split(`- job: ${name}\n`)[1]?.split(/\n\s*- (?:job|stage):/)[0] ?? "";

test("snapshot tools ship and sign from the Release build cells only", () => {
  const sandbox = job("V8JsiBuildSandbox_${{ sb.Name }}");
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

test("snapshot tool Guardian suppression targets only the build cell", () => {
  const suppressions = JSON.parse(read(".ado/guardian/sdl/.gdnsuppress"));
  const targets = Object.values<{ ruleId: string; target: string }>(suppressions.results)
    .filter(entry => entry.ruleId === "BA2025" && entry.target.endsWith("/mkv8snapshot.exe"))
    .map(entry => entry.target).sort();
  assert.deepEqual(targets, [
    "out-new/pkg-staging/build/native/win-x64/mkv8snapshot.exe",
  ]);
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
  assert.doesNotMatch(sandbox, /run-worker|\.\/\.ado\/scripts\/stage-cet-tests|cet-tests-sandbox/);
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
      put(`${root}/sources/.ado/scripts/stage-cet-tests.ps1`, read(".ado/scripts/stage-cet-tests.ps1"));
      for (const file of nodeFiles) put(`${root}/sources/${engine}/${file}`);
      if (arch === "x64") {
        const input = `${root}/sources/src/node-api/test/node_api_tests.gyp`;
        const content = readFileSync(input);
        writeFileSync(input, "{}");
        const rejected = runPowerShell(expand(stage, arch));
        assert.notEqual(rejected.status, 0, "Empty Node-API test inventory must fail");
        assert.match(rejected.stderr, /Empty Node-API test inventory/);
        for (const dir of ["publish", "temp"]) rmSync(`${root}/${dir}`, { recursive: true, force: true });
        writeFileSync(input, content);
      }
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
const continueOnError = /^\s*(?:-\s*)?['"]?continueOnError['"]?\s*:/im;
const listItems = (text: string, indent: number) => text.split(new RegExp(`^ {${indent}}- `, "m"))
  .slice(1).map(item => " ".repeat(indent + 2) + item);
function section(text: string, indent: number, key: string) {
  const header = " ".repeat(indent) + key + ":";
  const start = ("\n" + text).indexOf(`\n${header}\n`);
  assert.notEqual(start, -1, `Missing ${key}`);
  return text.slice(start + header.length + 1).split(new RegExp(`^ {0,${indent}}[^\\s#-]`, "m"))[0];
}
const fields = (text: string, indent: number) => Object.fromEntries(
  [...text.matchAll(new RegExp(`^ {${indent}}(\\w+): (.+)$`, "gm"))].map(([, key, value]) => [key, value]));

test("the checkout-free gate reads selected CI metadata and guards every publishing job by family", () => {
  const gateJob = releaseJob("evaluate");
  assert.deepEqual(gateJob.match(/^\s*- checkout: .*$/gm), ["        - checkout: none"]);
  const context = section(gateJob, 8, "templateContext");
  assert.doesNotMatch(context, /\b(?:releaseJob|outputs):|\btype:/);
  assert.deepEqual(listItems(section(context, 10, "inputs"), 10).map(input => fields(input, 12)), [{
    input: "pipelineArtifact", pipeline: "microsoft.v8-jsi.ci", artifactName: "version-config",
    targetPath: String.raw`$(Pipeline.Workspace)\version-config`,
  }]);
  assert.deepEqual(fields(section(gateJob, 10, "env"), 12), {
    CI_SOURCE_BRANCH: "$(resources.pipeline.microsoft.v8-jsi.ci.sourceBranch)",
    CI_SOURCE_COMMIT: "$(resources.pipeline.microsoft.v8-jsi.ci.sourceCommit)",
    VERSION_CONFIG: String.raw`$(Pipeline.Workspace)\version-config`,
    BUILD_BUILDNUMBER: "$(Build.BuildNumber)",
    FORCE_RELEASE: "${{ parameters.forceRelease }}",
  });
  assert.match(release, /^- name: forceRelease\n  displayName: [^\n]+\n  type: boolean\n  default: false$/m);
  const stageBodies = Object.fromEntries(release.split(/^    - stage: /m).slice(1).map(stage => {
    const end = stage.indexOf("\n");
    return [stage.slice(0, end), stage.slice(end + 1)];
  }));
  assert.deepEqual(Object.keys(stageBodies).sort(), ["gate", "publish_legacy", "publish_libnode", "publish_nugets"]);
  const stageJobs = (stage: string) => [...stageBodies[stage].matchAll(/^      - job: (\w+)$/gm)].map(([, name]) => name);
  assert.deepEqual(stageJobs("gate"), ["evaluate"]);
  for (const [stage, output, expectedJobs] of [
    ["publish_nugets", "publishV8", ["validate_packages_new", "ms_react_native_nuget_job_new", "office_nuget_job_new", "publish_symbols_job_new"]],
    ["publish_legacy", "publishLegacy", ["ms_react_native_nuget_job_legacy", "office_nuget_job_legacy", "publish_symbols_job_legacy"]],
    ["publish_libnode", "publishV8", ["ms_react_native_nuget_job_libnode", "publish_symbols_job_libnode", "nuget_org_job_libnode"]],
  ] as const) {
    assert.deepEqual(stageJobs(stage), expectedJobs);
    const values = fields(stageBodies[stage], 6);
    assert.equal(values.dependsOn, "gate");
    assert.equal(values.condition, `and(succeeded(), eq(dependencies.gate.outputs['evaluate.gate.${output}'], 'True'))`);
    for (const name of expectedJobs) {
      const body = releaseJob(name);
      assert.equal(fields(section(body, 8, "templateContext"), 10).type, "releaseJob");
      assert.doesNotMatch(body, /^\s*(?:-\s*)?(?:outputs|checkout):/m);
    }
  }
});

const releaseCommit = "a".repeat(40);
const otherCommit = "b".repeat(40);
type ReleaseFamily = "v8" | "legacy";
function releaseInfo(families: ReleaseFamily[] = ["v8", "legacy"]) {
  return {
    schema: 1, commit: releaseCommit, isReleaseBuild: true, versionCommit: releaseCommit, families,
    versions: {
      v8: families.includes("v8") ? "26.3.32" : "26.3.33-gaaaaaaaa",
      legacy: families.includes("legacy") ? "0.79.103" : "0.79.104-gaaaaaaaa",
    },
  };
}

function runReleaseGate(json: string | undefined, env: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "release-gate-"));
  try {
    if (json !== undefined) writeFileSync(path.join(root, "release-info.json"), json);
    const script = releaseJob("evaluate").match(/- pwsh: \|\n([\s\S]*?)\n          name: gate/)![1];
    return runPowerShell(script, {
      VERSION_CONFIG: root, CI_SOURCE_BRANCH: "refs/heads/main", CI_SOURCE_COMMIT: releaseCommit,
      BUILD_BUILDNUMBER: "v8jsi_release_0.0.2612.18001", FORCE_RELEASE: "False", ...env,
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function assertReleaseGate(result: ReturnType<typeof runPowerShell>, runName: string, families: ReleaseFamily[], label: string, skipReason?: string) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
    ...(skipReason ? [`Skipping release: ${skipReason}`] : []),
    `##vso[build.updatebuildnumber]${runName} - 2612.18001`,
    `##vso[task.setvariable variable=publishV8;isOutput=true]${families.includes("v8") ? "True" : "False"}`,
    `##vso[task.setvariable variable=publishLegacy;isOutput=true]${families.includes("legacy") ? "True" : "False"}`,
    `##vso[task.setvariable variable=v8Version;isOutput=true]${families.includes("v8") ? "26.3.32" : ""}`,
  ], label);
}

test("release gate emits clean versions only for the selected families", () => {
  // Both singleton cases distinguish the V8/LibNode line from legacy.
  for (const [families, title] of [
    [["v8"], "Release v8 26.3.32"],
    [["legacy"], "Release legacy 0.79.103"],
    [["v8", "legacy"], "Release v8 26.3.32, legacy 0.79.103"],
  ] satisfies [ReleaseFamily[], string][]) {
    assertReleaseGate(runReleaseGate(JSON.stringify(releaseInfo(families))), title, families, title);
  }
});

test("release gate skips missing metadata and runs without a matching main release commit", () => {
  const info = releaseInfo();
  // Vary each eligibility check independently, with ordinary CI metadata as a separate case.
  for (const [label, metadata, env, reason] of [
    ["missing file", undefined, {}, "Release metadata file is missing."],
    ["ordinary CI", { ...releaseInfo([]), isReleaseBuild: false, versionCommit: null }, {}, "CI run is not a release build."],
    ["false flag", { ...info, isReleaseBuild: false }, {}, "CI run is not a release build."],
    ["empty families", releaseInfo([]), {}, "No package families are listed."],
    ["not a version commit", { ...info, versionCommit: otherCommit }, {}, "Built commit is not the version commit."],
    ["no version commit", { ...info, versionCommit: null }, {}, "Built commit is not the version commit."],
    ["different source commit", info, { CI_SOURCE_COMMIT: otherCommit }, "Built commit does not match the CI source commit."],
    ["unresolved commit", info, { CI_SOURCE_COMMIT: "$(resources.pipeline.microsoft.v8-jsi.ci.sourceCommit)" }, "Built commit does not match the CI source commit."],
    ["non-main branch", info, { CI_SOURCE_BRANCH: "refs/heads/test" }, "CI source branch is not main."],
    ["case-variant branch", info, { CI_SOURCE_BRANCH: "refs/heads/Main" }, "CI source branch is not main."],
    ["unresolved branch", info, { CI_SOURCE_BRANCH: "$(resources.pipeline.microsoft.v8-jsi.ci.sourceBranch)" }, "CI source branch is not main."],
  ] satisfies [string, unknown, Record<string, string>, string][]) {
    assertReleaseGate(runReleaseGate(JSON.stringify(metadata), env), "Skipped", [], label, reason);
  }
});

test("forceRelease labels the run without changing release eligibility", () => {
  // Compare identical eligibility inputs with and without the label, for each outcome.
  for (const families of [[], ["v8"]] satisfies ReleaseFamily[][]) {
    const json = JSON.stringify(releaseInfo(families));
    const ordinary = runReleaseGate(json);
    const forced = runReleaseGate(json, { FORCE_RELEASE: "True" });
    assertReleaseGate(ordinary, families.length ? "Release v8 26.3.32" : "Skipped", families, "without label",
      families.length ? undefined : "No package families are listed.");
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(forced.stdout, ordinary.stdout.replace("2612.18001", "2612.18001 (forced)"));
  }
});

test("release gate fails on malformed metadata before emitting any outputs, even on a non-main run", () => {
  const info = releaseInfo();
  // Both formats must reject leading zeros in every component, including a zero-valued major.
  const leadingZeros = ([
    ["v8", "026.3.32"], ["v8", "26.03.32"], ["v8", "26.3.032"], ["legacy", "00.79.103"],
  ] as const).flatMap(([family, version]) => [true, false].map(listed => {
    const metadata = releaseInfo(listed ? [family] : [family === "v8" ? "legacy" : "v8"]);
    metadata.versions[family] = listed ? version : `${version}-gaaaaaaaa`;
    return [`${family} ${metadata.versions[family]}`, metadata, /Invalid release metadata: versions/] as const;
  }));
  const dev = { ...releaseInfo([]), isReleaseBuild: false, versionCommit: null };
  // Each mutation exercises a schema check without relying on the branch or release-flag checks.
  for (const [label, metadata, error] of [
    ["root", [info]],
    ["schema", { ...info, schema: 2 }],
    ["schema type", { ...info, schema: "1" }],
    ["commit", { ...info, commit: "a".repeat(39) }],
    ["versionCommit", { ...info, versionCommit: `${releaseCommit}\n` }],
    ["missing versionCommit", { ...info, versionCommit: undefined }],
    ["flag type", { ...info, isReleaseBuild: "false" }],
    ["family array type", { ...info, families: "v8" }],
    ["family value type", { ...info, families: [null] }],
    ["unknown family", { ...info, families: ["libnode"] }],
    ["duplicate family", { ...info, families: ["v8", "v8"] }],
    ["version record", { ...info, versions: { v8: "26.3.32" } }],
    ["version type", { ...info, versions: { ...info.versions, v8: ["26.3.32"] } }],
    ["listed prerelease version", { ...info, versions: { ...info.versions, legacy: "0.79.103-gaaaaaaaa" } }],
    ["unlisted version", { ...releaseInfo(["v8"]), versions: { ...info.versions, legacy: "0.79.104-gbbbbbbbb" } }],
    ...leadingZeros,
    ["dev version with a leading zero", { ...dev, versions: { ...dev.versions, v8: "26.3.033-gaaaaaaaa" } },
      /Invalid release metadata: versions/],
  ] as const) {
    const result = runReleaseGate(JSON.stringify(metadata), { CI_SOURCE_BRANCH: "refs/heads/test", FORCE_RELEASE: "True" });
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, error ?? /Invalid release metadata:/, label);
    assert.equal(result.stdout, "", label);
  }
  const invalidJson = runReleaseGate("{");
  assert.notEqual(invalidJson.status, 0);
  assert.match(invalidJson.stderr, /Invalid release metadata: expected JSON/);
  assert.equal(invalidJson.stdout, "");
  const duplicateKey = runReleaseGate(JSON.stringify(info).replace('"schema":1', '"schema":2,"schema":1'));
  assert.notEqual(duplicateKey.status, 0);
  assert.match(duplicateKey.stderr, /Invalid release metadata: root/);
  assert.equal(duplicateKey.stdout, "");
});

test("renamed release artifacts have matching producers and consumers", () => {
  const retired = new Set(["published-packages-new", "published-packages-legacy", "libnode-packages",
    "libnode-win-x64", "libnode-win-arm64", "libnode-${{ p.Rid }}"]);
  const artifactValues = (text: string, key = "artifactName|artifact") =>
    [...text.matchAll(new RegExp(`^[ \\t]*(?:-[ \\t]*)?["']?(?:${key})["']?[ \\t]*:[ \\t]*([^\\r\\n]+)`, "gm"))]
    .map(([, value]) => value.split(/\s+#/, 1)[0].trim().replace(/^['"]|['"]$/g, ""));
  for (const file of globSync(["**/*.yml", "**/*.yaml"], { cwd: new URL("../.ado/", import.meta.url) })) {
    for (const name of artifactValues(read(`.ado/${file}`))) {
      assert.ok(!retired.has(name), `${file}: unexpected artifact ${name}`);
    }
  }
  const libnode = read(".ado/jobs/libnode.yml");
  const acceptsLegacy = read(".ado/templates/test-legacy-acceptance.yml");
  for (const [name, producer, consumer, releaseJobs] of [
    ["nuget-v8", job("V8JsiCreateNugetNew"), jobs, ["validate_packages_new", "ms_react_native_nuget_job_new", "office_nuget_job_new"]],
    ["nuget-legacy", job("V8JsiCreateNugetLegacy"), acceptsLegacy, ["ms_react_native_nuget_job_legacy", "office_nuget_job_legacy", "publish_symbols_job_legacy"]],
    ["nuget-libnode", libnode, libnode, ["ms_react_native_nuget_job_libnode", "nuget_org_job_libnode"]],
    ["libnode-binaries-${{ p.Rid }}", libnode, libnode, ["publish_symbols_job_libnode"]],
  ] as const) {
    const outputs = [...producer.matchAll(/^[ \t]*- output: pipelineArtifact\n((?:[ \t]+\w+: [^\n]+\n)+)/gm)]
      .flatMap(([, output]) => artifactValues(output, "artifactName"));
    assert.ok(outputs.includes(name), `CI produces ${name}`);
    assert.ok(artifactValues(consumer, "artifact").includes(name), `CI consumes ${name}`);
    const releaseNames = name.includes("${{ p.Rid }}") ?
      ["win-x64", "win-arm64"].map(rid => name.replace("${{ p.Rid }}", rid)) : [name];
    for (const releaseName of releaseNames) {
      for (const releaseJobName of releaseJobs) {
        assert.ok(artifactValues(releaseJob(releaseJobName)).includes(releaseName), `${releaseJobName} consumes ${releaseName}`);
      }
    }
  }
});

const validationTemplate = read(".ado/templates/validate-packages.yml");
const [parameters, validationSteps] = validationTemplate.split("\nsteps:\n");
const validationInline = validationSteps.match(/^- pwsh: \|\n((?: {4}.*\n)+)/)![1];
const scriptSigner = "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";

test("package validation uses one source-independent step with explicit inputs", () => {
  assert.deepEqual([...parameters.matchAll(/^- name: (\w+)\n  type: string$/gm)].map(([, name]) => name).sort(),
    ["expectedCommit", "expectedVersion", "packagesPath", "phase", "scriptSigner", "toolsPath"]);
  assert.match(parameters, /^- name: phase\n  type: string\n  values:\n  - unsigned\n  - signed\n(?=- name:|$)/m);
  assert.match(parameters, /^- name: scriptSigner\n  type: string\n(?=- name:|$)/m);
  assert.deepEqual(validationSteps.match(/^- .*/gm), ["- pwsh: |"]);
  assert.ok(validationInline.trimEnd().split("\n").length < 10);
  const invocation = validationInline.match(/^    & \$scriptPath .+(?:\n      .+)*/m)?.[0];
  assert.deepEqual(invocation?.match(/(?<=\s)-[\w:-]+(?=\s|$)/g),
    ["-Inventory", "-PackagesPath", "-Phase", "-ExpectedVersion", "-ExpectedCommit"]);
  assert.doesNotMatch(validationTemplate, continueOnError);
  assert.equal(fields(validationSteps, 2).displayName, "Validate packages (${{ parameters.phase }})");
  assert.deepEqual(fields(section(validationSteps, 2, "env"), 4), {
    VALIDATION_TOOLS: "${{ parameters.toolsPath }}", PACKAGES_PATH: "${{ parameters.packagesPath }}",
    VALIDATION_PHASE: "${{ parameters.phase }}", EXPECTED_VERSION: "${{ parameters.expectedVersion }}",
    EXPECTED_COMMIT: "${{ parameters.expectedCommit }}", SCRIPT_SIGNER: "${{ parameters.scriptSigner }}",
  });
  const script = read(".ado/scripts/validate-packages.ps1");
  assert.ok(!/v8-jsi|Microsoft\.JavaScript\.V8/i.test(validationTemplate + script), "Reusable validation files must not name the product");
  // The PowerShell help gives a local invocation without requiring those paths at runtime.
  const runtime = script.replace(/^\.EXAMPLE\n.*\n/m, "");
  assert.ok(!/\.ado[/\\]|Build\.SourcesDirectory|checkout:/i.test(validationTemplate + runtime), "Validation must not use sources");
});

test("package validation checks the staged script signature only when signed and propagates its exit code", () => {
  const root = mkdtempSync(path.join(tmpdir(), "package-validation-"));
  try {
    const packages = path.join(root, "packages");
    const commit = "a".repeat(40);
    writeFileSync(path.join(root, "validate-packages.ps1"), `
      [CmdletBinding(PositionalBinding = $false)]
      param(
        [Parameter(Mandatory)] $Inventory,
        [Parameter(Mandatory)] $PackagesPath,
        [Parameter(Mandatory)] $Phase,
        [Parameter(Mandatory)] $ExpectedVersion,
        [Parameter(Mandatory)] $ExpectedCommit
      )
      ConvertTo-Json -InputObject @($Inventory, $PackagesPath, $Phase, $ExpectedVersion, $ExpectedCommit) -Compress
      exit $env:TEST_VALIDATOR_EXIT`);
    const setup = `$ErrorActionPreference = 'Stop'
      function Get-AuthenticodeSignature($LiteralPath) {
        if ($LiteralPath -ne (Join-Path $env:VALIDATION_TOOLS 'validate-packages.ps1')) { throw 'Unexpected signature path' }
        Write-Host 'Checked script signature'
        [pscustomobject]@{ Status = $env:TEST_SIGNATURE_STATUS; SignerCertificate = @{ Subject = $env:TEST_SIGNATURE_SUBJECT } }
      }\n`;
    // The validator's distinct exit code distinguishes signature rejection from execution.
    for (const [phase, signature, subject, expectedSigner, validatorExit, accepted] of [
      ["signed", "NotSigned", "", scriptSigner, 23, false],
      ["signed", "Valid", "CN=Other Signer", scriptSigner, 23, false],
      ["signed", "Valid", `\u00ad${scriptSigner}`, scriptSigner, 23, false],
      ["signed", "Valid", "", "", 23, false],
      ["signed", "Valid", scriptSigner, scriptSigner, 23, true],
      ["signed", "Valid", scriptSigner, scriptSigner, 0, true],
      ["unsigned", "NotSigned", "", "", 24, true],
      ["unsigned", "NotSigned", "", "", 0, true],
    ] as const) {
      const result = runPowerShell(setup + validationInline, {
        VALIDATION_TOOLS: root, PACKAGES_PATH: packages, VALIDATION_PHASE: phase,
        EXPECTED_VERSION: "1.2.3", EXPECTED_COMMIT: commit, SCRIPT_SIGNER: expectedSigner,
        TEST_SIGNATURE_STATUS: signature, TEST_SIGNATURE_SUBJECT: subject, TEST_VALIDATOR_EXIT: validatorExit.toString(),
      });
      assert.equal(result.status, accepted ? validatorExit : 1, `${phase}/${signature}/${subject}: ${result.stderr}`);
      assert.equal(result.stdout.includes("Checked script signature"), phase === "signed");
      const output = result.stdout.replace("Checked script signature", "").trim();
      if (!accepted) {
        assert.equal(output, "");
        assert.match(result.stderr, /Package validation script must have a valid Authenticode signature from the expected signer/);
      } else assert.deepEqual(JSON.parse(output), [path.join(root, "package-inventory.json"), packages, phase, "1.2.3", commit]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const version = "$(V8JsiPackageVersion)";
const validationCall = ".ado/templates/validate-packages.yml@self";

test("V8 packaging stages the tools and validates after any signing", () => {
  const pack = job("V8JsiCreateNugetNew");
  assert.doesNotMatch(pack, continueOnError);
  const steps = listItems(section(pack, 8, "steps"), 8);
  const [packing, nuget, sign, validate] = ["displayName: NuGet Pack", "esrp-codesign-nuget.yml@self",
    "esrp-codesign-binaries.yml@self", validationCall].map(marker => steps.findIndex(step => step.includes(marker)));
  assert.ok(0 <= packing && packing < nuget && nuget < sign && sign < validate);
  const script = steps[packing].match(/^ {10}pwsh: \|\n((?: {12}.*\n)+)/m)![1];
  assert.match(script, /node scripts\/build\.ts .*--pack[\s\S]*if \(\$LASTEXITCODE -ne 0\) \{ throw /);
  assert.match(script, /Get-Content config\.json -Raw.*\.v8jsi_version[\s\S]*IsNullOrWhiteSpace\(\$version\).*throw /);
  assert.match(script, /variable=V8JsiPackageVersion\]\$version/);
  assert.ok(script.includes(String.raw`$toolsPath = "$(Build.StagingDirectory)\validation-tools"`));
  assert.match(script, /Copy-Item -LiteralPath \.ado\/scripts\/validate-packages\.ps1, \.ado\/package-inventory\.json -Destination \$toolsPath/);
  const toolsPath = String.raw`$(Build.StagingDirectory)\validation-tools`;
  const outputs = listItems(section(section(pack, 8, "templateContext"), 10, "outputs"), 10).map(item => fields(item, 12));
  assert.deepEqual(outputs.filter(output => output.artifactName === "validation-tools"),
    [{ output: "pipelineArtifact", targetPath: toolsPath, artifactName: "validation-tools" }]);
  const signed = "${{ if and(eq(parameters.sign, true), eq(parameters.fakeBuild, false)) }}";
  for (const [index, guard, template] of [[nuget, "${{ if eq(parameters.sign, true) }}", "nuget"], [sign, signed, "binaries"]] as const) {
    assert.ok(steps[index].startsWith(`          ${guard}:\n          - template: /.ado/templates/esrp-codesign-${template}.yml@self\n`));
    const signingSteps = read(`.ado/templates/esrp-codesign-${template}.yml`).split("\nsteps:\n")[1];
    assert.match(signingSteps, /^- task: EsrpCodeSigning@\d+$/m);
    assert.doesNotMatch(signingSteps, continueOnError);
  }
  assert.deepEqual(fields(section(steps[sign], 12, "parameters"), 14),
    { displayName: "CodeSign validation tools", folderPath: toolsPath, pattern: "validate-packages.ps1" });
  assert.equal(fields(steps[validate], 10).template, "/" + validationCall);
  const bindings = section(steps[validate], 10, "parameters");
  assert.deepEqual(fields(bindings, 12), { toolsPath, packagesPath: String.raw`$(Build.StagingDirectory)\out\pkg`,
    expectedVersion: version, expectedCommit: "$(Build.SourceVersion)", scriptSigner });
  for (const [guard, phase] of [[signed, "signed"], ["${{ else }}", "unsigned"]]) {
    assert.deepEqual(fields(section(bindings, 12, guard), 14), { phase });
  }
});

test("only V8 feeds and symbols wait for validation of the selected CI artifacts", () => {
  const validation = releaseJob("validate_packages_new");
  assert.doesNotMatch(validation, continueOnError);
  assert.equal(fields(validation, 8).timeoutInMinutes, "30");
  const context = section(validation, 8, "templateContext");
  assert.deepEqual(fields(context, 10), { type: "releaseJob", isProduction: "true" });
  assert.equal(fields(section(validation, 8, "variables"), 10).V8JsiPackageVersion,
    "$[ stageDependencies.gate.evaluate.outputs['gate.v8Version'] ]");
  const artifactPath = (artifact: string) => "$(Pipeline.Workspace)\\" + artifact;
  assert.deepEqual(new Set(listItems(section(context, 10, "inputs"), 10).map(input => fields(input, 12))),
    new Set(["validation-tools", "nuget-v8"].map(artifactName =>
      ({ input: "pipelineArtifact", pipeline: "microsoft.v8-jsi.ci", artifactName, targetPath: artifactPath(artifactName) }))));
  const steps = listItems(section(validation, 8, "steps"), 8);
  assert.deepEqual(steps.map(step => fields(step, 10)), [{ template: validationCall }]);
  assert.deepEqual(fields(section(steps[0], 10, "parameters"), 12), { phase: "signed", toolsPath: artifactPath("validation-tools"),
    packagesPath: artifactPath("nuget-v8"), expectedVersion: version, scriptSigner,
    expectedCommit: "$(resources.pipeline.microsoft.v8-jsi.ci.sourceCommit)" });
  assert.doesNotMatch(validation, /checkout:|serviceConnection|connectedService|credentials|endpoint/i);
  const dependentJobs = ["ms_react_native_nuget_job_new", "office_nuget_job_new", "publish_symbols_job_new"];
  for (const name of dependentJobs) {
    assert.match(releaseJob(name), /^        dependsOn: validate_packages_new$/m, name);
    assert.match(releaseJob(name), /^        condition: succeeded\(\)$/m, name);
  }
  assert.equal(release.match(/\bvalidate_packages_new\b/g)?.length, 1 + dependentJobs.length,
    "Only the job definition and the three V8 dependencies may reference validate_packages_new");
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
    assert.doesNotMatch(body, /nuget\.org|EsrpRelease|nuget-libnode/);
  }
  const publicJobs = release.split(/\n      - job: /).slice(1).filter(body => /nuget\.org|EsrpRelease@/.test(body));
  assert.equal(publicJobs.length, 1);
  assert.match(publicJobs[0], /Contents: 'Microsoft\.JavaScript\.LibNode\.\*\.nupkg'/);
  assert.doesNotMatch(publicJobs[0], /ReactNative\.V8Jsi\.Windows|nuget-legacy/);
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

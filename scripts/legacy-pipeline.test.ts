// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { globSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const jobs = read(".ado/build-template.yml");
const job = (name: string) => jobs.split(`- job: ${name}\n`)[1]?.split(/\n\s*- job:/)[0] ?? "";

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
const runPowerShell = (script: string, env = {}) => spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script],
  { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env } });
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

test("release gate rejects non-main and unresolved branches", () => {
  const publish = release.split("    - stage: publish_nugets\n")[1]?.split("\n    - stage: ")[0] ?? "";
  assert.match(publish, /^      dependsOn: gate$/m);
  assert.match(publish, /^      condition: and\(succeeded\(\), eq\(dependencies\.gate\.outputs\['evaluate\.gate\.shouldRelease'\], 'True'\)\)$/m);
  const gate = release.match(/- pwsh: \|\n([\s\S]*?)\n          name: gate/)![1];
  // Exercise resolved, non-main, missing, and unresolved resource branches against the real gate script.
  for (const branch of ["refs/heads/main", "refs/heads/legacy/test", "", "$(resources.pipeline.microsoft.v8-jsi.ci.sourceBranch)"]) {
    const result = runPowerShell(gate, { CI_SOURCE_BRANCH: branch, CI_RUN_NAME: "123 - 0.79.44", BUILD_BUILDNUMBER: "v8jsi_release_0.0.1" });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`variable=shouldRelease;isOutput=true]${branch === "refs/heads/main" ? "True" : "False"}`));
    if (branch === "refs/heads/main") assert.match(result.stdout, /variable=version;isOutput=true\]0\.79\.44\b/);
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
    "$[ stageDependencies.gate.evaluate.outputs['gate.version'] ]");
  const artifactPath = (artifact: string) => "$(Pipeline.Workspace)\\" + artifact;
  assert.deepEqual(new Set(listItems(section(context, 10, "inputs"), 10).map(input => fields(input, 12))),
    new Set(["validation-tools", "published-packages-new"].map(artifactName =>
      ({ input: "pipelineArtifact", pipeline: "microsoft.v8-jsi.ci", artifactName, targetPath: artifactPath(artifactName) }))));
  const steps = listItems(section(validation, 8, "steps"), 8);
  assert.deepEqual(steps.map(step => fields(step, 10)), [{ template: validationCall }]);
  assert.deepEqual(fields(section(steps[0], 10, "parameters"), 12), { phase: "signed", toolsPath: artifactPath("validation-tools"),
    packagesPath: artifactPath("published-packages-new"), expectedVersion: version, scriptSigner,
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

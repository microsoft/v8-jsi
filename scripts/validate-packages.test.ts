// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { repoRoot } from "./build-common.ts";

const script = path.join(repoRoot, ".ado/scripts/validate-packages.ps1");
const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const runPowerShell = (...args: string[]) => {
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", ...args],
  { encoding: "utf8", timeout: 90_000, env: { ...process.env, TF_BUILD: "True" } });
  assert.ifError(result.error);
  return result;
};
const pwsh = (command: string) => {
  const result = runPowerShell("-Command", `$ErrorActionPreference = 'Stop'; . ${quote(script)}; ${command}`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
};

const version = "1.2.3";
const commit = "a".repeat(40);
const policy = {
  signers: { authenticode: "CN=Test", nuget: "CN=Test" },
  metadata: {
    authors: "Test", license: "MIT", licenseType: "expression", licenseUrl: "https://example.test/MIT",
    projectUrl: "https://example.test", repositoryUrl: "https://example.test/source",
    copyright: "© Test", requireLicenseAcceptance: "false",
  },
  rootFiles: ["LICENSE"],
  packages: [
    { id: "Meta", binaries: [], dependencyGroups: ["native0.0"], dependencies: ["Runtime"] },
    { id: "Runtime", binaries: ["bin/payload.dat", "bin/second.exe"], dependencyGroups: [".NETStandard2.0"], dependencies: [] },
  ],
};
const metadata = [
  ["version", version], ["authors", "Test"], ["license", "MIT", ' type="expression"'],
  ["licenseUrl", "https://example.test/MIT"], ["projectUrl", "https://example.test"],
  ["copyright", "© Test"], ["requireLicenseAcceptance", "false"],
] as const;
const nuspec = (id: string, deps = "") => `<package xmlns="urn:nuspec"><metadata><id>${id}</id>${
  metadata.map(([key, value, attrs]) => `<${key}${attrs ?? ""}>${value}</${key}>`).join("")
}<repository url="${policy.metadata.repositoryUrl}" commit="${commit}"/>${deps}</metadata></package>`;
const dependency = `<dependency id="Runtime" version="[${version}]"/>`;
const groups = `<dependencies><group targetFramework="native0.0">${dependency}</group></dependencies>`;
const runtimeGroups = '<dependencies><group targetFramework=".NETStandard2.0"></group></dependencies>';
const pe = Buffer.alloc(68);
pe.write("MZ");
pe.writeUInt32LE(64, 60);
pe.write("PE\0\0", 64);
const peBytes = pe.toString("base64");
const license = Buffer.from("MIT").toString("base64");
const composed = "CAF\u00c9.txt", decomposed = "CAFE\u0301.txt";
const base = {
  policy, phase: "unsigned", version, commit, imports: "  Summary\n    ucrtbase.dll",
  meta: nuspec("Meta", groups), runtime: nuspec("Runtime", runtimeGroups),
  extra: "", runtimeName: `Runtime.${version}.nupkg`, duplicate: false,
  rootName: "LICENSE", rootBytes: license, extraEntry: "",
  entries: { "bin/payload.dat": peBytes, "bin/second.exe": peBytes, "bin/text.dll": license } as Record<string, string>,
  tool: "", nuget: "", signature: "",
};
type Fixture = typeof base;
type Row = [name: string, change: (f: Fixture) => void, code: number, message: RegExp];
const metaChange = (from: string, to: string) => (f: Fixture) => { f.meta = f.meta.replace(from, to); };
const unknownKey = (object: (f: Fixture) => object) => (f: Fixture) => { Object.assign(object(f), { extra: true }); };
// Each generated row changes one input so its diagnostic can only come from the named check.
const rows: Row[] = [
  ["unsigned packages and exact-range dependencies pass", () => {}, 0, /signatures not checked[\s\S]*2 packages, 2 PEs/],
  ["invalid phase", f => { f.phase = "other"; }, 2, /Phase must be/],
  ["empty version", f => { f.version = ""; }, 2, /ExpectedVersion/],
  ["unexpanded macro version", f => { f.version = "$(Version)"; }, 2, /ExpectedVersion/],
  ["unexpanded runtime expression version", f => { f.version = "$[Version]"; }, 2, /ExpectedVersion/],
  ["malformed SemVer", f => { f.version = "1.02.3-01"; }, 2, /ExpectedVersion/],
  ["short commit", f => { f.commit = "abcd"; }, 2, /ExpectedCommit/],
  ["unknown inventory root key", unknownKey(f => f.policy), 2, /Unknown inventory key inventory.extra/],
  ["unknown signer key", unknownKey(f => f.policy.signers), 2, /Unknown inventory key signers.extra/],
  ["unknown metadata key", unknownKey(f => f.policy.metadata), 2, /Unknown inventory key metadata.extra/],
  ["unknown package key", unknownKey(f => f.policy.packages[0]), 2, /Unknown inventory key package.extra/],
  ["missing binaries list", f => { Reflect.deleteProperty(f.policy.packages[0], "binaries"); }, 2, /Missing inventory key package.binaries/],
  ["missing dependency groups list", f => { Reflect.deleteProperty(f.policy.packages[0], "dependencyGroups"); }, 2,
    /Missing inventory key package.dependencyGroups/],
  ["missing dependencies list", f => { Reflect.deleteProperty(f.policy.packages[1], "dependencies"); }, 2,
    /Missing inventory key package.dependencies/],
  ["inventory dependencies require groups", f => { f.policy.packages[0].dependencyGroups = []; }, 2,
    /declares dependencies without dependency groups/],
  ["inventory dependencies must name a declared package", f => { f.policy.packages[0].dependencies = ["Other"]; }, 2,
    /Undeclared inventory dependency: Other/],
  ["inventory package cannot depend on itself", f => { f.policy.packages[0].dependencies = ["meta"]; }, 2,
    /Inventory package Meta depends on itself/],
  ["empty package inventory", f => { f.policy.packages = []; }, 2, /packages must be a nonempty array/],
  ["undeclared package", f => { f.extra = "Other.nupkg"; }, 1, /Undeclared package.*Other/],
  ["missing package", f => { f.runtimeName = ""; }, 1, /Expected exactly one Runtime.*found 0/],
  ["duplicate package", f => { f.duplicate = true; }, 1, /Expected exactly one Runtime.*found 2/],
  ["wrong package filename version", f => { f.runtimeName = "Runtime.1.2.4.nupkg"; }, 1, /wrong version.*Runtime.1.2.4/],
  ["package filename must match exactly", f => { f.runtimeName = `Runtime\u200d.${version}.nupkg`; }, 1,
    /Undeclared package.*Runtime\u200d[\s\S]*Expected exactly one Runtime.*found 0/],
  ["wrong nuspec id", metaChange("<id>Meta</id>", "<id>Other</id>"), 1, /Nuspec id mismatch/],
  ...metadata.map(([key, value, attrs]): Row => [`wrong nuspec ${key}`,
    metaChange(`<${key}${attrs ?? ""}>${value}`, `<${key}${attrs ?? ""}>other`), 1, new RegExp(`Nuspec ${key} mismatch`)]),
  ["wrong license type", metaChange('type="expression"', 'type="file"'), 1, /Nuspec license@type mismatch/],
  ["wrong repository URL", metaChange(policy.metadata.repositoryUrl, "https://other.test"), 1, /Nuspec repository@url mismatch/],
  ["wrong repository commit", metaChange(commit, "b".repeat(40)), 1, /Nuspec repository@commit mismatch/],
  ["missing root file", f => { f.rootName = ""; }, 1, /nonempty root file named LICENSE/],
  ["wrong root file case", f => { f.rootName = "license"; }, 1, /LICENSE \(exact case\)/],
  ["root filename with a soft hyphen does not match", f => { f.rootName = "LICENSE\u00ad"; }, 1, /nonempty root file named LICENSE/],
  ...["LICENSE", "license"].map((name): Row =>
    [`duplicate root ZIP entry ${name}`, f => { f.extraEntry = name; }, 1, new RegExp(`Duplicate ZIP entry: ${name}`)]),
  ["duplicate non-root ZIP entry", f => { f.extraEntry = "bin/text.dll"; }, 1, /Duplicate ZIP entry: bin\/text\.dll/],
  ["decomposed root filename does not match the composed name", f => { f.policy.rootFiles = [composed]; f.rootName = decomposed; },
    1, /Expected one nonempty root file named CAFÉ\.txt/],
  ["composed root filename passes alongside a decomposed name", f => {
    f.policy.rootFiles = [composed]; f.rootName = composed; f.extraEntry = decomposed;
  }, 0, /PASS/],
  ["empty root file", f => { f.rootBytes = ""; }, 1, /nonempty root file named LICENSE/],
  ["wrong dependency group", metaChange("native0.0", "Other"), 1, /Expected one dependency group native0.0/],
  ["extra dependency group", metaChange("</dependencies>", '<group targetFramework="Other"/></dependencies>'), 1,
    /Unexpected nuspec dependency group count/],
  ["missing dependency group", metaChange(groups, "<dependencies/>"), 1, /Expected one dependency group native0.0/],
  ["no declared groups and no nuspec dependencies pass", f => {
    f.policy.packages[1].dependencyGroups = [];
    f.runtime = nuspec("Runtime");
  }, 0, /PASS/],
  ["group present when none are declared", f => { f.policy.packages[1].dependencyGroups = []; }, 1,
    /Unexpected nuspec dependency group count/],
  ["extra dependency in meta package", metaChange("</group>", `<dependency id="Meta" version="${version}"/></group>`), 1,
    /Meta.*Unexpected dependency count/],
  ["extra dependency in runtime package", f => { f.runtime = f.runtime.replace("</group>", `${dependency}</group>`); }, 1,
    /Runtime.*Unexpected dependency count/],
  ["wrong dependency id", metaChange('id="Runtime"', 'id="Other"'), 1, /Expected dependency id Runtime/],
  ["wrong dependency version", metaChange(`[${version}]`, "[1.2.4]"), 1, /Dependency version mismatch/],
  ["bare dependency version passes", metaChange(`[${version}]`, version), 0, /PASS/],
  ["unexpected PE payload", f => { f.entries["bin/extra.dat"] = peBytes; }, 1, /Unexpected PE: bin\/extra.dat/],
  ["extra PE with a soft hyphen is unexpected", f => { f.entries["bin/payload\u00ad.dat"] = peBytes; }, 1,
    /Unexpected PE: bin\/payload\u00ad\.dat/],
  ["decomposed PE filename is unexpected even when the composed name is present", f => {
    f.policy.packages[1].binaries.push(`bin/${composed}`);
    f.entries[`bin/${composed}`] = f.entries[`bin/${decomposed}`] = peBytes;
  }, 1, /Unexpected PE: bin\/CAFE\u0301\.txt/],
  ["wrong PE path case", f => { delete f.entries["bin/payload.dat"]; f.entries["bin/Payload.dat"] = peBytes; }, 1,
    /Unexpected PE: bin\/Payload.dat[\s\S]*Missing PE: bin\/payload.dat/],
  ["recognizes a PE signature inside the DOS header", f => {
    const compact = Buffer.from(pe);
    compact.write("PE\0\0", 8);
    compact.writeUInt32LE(8, 60);
    f.entries["bin/payload.dat"] = compact.toString("base64");
  }, 0, /2 PEs/],
  ["missing PE header at e_lfanew", f => { f.entries["bin/payload.dat"] = Buffer.from(peBytes, "base64").fill(0, 64).toString("base64"); }, 1, /Missing PE: bin\/payload.dat/],
  ...["../outside.dll", "/outside.dll", "C:/outside.dll"].map((entry): Row =>
    [`rejects ZIP entry ${entry}`, f => { f.entries[entry] = peBytes; }, 1, /Invalid ZIP entry path/]),
  ["shared runtime import", f => { f.imports += "\n    vcruntime140.dll"; }, 1, /Hybrid CRT forbids vcruntime140.dll/],
  ["delay-loaded shared C++ import", f => { f.imports += "\n  Image has the following delay load dependencies:\n    msvcp140.dll"; }, 1, /Hybrid CRT forbids msvcp140.dll/],
  ["missing UCRT import", f => { f.imports = "    kernel32.dll"; }, 1, /Hybrid CRT requires a UCRT import/],
  ["collects failures across independent checks", f => { f.rootBytes = ""; f.imports = "    kernel32.dll"; },
    1, /root file.*LICENSE[\s\S]*Hybrid CRT requires a UCRT import[\s\S]*4 failures/],
  ["signed phase rejects unsigned PEs", f => { f.phase = "signed"; }, 1, /bin\/payload.dat: Authenticode status (?:NotSigned|UnknownError)/],
  ["missing dumpbin", f => { f.tool = "missing dumpbin"; }, 2, /dumpbin.exe not found/],
  ["missing dotnet", f => { f.phase = "signed"; f.tool = "missing dotnet"; }, 2, /dotnet.exe not found/],
  ["failing dumpbin exits with a tool error", f => { f.tool = "exit"; }, 2, /exit 23\): tool error/],
  ["failing NuGet verification uses its exit code", f => { f.phase = "signed"; f.nuget = "failed"; }, 1, /NuGet verify failed.*NU3004/],
  ["successful NuGet verification reports NU3018 as a warning", f => { f.phase = "signed"; f.nuget = "warning"; }, 1,
    /##vso\[task.logissue type=warning\].*NU3018[\s\S]*4 failures, 2 warnings/],
  ["signed phase rejects a missing NuGet signature entry", f => { f.phase = "signed"; }, 1,
    /Meta.*Missing NuGet signature entry/],
  ["signed phase rejects an invalid NuGet signature entry", f => { f.phase = "signed"; f.signature = "invalid"; }, 1,
    /Meta.*Invalid NuGet signature entry/],
  ["signed phase rejects a different NuGet signer", f => { f.phase = "signed"; f.signature = "mismatch"; }, 1,
    /Meta.*NuGet signer mismatch/],
];

test("package validation applies each check independently and cleans up", async t => {
  const temp = mkdtempSync(path.join(tmpdir(), "package-validation-test-"));
  try {
    const fixtures = rows.map(([, change]) => { const f = structuredClone(base); change(f); return f; });
    const data = path.join(temp, "fixtures.json");
    writeFileSync(data, JSON.stringify(fixtures));
    const result = JSON.parse(pwsh(`
      $env:NUGET_CERT_REVOCATION_MODE = 'original'
      $env:DOTNET_NOLOGO = 'original'
      Remove-Item Env:DOTNET_CLI_TELEMETRY_OPTOUT -ErrorAction SilentlyContinue
      function Find-Dumpbin { if ($f.tool -ne 'missing dumpbin') { 'dumpbin' } }
      function Find-Dotnet { if ($f.tool -ne 'missing dotnet') { 'dotnet' } }
      $nativeTool = (Get-Command Invoke-Tool).ScriptBlock
      function Invoke-Tool($Exe, $Arguments, [switch] $AllowFailure) {
        if ($Exe -eq 'dumpbin') {
          if ($Arguments[0] -ne '/DEPENDENTS' -or -not (Test-Path -LiteralPath $Arguments[1])) { throw 'Bad dumpbin arguments' }
          if ([IO.Path]::GetDirectoryName($Arguments[1]) -notlike "$env:AGENT_TEMPDIRECTORY*") { throw 'Wrong extraction directory' }
          if ($f.tool -eq 'exit') { return & $nativeTool ${quote(process.execPath)} @('-e', ${quote('console.error("tool error"); process.exit(23)')}) }
          return @{ ExitCode = 0; Output = $f.imports }
        }
        if (-not $AllowFailure -or ($Arguments[0..2] -join ' ') -ne 'nuget verify --all' -or
            -not (Test-Path -LiteralPath $Arguments[3]) -or $Arguments[4] -cne '--configfile' -or
            [IO.Path]::GetDirectoryName($Arguments[5]) -notlike "$env:AGENT_TEMPDIRECTORY*" -or
            (Get-Content -LiteralPath $Arguments[5] -Raw) -cne '<configuration><packageSources><clear /></packageSources></configuration>' -or
            $env:NUGET_CERT_REVOCATION_MODE -cne 'offline' -or $env:DOTNET_NOLOGO -cne '1' -or
            $env:DOTNET_CLI_TELEMETRY_OPTOUT -cne '1') { throw 'Bad NuGet invocation or environment' }
        if ($f.nuget -eq 'warning') { return @{ ExitCode = 0; Output = 'warning NU3018' } }
        if ($f.nuget -eq 'failed') { return @{ ExitCode = 1; Output = 'error NU3004' } }
        @{ ExitCode = 0; Output = '' }
      }
      function New-Package($File, $Id, $Nuspec, $Entries) {
        $zip = [IO.Compression.ZipFile]::Open($File, 'Create')
        try {
          $Entries["$Id.nuspec"] = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Nuspec))
          if ($f.rootName) { $Entries[$f.rootName] = $f.rootBytes }
          foreach ($entry in $Entries.GetEnumerator()) {
            $stream = $zip.CreateEntry($entry.Key).Open()
            try { $stream.Write([Convert]::FromBase64String($entry.Value)) } finally { $stream.Dispose() }
          }
          if ($f.extraEntry) { [void]$zip.CreateEntry($f.extraEntry) }
        } finally { $zip.Dispose() }
      }
      $i = 0
      $results = foreach ($f in (Get-Content -LiteralPath ${quote(data)} -Raw | ConvertFrom-Json -AsHashtable)) {
        $root = Join-Path ${quote(temp)} (++$i)
        $packages = [IO.Directory]::CreateDirectory((Join-Path $root 'packages')).FullName
        $env:AGENT_TEMPDIRECTORY = [IO.Directory]::CreateDirectory((Join-Path $root 'temp')).FullName
        $inventory = Join-Path $root 'inventory.json'
        $f.policy | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $inventory -Encoding utf8
        $metaEntries = @{}
        if ($f.signature -eq 'invalid') { $metaEntries['.signature.p7s'] = '${license}' }
        if ($f.signature -eq 'mismatch') {
          $key = [Security.Cryptography.RSA]::Create(2048)
          $cert = $null
          try {
            $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
              'CN=Other Test Signer', $key, [Security.Cryptography.HashAlgorithmName]::SHA256,
              [Security.Cryptography.RSASignaturePadding]::Pkcs1)
            $now = [DateTimeOffset]::UtcNow
            $cert = $request.CreateSelfSigned($now.AddMinutes(-1), $now.AddMinutes(1))
            $content = [Security.Cryptography.Pkcs.ContentInfo]::new([byte[]]@(1))
            $cms = [Security.Cryptography.Pkcs.SignedCms]::new($content)
            $cms.ComputeSignature([Security.Cryptography.Pkcs.CmsSigner]::new($cert))
            $metaEntries['.signature.p7s'] = [Convert]::ToBase64String($cms.Encode())
          } finally {
            if ($cert) { $cert.Dispose() }
            $key.Dispose()
          }
        }
        New-Package (Join-Path $packages 'Meta.${version}.nupkg') Meta $f.meta $metaEntries
        if ($f.runtimeName) {
          $file = Join-Path $packages $f.runtimeName
          New-Package $file Runtime $f.runtime $f.entries
          if ($f.duplicate) {
            $sub = [IO.Directory]::CreateDirectory((Join-Path $packages 'sub'))
            Copy-Item -LiteralPath $file -Destination $sub.FullName
          }
        }
        if ($f.extra) { New-Package (Join-Path $packages $f.extra) Extra $f.meta @{} }
        $records = @(Invoke-PackageValidation $inventory $packages $f.phase $f.version $f.commit 6>&1)
        $clean = -not (Get-ChildItem -LiteralPath $env:AGENT_TEMPDIRECTORY -Force) -and
          -not (Test-Path -LiteralPath (Join-Path $root 'outside.dll'))
        $restored = $env:NUGET_CERT_REVOCATION_MODE -ceq 'original' -and
          $env:DOTNET_NOLOGO -ceq 'original' -and -not (Test-Path Env:DOTNET_CLI_TELEMETRY_OPTOUT)
        @{ code = $records[-1]; output = ($records | Select-Object -SkipLast 1) -join "\`n"; clean = $clean; restored = $restored }
      }
      ConvertTo-Json -InputObject @($results) -Compress
    `));
    assert.equal(result.length, rows.length);
    for (const [i, [name, , code, message]] of rows.entries()) {
      await t.test(name, () => {
        const actual = result[i];
        assert.equal(actual.code, code, actual.output);
        assert.match(actual.output, message);
        if (code) assert.match(actual.output, /##vso\[task.logissue type=error\]/);
        const inventoryLines = actual.output.split("\n").filter((line: string) => line.startsWith("Inventory file:"));
        assert.deepEqual(inventoryLines, code === 1 ? [`Inventory file: ${path.join(temp, String(i + 1), "inventory.json")}`] : []);
        assert.equal(actual.clean, true);
        assert.equal(actual.restored, true);
      });
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("Find-Dotnet prefers PATH and falls back to Program Files", () => {
  const temp = mkdtempSync(path.join(tmpdir(), "find-dotnet-"));
  try {
    const result = JSON.parse(pwsh(`
      $env:ProgramFiles = ${quote(temp)}
      $fallback = Join-Path $env:ProgramFiles 'dotnet/dotnet.exe'
      $onPath = Join-Path $env:ProgramFiles 'dotnet.exe'
      [void][IO.Directory]::CreateDirectory((Split-Path $fallback))
      [IO.File]::WriteAllText($fallback, '')
      [IO.File]::WriteAllText($onPath, '')
      $env:PATH = $env:ProgramFiles
      $first = Find-Dotnet
      $env:PATH = ''
      ConvertTo-Json -InputObject @($first, (Find-Dotnet))
    `));
    assert.deepEqual(result.map((file: string) => path.normalize(file)),
      [path.join(temp, "dotnet.exe"), path.join(temp, "dotnet/dotnet.exe")]);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("the CLI reports usage errors with exit 2", () => {
  // Invalid and incomplete arguments exercise errors before validation starts.
  for (const [args, message] of [
    [[], /Missing argument: -Inventory/],
    [["-Phase"], /Invalid or incomplete argument: -Phase/],
    [["-Unknown", "value"], /Invalid or incomplete argument: -Unknown/],
  ] as const) {
    const result = runPowerShell("-File", script, ...args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, message);
  }
});

test("validator script is ASCII", () => {
  assert.ok(readFileSync(script).every(byte => byte < 128));
});

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { repoRoot, dumpbinExportNames } from "./build-common.ts";
import { tmpdir } from "node:os";
import { aggregateLegacy, expectedLegacyFiles, checkLegacyFileList, legacyCells,
  legacyPayloadFiles, checkLegacyPdbIdentity, checkLegacyDllIdentity, packLegacy, legacyVersionDetails } from "./legacy-package.ts";

const cells = ["Debug/x86", "Debug/x64", "Debug/arm64", "Release/x86", "Release/x64", "Release/arm64"];
function fixture(action: (root: string, inputs: string[]) => void): void {
  const root = fs.mkdtempSync(path.join(tmpdir(), "legacy-package-"));
  try {
    const inputs = cells.map((cell, index) => {
      const dir = path.join(root, String(index));
      for (const file of expectedLegacyFiles([cell])) {
        const dest = path.join(dir, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file);
      }
      return dir;
    });
    action(root, inputs);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("six staged cells merge common files without changing bytes", () => fixture((root, inputs) => {
  const output = path.join(root, "merged");
  aggregateLegacy(inputs, output);
  for (const file of expectedLegacyFiles(cells)) assert.equal(fs.readFileSync(path.join(output, file), "utf8"), file);
  assert.equal(legacyCells(expectedLegacyFiles(cells), false).length, 6);
}));

test("aggregation rejects missing and duplicate cells before writing", () => fixture((root, inputs) => {
  const output = path.join(root, "merged");
  assert.throws(() => aggregateLegacy(inputs.slice(1), output), /six cells/);
  assert.throws(() => aggregateLegacy([...inputs, inputs[0]], output), /Duplicate/);
  assert.equal(fs.existsSync(output), false);
}));

test("aggregation rejects conflicting headers and unexpected payloads", () => fixture((root, inputs) => {
  const common = "build/native/include/V8JsiRuntime.h";
  fs.writeFileSync(path.join(inputs[1], common), "different");
  assert.throws(() => aggregateLegacy(inputs, path.join(root, "merged")), /Conflicting/);
  fs.writeFileSync(path.join(inputs[1], common), common);
  fs.writeFileSync(path.join(inputs[0], "unexpected.txt"), "");
  assert.throws(() => aggregateLegacy(inputs, path.join(root, "merged")), /file list mismatch/);
}));

test("package rejects forbidden payloads rather than silently excluding them", () => {
  // Each payload has a different accidental producer in the build pipeline.
  for (const file of ["probe.dll", "v8jsi.dll.pdb", "args.gn", "v8jsi2.dll", "WinRT.dll", "UWP.dll", "sandbox.dll"]) {
    assert.throws(() => legacyCells([...expectedLegacyFiles(cells), file], false), /forbidden/);
    assert.throws(() => checkLegacyFileList(legacyPayloadFiles([...expectedLegacyFiles(cells), file]), expectedLegacyFiles(cells)), /mismatch/);
  }
});
test("a diagnostic package accepts one complete cell but production requires six", () => {
  const files = ["lib/win32/Release/x64/v8jsi.dll", "lib/win32/Release/x64/v8jsi.dll.lib"];
  assert.deepEqual(legacyCells(files, true), ["Release/x64"]);
  assert.throws(() => legacyCells(files, false), /six cells/);
  assert.throws(() => legacyCells(files.slice(0, 1), true), /Incomplete/);
});

test("package cells reject unexpected contents", () => {
  assert.throws(() => legacyCells([...expectedLegacyFiles(cells), "lib/win32/Release/x64/other.dll"], true), /Incomplete legacy cell/);
});

test("symbol pairing requires matching GUID and age", () => {
  const headers = "Format: RSDS, {AABB-CCDD}, 1, v8jsi.dll.pdb";
  checkLegacyPdbIdentity(headers, "GUID: {aabb-ccdd}\nAge: 1");
  for (const summary of ["GUID: {AABB-CCDD}\nAge: 2", "GUID: {FFFF-CCDD}\nAge: 1", ""]) {
    assert.throws(() => checkLegacyPdbIdentity(headers, summary), /identity mismatch/);
  }
});

function resourceDll(root: string, name: string, version: string, exports: string[] = []): string {
  const vswhere = path.join(process.env["ProgramFiles(x86)"]!, "Microsoft Visual Studio/Installer/vswhere.exe");
  const vs = execFileSync(vswhere, ["-latest", "-prerelease", "-products", "*", "-property", "installationPath"], { encoding: "utf8" }).trim();
  const config = path.join(root, name + ".json");
  fs.writeFileSync(config, JSON.stringify({ version }));
  execFileSync(process.execPath, [path.join(repoRoot, "src/generate_version_rc.ts"),
    "--config", config, "--output", path.join(root, name + ".rc")]);
  if (exports.length) {
    // All exports share one unused stub; packaging checks names, not engine behavior.
    fs.writeFileSync(path.join(root, name + ".c"), "void fixture_stub(void) {}\n");
    fs.writeFileSync(path.join(root, name + ".def"),
      "EXPORTS\n" + exports.map(symbol => `${symbol}=fixture_stub`).join("\n"));
  }
  const compile = exports.length ? `cl /nologo /c /GS- /Zl ${name}.c && ` : "";
  const result = spawnSync(process.env.ComSpec!, ["/c", `call "${vs}\\VC\\Auxiliary\\Build\\vcvarsall.bat" x64 && ${compile}rc /nologo ${name}.rc && link /nologo /dll /noentry /out:${name}.dll ${name}.res${exports.length ? ` ${name}.obj /def:${name}.def` : ""}`], { cwd: root, encoding: "utf8", windowsVerbatimArguments: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return path.join(root, name + ".dll");
}

test("CI version resources compile and preserve the package commit identity", () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "legacy-version-"));
  try {
    const dll = resourceDll(root, "ci", "0.79.70-g344c6be7");
    checkLegacyDllIdentity(dll, "0.79.70-g344c6be7");
    assert.throws(() => checkLegacyDllIdentity(dll, "0.79.70-g8c3c4ccc"), /resource mismatch/);
    assert.throws(() => checkLegacyDllIdentity(dll, "0.79.71-g344c6be7"), /resource mismatch/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("packing checks every cell version against the package version before invoking NuGet", () => fixture((root, inputs) => {
  const stage = path.join(root, "merged");
  aggregateLegacy(inputs, stage);
  const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.json"), "utf8")).version;
  // Resource-only DLLs exercise real FileVersion reads without engine binaries.
  const current = resourceDll(root, "current", version);
  const stale = resourceDll(root, "stale", "0.0.0");
  checkLegacyDllIdentity(current, version);
  for (const cell of cells) fs.copyFileSync(current, path.join(stage, "lib/win32", cell, "v8jsi.dll"));
  fs.copyFileSync(stale, path.join(stage, "lib/win32/Debug/arm64/v8jsi.dll"));
  const output = path.join(root, "pkg");
  assert.throws(() => packLegacy(stage, output, false), /Legacy cell Debug\/arm64: Legacy version resource mismatch/);
  assert.equal(fs.existsSync(output), false);
}));

function packageFixture(action: (root: string, stage: string) => void): void {
  fixture((root, inputs) => {
    const stage = inputs[cells.indexOf("Release/x64")];
    const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.json"), "utf8")).version;
    const exports = JSON.parse(fs.readFileSync(path.join(repoRoot, "src/legacy/exports.json"), "utf8"));
    const dll = resourceDll(root, "pack", version, [...exports.common, ...exports.platforms.x64]);
    assert.deepEqual(dumpbinExportNames(dll).sort(), [...exports.common, ...exports.platforms.x64].sort());
    fs.copyFileSync(dll, path.join(stage, "lib/win32/Release/x64/v8jsi.dll"));
    const sources = JSON.parse(fs.readFileSync(path.join(repoRoot, "src/legacy/sources.json"), "utf8"));
    for (const file of sources.files) {
      if (file.packagePath) fs.copyFileSync(path.join(repoRoot, file.path), path.join(stage, file.packagePath));
    }
    fs.copyFileSync(path.join(repoRoot, "ReactNative.V8Jsi.Windows.targets"),
      path.join(stage, "build/native/ReactNative.V8Jsi.Windows.targets"));
    fs.copyFileSync(path.join(repoRoot, "LICENSE"), path.join(stage, "LICENSE"));
    fs.copyFileSync(path.join(repoRoot, "scripts/nuget-legacy/NOTICE.txt"), path.join(stage, "NOTICE.txt"));
    action(root, stage);
  });
}

test("packing accepts adapted contract hashes and rejects drift in adapted and unchanged files", () => packageFixture((root, stage) => {
  const sources = JSON.parse(fs.readFileSync(path.join(repoRoot, "src/legacy/sources.json"), "utf8"));
  const adapted = sources.files.find((file: { packagePath?: string; outputSha256?: string; sha256: string }) =>
    file.packagePath && file.outputSha256 && file.outputSha256 !== file.sha256);
  const unchanged = sources.files.find((file: { packagePath?: string; outputSha256?: string }) =>
    file.packagePath && !file.outputSha256);
  assert.ok(adapted);
  assert.ok(unchanged);
  packLegacy(stage, path.join(root, "valid"), true);
  // Both hash forms must reject drift before an archive is created.
  for (const file of [adapted, unchanged]) {
    const staged = path.join(stage, file.packagePath);
    fs.appendFileSync(staged, "\ndrift");
    const output = path.join(root, "drift");
    assert.throws(() => packLegacy(stage, output, true),
      { message: `Staged contract drift: ${file.packagePath}` });
    assert.equal(fs.existsSync(output), false);
    fs.copyFileSync(path.join(repoRoot, file.path), staged);
  }
}));

test("packing rejects a stale legal entry in the actual NuGet archive", () => packageFixture((root, stage) => {
  const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.json"), "utf8")).version;
  packLegacy(stage, path.join(root, "valid"), true);
  fs.writeFileSync(path.join(stage, "NOTICE.txt"), "stale notice");
  assert.throws(() => packLegacy(stage, path.join(root, "invalid"), true), /Missing, duplicate, or stale NOTICE\.txt/);
  assert.ok(fs.existsSync(path.join(root, "invalid", `ReactNative.V8Jsi.Windows.${version}.nupkg`)));
}));

test("aggregation requires an explicit output directory", () => {
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts/legacy-build.ts"), "--aggregate", "missing-cell"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--aggregate requires an explicit --output/);
});

test("package version details follow the vendored V8 major and minor", () => {
  assert.equal(legacyVersionDetails("#define V8_MAJOR_VERSION 15\r\n#define V8_MINOR_VERSION 2\r\n"), "V8 15.2");
  for (const header of ["", "#define V8_MAJOR_VERSION 15\n", "#define V8_MAJOR_VERSION invalid\n#define V8_MINOR_VERSION 2\n"]) {
    assert.throws(() => legacyVersionDetails(header), /Missing V8_/);
  }
});

test("legacy legal payload is root LICENSE and NOTICE with unchanged consumer metadata", () => fixture((root, inputs) => {
  const expected = expectedLegacyFiles(cells);
  assert.ok(expected.includes("LICENSE"));
  assert.ok(expected.includes("NOTICE.txt"));
  assert.equal(expected.filter(file => /^license\//i.test(file)).length, 0);
  assert.ok(!expected.some(file => /(?:^|\/)LICENSE\.v8\.md$/i.test(file)));
  assert.deepEqual(fs.readFileSync(path.join(repoRoot, "LICENSE.v8.md")),
    fs.readFileSync(path.join(repoRoot, "deps/nodejs/deps/v8/LICENSE")));
  for (const input of inputs) {
    fs.copyFileSync(path.join(repoRoot, "LICENSE"), path.join(input, "LICENSE"));
    fs.copyFileSync(path.join(repoRoot, "scripts/nuget-legacy/NOTICE.txt"), path.join(input, "NOTICE.txt"));
  }
  const output = path.join(root, "legal");
  aggregateLegacy(inputs, output);
  assert.deepEqual(fs.readFileSync(path.join(output, "LICENSE")), fs.readFileSync(path.join(repoRoot, "LICENSE")));
  const notice = fs.readFileSync(path.join(output, "NOTICE.txt"), "utf8");
  assert.equal(notice, fs.readFileSync(path.join(repoRoot, "scripts/nuget-legacy/NOTICE.txt"), "utf8"));
  assert.match(notice, /Component: Dragonbox\n/);
  assert.equal(fs.statSync(path.join(output, "LICENSE")).isDirectory(), false);
  const nuspec = fs.readFileSync(path.join(repoRoot, "ReactNative.V8Jsi.Windows.nuspec"), "utf8");
  assert.match(nuspec, /packaging\/2013\/05\/nuspec.xsd/);
  assert.match(nuspec, /<license type="expression">MIT<\/license>/);
  assert.match(nuspec, /<licenseUrl>https:\/\/licenses.nuget.org\/MIT<\/licenseUrl>/);
  assert.match(nuspec, /<copyright>&#169; Microsoft Corporation. All rights reserved.<\/copyright>/);
  assert.match(nuspec, /<authors>Facebook, Google, Microsoft<\/authors>/);
  assert.ok(nuspec.includes('<file src="$nugetroot$\\LICENSE" target="LICENSE" />'));
  assert.ok(nuspec.includes('<file src="$nugetroot$\\NOTICE.txt" target="NOTICE.txt" />'));
  assert.doesNotMatch(nuspec, /src="[^"]*\\license\\/i);
  assert.ok(nuspec.includes('target="lib\\win32"'));
  assert.ok(nuspec.includes('target="build"'));
}));

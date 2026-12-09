// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import { test } from "node:test";
import { loadManifest, validate, componentsFor, render, sourceOwner, classifySources, binaryForPdb, auditBinary,
  readPackage, checkPackedLegal, checkPackageBinaries } from "./notices.ts";
import type { Manifest } from "./notices.ts";
import { repoRoot } from "./build-common.ts";
import { findPdbUtil } from "./source-link-check.ts";

function fixture(action: (root: string, manifest: Manifest) => void): void {
  const root = fs.mkdtempSync(path.join(tmpdir(), "notices-"));
  const manifest: Manifest = {
    aliases: { "@engines": ["v8jsi.dll", "v8jsi2.dll"] }, projectOwned: ["src/"], ignore: [],
    components: [
      { id: "z", name: "Zulu", license: "MIT", paths: ["deps/z/"], texts: [{ file: "LICENSE" }], in: ["@engines"] },
      { id: "a", name: "alpha", license: "MIT", paths: ["src/jsi/"],
        texts: [{ file: "excerpt", start: "BEGIN", end: "END" }], in: ["v8jsi.dll", "legacy-sources"] },
    ],
    packages: [
      { id: "Test", notice: "NOTICE.txt", contents: ["@engines", "legacy-sources"] },
      { id: "Meta", notice: "meta.txt", contents: [] },
    ],
  };
  fs.mkdirSync(path.join(root, "scripts/notices"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/legacy"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/legacy/sources.json"), JSON.stringify({
    files: [{ path: "src/jsi/jsi.h", packagePath: "build/jsi.h" }],
  }));
  fs.writeFileSync(path.join(root, "LICENSE"), "Copyright test\r\nMIT\r\n");
  fs.writeFileSync(path.join(root, "excerpt"), "outside\r\nBEGIN attribution\r\nTerms\r\nEND\r\noutside\r\n");
  try { action(root, manifest); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const save = (root: string, manifest: Manifest) =>
  fs.writeFileSync(path.join(root, "scripts/notices/notices.json"), JSON.stringify(manifest));
const cli = (root: string, check = true) => spawnSync(process.execPath,
  [path.join(repoRoot, "scripts/gen-notice.ts"), "--root", root, ...(check ? ["--check"] : [])],
  { encoding: "utf8", timeout: 30000 });

test("package unions expand aliases once and render excerpts in ordinal order with LF", () => fixture((root, manifest) => {
  validate(manifest, root);
  assert.deepEqual(componentsFor(manifest, ["@engines", "legacy-sources"]).map(c => c.id), ["a", "z"]);
  const notice = render(manifest, "Test", root);
  assert.ok(notice.indexOf("Component: alpha") < notice.indexOf("Component: Zulu"));
  assert.equal((notice.match(/Component: alpha/g) ?? []).length, 1);
  assert.ok(notice.includes("License: MIT\n"));
  assert.ok(notice.includes("License file: excerpt (excerpt)\n\nBEGIN attribution\nTerms\nEND\n"));
  assert.ok(!notice.includes("outside") && !notice.includes("\r"));
  assert.match(render(manifest, "Meta", root), /no third-party code.*dependency package/);
  assert.doesNotMatch(render(manifest, "Meta", root), /Component:/);
  assert.equal(render(manifest, "Meta", root),
    "This package contains no third-party code. Each dependency package carries its own notices.\n");
  assert.throws(() => render(manifest, "Unknown", root), /Unknown package/);
}));

test("Windows-1252 license text preserves quotation marks in UTF-8 notices", () => fixture((root, manifest) => {
  fs.writeFileSync(path.join(root, "license-1252"), Buffer.from('The \x93Software\x94 is provided \x93AS IS.\x94', "latin1"));
  manifest.components[0].texts = [{ file: "license-1252", encoding: "windows-1252" }];
  save(root, manifest);
  const loaded = loadManifest(root);
  assert.match(render(loaded, "Test", root), /The “Software” is provided “AS IS.”/);
  assert.equal(cli(root, false).status, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "NOTICE.txt"), "utf8"), /\ufffd/);
  delete manifest.components[0].texts[0].encoding;
  assert.throws(() => validate(manifest, root), /encoded data was not valid for encoding utf-8/);
  fs.writeFileSync(path.join(root, "license-1252"), "\ufffd");
  assert.throws(() => validate(manifest, root), /Replacement character in text/);
}));

test("manifest rejects invalid identities targets texts ownership and coverage", () => fixture((root, base) => {
  // Each mutation isolates one schema or completeness rule with the same minimal valid manifest.
  const cases: [string, RegExp, (m: Manifest) => void][] = [
    ["duplicate component", /Invalid component: z/, m => m.components.push(structuredClone(m.components[0]))],
    ["invalid id", /Invalid component: \.\.\/z/, m => m.components[0].id = "../z"],
    ["empty name", /Invalid component: z/, m => m.components[0].name = ""],
    ["empty license", /Invalid component: z/, m => m.components[0].license = ""],
    ["alias cycle", /Invalid alias: @engines/, m => m.aliases["@engines"] = ["@engines"]],
    ["empty alias", /Invalid alias: @empty/, m => m.aliases["@empty"] = []],
    ["invalid alias name", /Invalid alias: engines/, m => m.aliases.engines = ["v8jsi.dll"]],
    ["invalid aliases type", /Invalid manifest structure/, m => { m.aliases = 3 as unknown as Manifest["aliases"]; }],
    ["duplicate alias member", /Invalid alias: @engines/, m => m.aliases["@engines"].push("v8jsi.dll")],
    ["unknown membership", /Invalid membership: z/, m => m.components[0].in = ["unknown.dll"]],
    ["empty membership", /Invalid membership: z/, m => m.components[0].in = []],
    ["duplicate membership", /Invalid membership: z/, m => m.components[0].in = ["v8jsi.dll", "v8jsi.dll"]],
    ["no provenance", /Missing paths\/evidence: z/, m => m.components[0].paths = []],
    ["empty evidence", /Missing paths\/evidence: z/, m => m.components[0].evidence = ""],
    ["no texts", /Missing texts: z/, m => m.components[0].texts = []],
    ["missing file", /ENOENT.*missing/, m => m.components[0].texts = [{ file: "missing" }]],
    ["traversal", /Invalid text: z/, m => m.components[0].texts = [{ file: "../LICENSE" }]],
    ["absolute", /Invalid text: z/, m => m.components[0].texts = [{ file: "C:/LICENSE" }]],
    ["invalid encoding", /Invalid text: z/, m => m.components[0].texts = [JSON.parse('{"file":"LICENSE","encoding":"unknown"}')]],
    ["partial excerpt", /Invalid text: z/, m => m.components[0].texts = [{ file: "excerpt", start: "BEGIN" }]],
    ["absent marker", /Missing excerpt markers: excerpt/, m => m.components[0].texts = [{ file: "excerpt", start: "missing", end: "END" }]],
    ["reversed markers", /Missing excerpt markers: excerpt/, m => m.components[0].texts = [{ file: "excerpt", start: "END", end: "BEGIN" }]],
    ["duplicate package", /Invalid package: Test/, m => m.packages.push(structuredClone(m.packages[0]))],
    ["case duplicate package", /Invalid package: test/, m => m.packages[1].id = "test"],
    ["invalid package id", /Invalid package: invalid id/, m => m.packages[1].id = "invalid id"],
    ["duplicate output", /Invalid package: Meta/, m => m.packages[1].notice = "notice.TXT"],
    ["unknown contents", /Invalid package: Test/, m => m.packages[0].contents = ["unknown"]],
    ["uncovered target", /Uncovered target: sbox\.exe/, m => m.packages[0].contents.push("sbox.exe")],
    ["unpackaged target", /Unpackaged target: sbox\.exe/, m => m.components[0].in.push("sbox.exe")],
    ["ambiguous paths", /Invalid or ambiguous ownership paths/, m => m.projectOwned.push("SRC/JSI/")],
    ["invalid ignore", /Invalid ignore rule/, m => m.ignore.push({ path: "deps/unused/", reason: "" })],
    ["invalid path", /Invalid or ambiguous ownership paths/, m => m.projectOwned = ["../src/"]],
  ];
  for (const [name, error, mutate] of cases) {
    const manifest = structuredClone(base);
    mutate(manifest);
    assert.throws(() => validate(manifest, root), error, name);
  }
  fs.writeFileSync(path.join(root, "empty"), "");
  const empty = structuredClone(base);
  empty.components[0].texts = [{ file: "empty" }];
  assert.throws(() => validate(empty, root), /Empty text/);
}));

test("Apache components retain upstream NOTICE files", () => fixture((root, manifest) => {
  fs.mkdirSync(path.join(root, "deps/z"), { recursive: true });
  fs.writeFileSync(path.join(root, "deps/z/NOTICE"), "Upstream attribution\n");
  manifest.components[0].license = "Apache-2.0";
  assert.throws(() => validate(manifest, root), /Missing Apache NOTICE/);
  manifest.components[0].texts.push({ file: "deps/z/NOTICE" });
  validate(manifest, root);
  assert.match(render(manifest, "Test", root), /Upstream attribution/);
}));

test("snapshot tools may be packaged without a third-party component", () => fixture((root, manifest) => {
  manifest.packages[0].contents.push("mkv8snapshot.exe");
  validate(manifest, root);
  manifest.packages[0].contents.push("sbox.exe");
  assert.throws(() => validate(manifest, root), /Uncovered target: sbox\.exe/);
}));

test("binary audits require linked membership and evidence and exempt documented non-PDB origins", () => fixture((_root, manifest) => {
  const sources = ["deps\\z\\a.c", "src/jsi/a.h", "src/own.c", "other/own.c"];
  assert.deepEqual(auditBinary(manifest, "v8jsi.dll.pdb", sources),
    { binary: "v8jsi.dll", components: ["a", "z"], findings: [] });
  assert.match(auditBinary(manifest, "v8jsi2.dll.pdb", sources).findings.join("\n"), /a: linked but not listed/);
  assert.match(auditBinary(manifest, "v8jsi.dll.pdb", []).findings.join("\n"), /z: listed without evidence/);
  manifest.components[0].evidence = "Generated implementation has no source records.";
  assert.deepEqual(auditBinary(manifest, "v8jsi.dll.pdb", ["src/jsi/a.h"]),
    { binary: "v8jsi.dll", components: ["a", "z"], findings: [] });
  assert.deepEqual(classifySources(manifest, ["deps/new/a.c", "other/third_party/new/a.c"]).findings,
    ["deps/new/a.c", "other/third_party/new/a.c"].map(source =>
      `unlisted third-party source: ${source}; list its component (or an ignore with a reason) in scripts/notices/notices.json`));
  manifest.projectOwned.push("deps/own/");
  manifest.ignore.push({ path: "deps/unlinked/", reason: "No retained implementation" });
  assert.deepEqual(classifySources(manifest, ["deps/own/a.c", "deps/unlinked/a.c"]),
    { components: [], findings: [] });
  manifest.ignore.push({ path: "deps/z/", reason: "Conflicting rule" });
  assert.throws(() => auditBinary(manifest, "v8jsi.dll.pdb", sources), /Ambiguous ownership/);
}));

test("dragonbox removal and bogus binary membership fail the dependency evidence audit", () => {
  const manifest = loadManifest();
  const sources = ["deps/nodejs/deps/v8/third_party/dragonbox/src/include/dragonbox/dragonbox.h"];
  const dragonbox = manifest.components.find(c => c.id === "dragonbox")!;
  dragonbox.in = ["libnode.dll"];
  assert.match(auditBinary(manifest, "v8jsi.dll.pdb", sources).findings.join("\n"), /dragonbox: linked but not listed/);
  manifest.components = manifest.components.filter(c => c !== dragonbox);
  assert.match(auditBinary(manifest, "v8jsi.dll.pdb", sources).findings.join("\n"), /unlisted third-party source: .*dragonbox/);
  manifest.components.push({ ...dragonbox, id: "bogus", paths: ["deps/bogus/"], in: ["v8jsi.dll"] });
  assert.match(auditBinary(manifest, "v8jsi.dll.pdb", sources).findings.join("\n"), /bogus: listed without evidence/);
});

test("PDB names select exact binaries or unique stems and reject unknown or ambiguous names", () => {
  const manifest = loadManifest();
  assert.equal(binaryForPdb(manifest, "dir\\V8JSI2.DLL.PDB"), "v8jsi2.dll");
  assert.equal(binaryForPdb(manifest, "dir/libnode.pdb"), "libnode.dll");
  assert.equal(binaryForPdb(manifest, "dir/mkv8snapshot.pdb"), "mkv8snapshot.exe");
  assert.throws(() => binaryForPdb(manifest, "unknown.pdb"), /Unknown or ambiguous/);
  assert.throws(() => binaryForPdb(manifest, "v8jsi2.dll"), /Unknown or ambiguous/);
  manifest.packages[0].contents.push("v8jsi2.exe");
  assert.throws(() => binaryForPdb(manifest, "v8jsi2.pdb"), /Unknown or ambiguous/);
  assert.equal(binaryForPdb(manifest, "v8jsi2.dll.pdb"), "v8jsi2.dll");
});

test("Source Link notice auditing preserves strictness and excludes generated and foreign sources", () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "source-link-"));
  try {
    const mapped = path.join(root, "mapped");
    const pdb = path.join(root, "mkv8snapshot.exe.pdb");
    const llvm = path.dirname(findPdbUtil());
    const commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const map = path.join(root, "map.json");
    fs.writeFileSync(map, JSON.stringify({ documents: {
      [mapped + "\\*"]: `https://raw.githubusercontent.com/microsoft/v8-jsi/${commit}/*`,
    } }));
    const build = (files: string[], withMap = true) => {
      const objects = files.map((file, index) => {
        const source = path.resolve(mapped, file), object = path.join(root, `${index}.obj`);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, `int fixture${index}(void) { return ${index}; }\n`);
        execFileSync(path.join(llvm, "clang-cl.exe"), ["/nologo", "/c", "/TC", "/Z7", "/Zl", "/GS-", `/Fo${object}`, source],
          { stdio: "pipe" });
        return object;
      });
      execFileSync(path.join(llvm, "lld-link.exe"), ["/dll", "/noentry", "/nodefaultlib", "/debug",
        `/out:${path.join(root, "fixture.dll")}`, `/pdb:${pdb}`,
        ...(withMap ? [`/pdbstream:sourcelink=${map}`] : []),
        ...files.map((_file, index) => `/export:fixture${index}`), ...objects], { stdio: "pipe" });
    };
    const check = (...args: string[]) => spawnSync(process.execPath,
      [path.join(repoRoot, "scripts/source-link-check.ts"), "--commit", commit, ...args, pdb],
      { encoding: "utf8", timeout: 30000, env: { ...process.env, TF_BUILD: "false" } });
    // Tiny compiled sources deliberately differ from Git to exercise the real checksum severity boundary.
    build(["src/v8jsi.cpp", "deps/nodejs/out/generated.c", "deps/chromium/out/generated.c", "../toolchain/third_party/crt.c"]);
    const local = check("--notices");
    assert.equal(local.status, 0, local.stdout + local.stderr);
    assert.match(local.stdout, /warn sources that differ from Git/);
    assert.match(local.stdout, /notices: mkv8snapshot\.exe, 0 findings; components: \(none\)/);
    const strict = check("--notices", "--strict");
    assert.equal(strict.status, 1, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /FAIL sources that differ from Git/);
    assert.equal(check("--strict").status, 1);
    const stale = check("--commit", "0".repeat(40));
    assert.equal(stale.status, 0, stale.stdout + stale.stderr);
    assert.match(stale.stdout, /warn the map names commit/);
    build(["deps/nodejs/deps/v8/third_party/dragonbox/src/include/dragonbox/dragonbox.h"]);
    assert.equal(check().status, 0);
    const linked = check("--notices");
    assert.equal(linked.status, 1, linked.stdout + linked.stderr);
    assert.match(linked.stdout, /dragonbox: linked but not listed/);
    // Tracking and case failures remain unconditional, independent of notice auditing.
    for (const file of ["src/untracked.c", "src/V8JSI.cpp"]) {
      build([file]);
      const result = check();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /FAIL sources (not tracked in Git|whose case differs from Git)/);
    }
    build(["src/v8jsi.cpp"], false);
    const missing = check("--notices");
    assert.match(missing.stdout, /FAIL no Source Link map/);
    assert.equal(missing.status, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("most specific ownership wins over broader project component and ignore rules and ties fail", () => fixture((_root, manifest) => {
  manifest.components[1].paths!.push("src/inspector/llhttp", "deps/LIEF/");
  manifest.ignore.push({ path: "deps/", reason: "Unlinked inputs" });
  manifest.projectOwned.push("deps/LIEF/own/");
  assert.equal(sourceOwner(manifest, "src/jsi/jsi.h"), manifest.components[1]);
  assert.equal(sourceOwner(manifest, "src/inspector/llhttp.c"), manifest.components[1]);
  assert.equal(sourceOwner(manifest, "deps/LIEF/code/a.h"), manifest.components[1]);
  assert.equal(sourceOwner(manifest, "deps/LIEF/third-party/a.h"), undefined);
  assert.equal(sourceOwner(manifest, "deps/LIEF/own/a.h"), "project");
  assert.equal(sourceOwner(manifest, "deps/z/a.h"), manifest.components[0]);
  assert.equal(sourceOwner(manifest, "deps/other/a.h"), "ignore");
  assert.equal(sourceOwner(manifest, "other/a.h"), undefined);
  assert.equal(sourceOwner(manifest, "other/src/jsi/jsi.h"), undefined);
  assert.equal(sourceOwner(manifest, "deps/nodejs/deps/uv/src/x.c"), "ignore");
  manifest.ignore.push({ path: "src/inspector/llhttp", reason: "conflicting" });
  assert.throws(() => sourceOwner(manifest, "src/inspector/llhttp.c"), /Ambiguous/);
}));

test("engine ownership distinguishes LibNode dependencies from unlisted third parties", () => {
  const manifest = loadManifest();
  assert.equal(sourceOwner(manifest, "deps/nodejs/deps/uv/src/x.c"), manifest.components.find(c => c.id === "uv"));
  assert.ok(!componentsFor(manifest, ["v8jsi.dll"]).some(c => c.id === "uv"));
  assert.equal(sourceOwner(manifest, "deps/nodejs/deps/v8/third_party/unlisted/x.cc"), undefined);
  assert.equal(sourceOwner(manifest, "deps/nodejs/deps/v8/src/objects/objects.cc"), manifest.components.find(c => c.id === "v8"));
  assert.equal(sourceOwner(manifest, "deps/nodejs/deps/v8/include/v8.h"), manifest.components.find(c => c.id === "v8"));
  assert.equal(sourceOwner(manifest, "deps/nodejs/deps/v8/third_party/dragonbox/src/x.cc"), manifest.components.find(c => c.id === "dragonbox"));
});

test("nested third-party dependencies require explicit ownership or a documented ignore", () => {
  for (const [id, source, directory] of [
    ["cityhash", "deps/chromium/base/third_party/cityhash/city.cc", "deps/chromium/base/third_party/cityhash/"],
    ["frozen", "deps/nodejs/deps/LIEF/third-party/frozen/include/frozen/map.h", "deps/nodejs/deps/LIEF/third-party/frozen/"],
  ]) {
    const manifest = loadManifest();
    assert.equal(sourceOwner(manifest, source), manifest.components.find(c => c.id === id));
    manifest.components = manifest.components.filter(c => c.id !== id);
    assert.equal(sourceOwner(manifest, source), undefined);
    assert.match(classifySources(manifest, [source]).findings.join("\n"), /unlisted third-party source:/);
    manifest.ignore.push({ path: directory, reason: "No retained implementation." });
    assert.equal(sourceOwner(manifest, source), "ignore");
    for (const nested of [
      `${directory}third_party/unlisted/code.cc`,
      `${directory}third-party/unlisted/code.cc`,
      "src/third_party/unlisted/code.cc",
      "src/third-party/unlisted/code.cc",
      "other/third-party/unlisted/code.cc",
    ]) {
      assert.equal(sourceOwner(manifest, nested), undefined);
      assert.match(classifySources(manifest, [nested.replaceAll("/", "\\")]).findings.join("\n"), /unlisted third-party source:/);
    }
  }
});

test("legacy source packages require the shipped-source manifest even through aliases", () => fixture((root, manifest) => {
  fs.unlinkSync(path.join(root, "src/legacy/sources.json"));
  assert.throws(() => validate(manifest, root), /Missing shipped-source manifest: src\/legacy\/sources\.json/);
  manifest.aliases["@sources"] = ["legacy-sources"];
  manifest.packages[0].contents = ["@engines", "@sources"];
  assert.throws(() => validate(manifest, root), /Missing shipped-source manifest: src\/legacy\/sources\.json/);
  manifest.components[1].in = ["v8jsi.dll"];
  manifest.packages[0].contents = ["@engines"];
  validate(manifest, root);
}));

test("unlinked Temporal crates stay unlisted and retained sources would fail the audit", () => {
  const manifest = loadManifest();
  // Each removed crate has a distinct vendored path that must remain subject to the source audit.
  for (const [id, directory] of [
    ["rust-zerofrom", "zerofrom-v0_1"],
    ["rust-stable-deref-trait", "stable_deref_trait-v1"],
    ["rust-icu-collections", "icu_collections-v2"],
    ["rust-utf8-iter", "utf8_iter-v1"],
  ]) {
    assert.ok(!manifest.components.some(component => component.id === id), id);
    const source = `deps/nodejs/deps/crates/vendor/${directory}/src/lib.rs`;
    assert.match(auditBinary(manifest, "libnode.pdb", [source]).findings.join("\n"),
      /unlisted third-party source:/, id);
  }
});

test("shipped source coverage requires the selected owner's source membership", () => fixture((root, manifest) => {
  validate(manifest, root);
  manifest.components[1].in = ["v8jsi.dll"];
  manifest.packages[0].contents = ["@engines"];
  manifest.packages.push({ id: "Sources", notice: "sources.txt", contents: ["legacy-sources"] });
  manifest.components[0].in.push("legacy-sources");
  assert.throws(() => validate(manifest, root), /Uncovered shipped source/);
}));

function zip(root: string, entries: Record<string, string>): string {
  const file = path.join(root, "test.nupkg");
  fs.rmSync(file, { force: true });
  const json = Buffer.from(JSON.stringify(entries)).toString("base64");
  execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $entries = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${json}')) | ConvertFrom-Json -AsHashtable
    $z = [IO.Compression.ZipFile]::Open('${file.replaceAll("'", "''")}', 'Create')
    try { foreach ($name in $entries.Keys) {
      $stream = $z.CreateEntry($name).Open()
      try { $bytes = [Text.Encoding]::UTF8.GetBytes($entries[$name]); $stream.Write($bytes) } finally { $stream.Dispose() }
    } } finally { $z.Dispose() }
  `]);
  return file;
}
test("packed ZIP legal guard rejects missing stale duplicate directory and metadata defects", () => fixture((root, manifest) => {
  save(root, manifest);
  fs.writeFileSync(path.join(root, "NOTICE.txt"), render(manifest, "Test", root));
  const entries = {
    LICENSE: fs.readFileSync(path.join(root, "LICENSE"), "utf8"),
    "NOTICE.txt": fs.readFileSync(path.join(root, "NOTICE.txt"), "utf8"),
    "Test.nuspec": `\ufeff<?xml version="1.0" encoding="utf-8"?>
      <package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd"><metadata>
      <id>Test</id><license type="expression">MIT</license><licenseUrl>https://licenses.nuget.org/MIT</licenseUrl>
      <copyright>&#169; Microsoft Corporation. All rights reserved.</copyright></metadata></package>`,
  };
  const packed = readPackage(zip(root, entries));
  assert.equal(packed.metadata.copyright, "© Microsoft Corporation. All rights reserved.");
  assert.deepEqual(packed.files.sort(), ["LICENSE", "NOTICE.txt", "Test.nuspec"]);
  assert.deepEqual(packed.texts.LICENSE, fs.readFileSync(path.join(root, "LICENSE")));
  checkPackedLegal(packed, "Test", root);
  // Separate malformed ZIPs exercise the actual archive/XML boundary, not just parsed objects.
  const mutations: [RegExp, (e: Record<string, string>) => void][] = [
    [/Missing, duplicate, or stale NOTICE\.txt/, e => { delete e["NOTICE.txt"]; }],
    [/Missing, duplicate, or stale NOTICE\.txt/, e => { e["NOTICE.txt"] = "stale"; }],
    [/Missing, duplicate, or stale LICENSE/, e => { delete e.LICENSE; }],
    [/Missing, duplicate, or stale LICENSE/, e => { e.LICENSE = "stale"; }],
    [/Duplicate legal entry: notice\.TXT/, e => { e["notice.TXT"] = e["NOTICE.txt"]; }],
    [/Unexpected license\/ entry/, e => { e["LiCeNsE/"] = ""; }],
    [/Unexpected license\/ entry/, e => { e["license/old.md"] = ""; }],
    [/Invalid nuspec legal metadata/, e => { e["Other.nuspec"] = e["Test.nuspec"]; }],
    [/Invalid nuspec legal metadata/, e => { e["Test.nuspec"] = e["Test.nuspec"].replace('type="expression"', 'type="file"'); }],
    [/Invalid nuspec legal metadata/, e => { e["Test.nuspec"] = e["Test.nuspec"].replace(">MIT<", ">Apache-2.0<"); }],
    [/Expected one nuspec copyright/, e => { e["Test.nuspec"] = e["Test.nuspec"].replace(/<copyright>.*?<\/copyright>/, ""); }],
    [/Invalid nuspec legal metadata/, e => { e["Test.nuspec"] = e["Test.nuspec"].replace("https://licenses.nuget.org/MIT", "https://example.com"); }],
    [/Invalid nuspec legal metadata/, e => { e["Test.nuspec"] = e["Test.nuspec"].replace("<id>Test</id>", "<id>Other</id>"); }],
    [/Unexpected end of file while parsing Name/, e => { e["Test.nuspec"] = "<invalid"; }],
  ];
  for (const [error, mutate] of mutations) {
    const broken = { ...entries };
    mutate(broken);
    assert.throws(() => checkPackedLegal(readPackage(zip(root, broken)), "Test", root), error);
  }
}));

test("RID notices are the exact unions of engines sandbox sources and embedded dependencies", () => {
  const manifest = loadManifest();
  const engine = ["abseil", "asio", "dragonbox", "fast-float", "fdlibm", "fp16", "highway",
    "inspector-protocol", "jsi", "llhttp", "node", "python-timsort", "rapidhash", "simdutf",
    "siphash", "strongtalk", "utf8-decoder", "v8", "v8-fp16-codegen", "zlib-v8"];
  const sandbox = ["abseil-chromium", "boringssl", "chromium", "cityhash", "double-conversion",
    "fiat", "partition-alloc", "perfetto", "simdutf-chromium", "zlib-chromium"];
  const native = ["node-runtime", "ada", "brotli", "cares", "histogram", "icu", "inspector-protocol-node", "libffi",
    "llhttp-node", "merve", "nbytes", "nghttp2", "openssl", "postject", "simdjson", "sqlite", "uv",
    "uvwasi", "zlib-node", "zstd", "lief", "expected", "frozen", "spdlog", "utfcpp", "mbedtls",
    "tf-psa", "span", "fmt", "sfparse", "xxhash"];
  const temporal = ["calendrical-calculations", "core-maths", "diplomat-runtime", "icu-calendar",
    "icu-calendar-data", "icu-locale", "icu-locale-core", "icu-locale-data",
    "icu-provider", "ixdtf", "libm", "litemap", "num-traits", "potential-utf", "resb",
    "serde-core", "temporal-capi", "temporal-rs", "timezone-provider", "tinystr",
    "writeable", "yoke", "zerotrie", "zerovec", "zoneinfo64"].map(id => `rust-${id}`);
  const embedded = ["acorn", "acorn-walk", "minimatch", "undici", "fetch", "amaro", "formdata-polyfill", "ws", "swc-wasm"];
  const posix = ["rust-addr2line", "rust-gimli", "rust-memchr", "rust-object"];
  // Every RID is checked independently so platform-only licenses cannot leak through a family union.
  for (const pkg of manifest.packages) {
    let expected: string[];
    if (!pkg.contents.length) expected = [];
    else if (pkg.id.startsWith("Microsoft.JavaScript.V8.")) {
      expected = [...engine, "libcxx", ...(pkg.id.endsWith("x86") ? [] : sandbox)];
    } else if (pkg.id.startsWith("Microsoft.JavaScript.LibNode.")) {
      expected = [...engine.filter(id => !["asio", "jsi", "llhttp", "node"].includes(id)), ...native,
        ...temporal, "rust-std", ...embedded,
        ...(pkg.id.includes(".win-") ? [] : [...posix, "rust-serde"]),
        ...(pkg.id.includes(".linux-") ? ["gcc-runtime", "rust-miniz-oxide", "rust-adler2"] : [])];
    } else expected = engine;
    assert.deepEqual(componentsFor(manifest, pkg.contents).map(c => c.id).sort(), expected.sort(), pkg.id);
    const notice = render(manifest, pkg.id);
    assert.doesNotMatch(notice, /\ufffd/, pkg.id);
    assert.deepEqual(notice.split("\n").filter(line => line.startsWith("Component: ")).sort(),
      componentsFor(manifest, pkg.contents).map(c => `Component: ${c.name}`).sort(), pkg.id);
    assert.equal(fs.readFileSync(path.join(repoRoot, pkg.notice), "utf8"), notice, pkg.id);
    if (!pkg.contents.length) assert.match(notice, /contains no third-party code.*dependency package/);
  }
  assert.equal(manifest.packages.length, 12);
  assert.deepEqual(componentsFor(manifest, ["legacy-sources"]).map(c => c.id).sort(), ["jsi", "node"]);
  assert.deepEqual(componentsFor(manifest, ["v8-sources"]).map(c => c.id).sort(), ["jsi", "node"]);
  assert.deepEqual(componentsFor(manifest, ["libnode-headers"]).map(c => c.id), ["node-runtime"]);
  assert.deepEqual(componentsFor(manifest, ["mkv8snapshot.exe"]), []);
});

test("SWC notice records the pinned Wasm runtime closure rather than the string-derived lower bound", () => {
  const notice = fs.readFileSync(path.join(repoRoot, "scripts/notices/texts/swc-wasm-crates.txt"), "utf8");
  const amaro = JSON.parse(fs.readFileSync(path.join(repoRoot, "deps/nodejs/deps/amaro/package.json"), "utf8"));
  assert.ok(notice.includes(`Amaro v${amaro.version} (`));
  assert.match(notice, /da2d4196a95db6fd8560bde0a361fb371bcc2c74/);
  const lockHash = "c47cdf743acc360195c911e8fde9ecd91659b83278bdc7b050b5dae73495959b";
  assert.ok(notice.includes(`Cargo.lock SHA-256 (LF file as published by upstream): ${lockHash}`));
  assert.equal((notice.match(/^Crate: /gm) ?? []).length, 128);
  assert.match(notice, /Crate: amaro 1\.2\.0\nLicense: Apache-2\.0/);
  assert.match(notice, /Crate: swc_ts_fast_strip 59\.0\.1\nLicense: Apache-2\.0/);
  assert.match(notice, /Crate: icu_segmenter 2\.3\.0\nLicense: Unicode-3\.0/);
  assert.match(notice, /Crate: unicode-id-start 1\.5\.0\nLicense: \(MIT OR Apache-2\.0\) AND Unicode-3\.0/);
  assert.match(notice, /Crate: swc_ecma_transforms_typescript 56\.0\.0/);
  assert.doesNotMatch(notice, /^Crate: (syn|quote|proc-macro2|wasm-bindgen-macro) /m);
  const component = loadManifest().components.find(c => c.id === "swc-wasm")!;
  assert.ok(component.evidence!.includes(`Amaro v${amaro.version}'s crates/amaro/Cargo.lock`));
  assert.ok(component.evidence!.includes(lockHash));
  assert.match(component.license, /Unicode-3\.0/);
});

test("binary membership guards reject every unknown staged implementation and warn for optional omissions", () => {
  const warnings: string[] = [];
  const id = "Microsoft.JavaScript.V8.win-x64";
  checkPackageBinaries(["v8jsi2.dll", "v8sbhost.dll", "sbox.exe", "v8jsi2sb.dll", "mkv8snapshot.exe",
    "v8jsi2.dll.pdb", "v8jsi2.dll.lib"], id, repoRoot, message => warnings.push(message));
  assert.equal(warnings.length, 0);
  checkPackageBinaries(["NATIVE\\V8JSI2.DLL", "V8SBHOST.DLL", "SBOX.EXE", "V8JSI2SB.DLL", "MKV8SNAPSHOT.EXE"],
    id, repoRoot, message => assert.fail(message));
  checkPackageBinaries(["v8jsi2.dll"], id, repoRoot, message => warnings.push(message));
  assert.equal(warnings.length, 4);
  for (const name of ["unknown.dll", "sub/UNKNOWN.EXE", "nested\\other.DLL", "libnode.so"]) {
    assert.throws(() => checkPackageBinaries(["v8jsi2.dll", name], id),
      { message: `Unexpected binary ${path.posix.basename(name.replaceAll("\\", "/"))} in ${id}` });
  }
  assert.throws(() => checkPackageBinaries(["sbox.exe"], "Microsoft.JavaScript.V8.win-x86"), /Unexpected binary sbox\.exe/);
  assert.throws(() => checkPackageBinaries(["v8jsi2sb.dll"], "Microsoft.JavaScript.V8.win-x86"), /Unexpected binary/);
  assert.throws(() => checkPackageBinaries(["libnode.dll"], "Microsoft.JavaScript.LibNode"), /Unexpected binary/);
  assert.throws(() => checkPackageBinaries(["v8jsi2.dll"], "Unknown"), /Unknown package/);
  checkPackageBinaries([], "Microsoft.JavaScript.V8", repoRoot, message => assert.fail(message));
  for (const [rid, binary] of [["win-x64", "libnode.dll"], ["linux-x64", "libnode.so"], ["osx-arm64", "libnode.dylib"]]) {
    checkPackageBinaries([binary, "include/header.h"], `Microsoft.JavaScript.LibNode.${rid}`, repoRoot, message => assert.fail(message));
  }
});

test("packed archive binary guard rejects an unlisted binary with its original name", () => fixture((root, manifest) => {
  save(root, manifest);
  const entries = { "native/v8jsi.dll": "", "native/v8jsi2.dll": "" };
  checkPackageBinaries(readPackage(zip(root, entries)).files, "Test", root, message => assert.fail(message));
  assert.throws(() => checkPackageBinaries(readPackage(zip(root, { ...entries, "native/Unlisted.DLL": "" })).files, "Test", root),
    { message: "Unexpected binary Unlisted.DLL in Test" });
}));

test("LibNode packages require Node's LICENSE while V8 packages require the repository LICENSE", () => fixture((root, manifest) => {
  fs.mkdirSync(path.join(root, "deps/nodejs"), { recursive: true });
  fs.writeFileSync(path.join(root, "deps/nodejs/LICENSE"), "Node.js primary license\n");
  // The same minimal archive exercises the meta and RID family-specific expectations.
  for (const id of ["Microsoft.JavaScript.LibNode", "Microsoft.JavaScript.LibNode.win-x64", "Microsoft.JavaScript.V8"]) {
    manifest.packages[0].id = id;
    save(root, manifest);
    fs.writeFileSync(path.join(root, "NOTICE.txt"), render(manifest, id, root));
    const nodeLicense = id.startsWith("Microsoft.JavaScript.LibNode");
    const entries = {
      LICENSE: fs.readFileSync(path.join(root, nodeLicense ? "deps/nodejs/LICENSE" : "LICENSE"), "utf8"),
      "NOTICE.txt": fs.readFileSync(path.join(root, "NOTICE.txt"), "utf8"),
      "Test.nuspec": `<package><metadata><id>${id}</id><license type="expression">MIT</license>
        <licenseUrl>https://licenses.nuget.org/MIT</licenseUrl>
        <copyright>© Microsoft Corporation. All rights reserved.</copyright></metadata></package>`,
    };
    const packed = readPackage(zip(root, entries));
    checkPackedLegal(packed, id, root);
    entries.LICENSE = fs.readFileSync(path.join(root, nodeLicense ? "LICENSE" : "deps/nodejs/LICENSE"), "utf8");
    assert.throws(() => checkPackedLegal(readPackage(zip(root, entries)), id, root), /stale LICENSE/);
  }
}));

test("notice CLI checks every family output without writing fresh stale missing or invalid files", () => fixture((root, manifest) => {
  // Tiny texts with the production output paths exercise all twelve outputs without a large fixture.
  manifest.packages = loadManifest().packages.map(pkg => ({ ...pkg, contents: manifest.packages[0].contents }));
  save(root, manifest);
  assert.equal(cli(root, false).status, 0);
  const outputs = manifest.packages.map(pkg => ({ ...pkg, file: path.join(root, pkg.notice) }));
  const originals = outputs.map(pkg => fs.readFileSync(pkg.file));
  const timestamps = outputs.map(pkg => fs.statSync(pkg.file).mtimeMs);
  assert.equal(cli(root).status, 0);
  outputs.forEach((pkg, index) => assert.equal(fs.statSync(pkg.file).mtimeMs, timestamps[index], pkg.id));
  // Batch mutations retain per-output diagnostics while checking the CLI's complete traversal.
  for (const missing of [false, true]) {
    for (const pkg of outputs) {
      if (missing) fs.unlinkSync(pkg.file);
      else fs.writeFileSync(pkg.file, "stale\r\n");
    }
    const result = cli(root);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    for (const pkg of outputs) {
      assert.ok(result.stderr.includes(`${pkg.notice} is STALE`), pkg.id);
      if (missing) assert.equal(fs.existsSync(pkg.file), false, pkg.id);
      else assert.equal(fs.readFileSync(pkg.file, "utf8"), "stale\r\n", pkg.id);
    }
  }
  outputs.forEach((pkg, index) => fs.writeFileSync(pkg.file, originals[index]));
  assert.equal(cli(root).status, 0);
  manifest.components[0].texts[0].file = "missing";
  save(root, manifest);
  const invalid = cli(root);
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  outputs.forEach((pkg, index) => assert.deepEqual(fs.readFileSync(pkg.file), originals[index], pkg.id));
}));

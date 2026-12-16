// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureSupportedPython, repoRoot } from "./build-common.ts";

test("Windows non-shared engine graphs inherit only SHA-256 source checksums", () => {
  const env = { ...process.env };
  ensureSupportedPython(env);
  const script = `
import ast, itertools, json, pathlib, sys
config = ast.literal_eval(pathlib.Path(sys.argv[1]).read_text())
conditions = [c for c in config["conditions"] if "/ZH:" in repr(c)]
assert len(conditions) == 1, conditions
condition, settings = conditions[0]
rows = []
for os, shared, modern, legacy in itertools.product(
    ["win", "linux", "mac"], ["true", "false"], [0, 1], [0, 1]):
    enabled = eval(condition, {}, dict(OS=os, node_shared=shared,
                   build_v8jsi=modern, build_v8jsi_legacy=legacy))
    rows.append([os, shared, modern, legacy, enabled])
print(json.dumps(dict(settings=settings, rows=rows)))
`;
  const result = JSON.parse(execFileSync("python", ["-c", script,
    join(repoRoot, "deps/nodejs/common.gypi")], { env, encoding: "utf8" }));
  assert.deepEqual(result.settings, {
    target_defaults: { msvs_settings: { VCCLCompilerTool: { AdditionalOptions: ["/ZH:SHA_256"] } } },
  });
  // Every opt-in combination covers both profiles without changing shared or non-Windows builds.
  for (const [os, shared, modern, legacy, enabled] of result.rows) {
    assert.equal(enabled, os === "win" && shared !== "true" && (modern === 1 || legacy === 1),
      JSON.stringify({ os, shared, modern, legacy }));
  }
});

// Both engine entry points must enforce the same source-checksum rule.
for (const [file, name] of [["build.ts", "acceptedBinSkimRules"], ["legacy-build.ts", "residuals"]]) {
  test(`${file} enforces the BinSkim source-checksum rule`, () => {
    const source = readFileSync(join(repoRoot, "scripts", file), "utf8");
    const rules = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source);
    assert.ok(rules, "engine BinSkim accepted-rule set");
    assert.doesNotMatch(rules[1], /BA2004/);
    assert.match(source, /analyzeBinSkim\(/);
  });
}

test("Windows stock LLVM preserves libc++ source checksums with full symbols", () => {
  const config = readFileSync(join(repoRoot, "deps/chromium/build/config/c++/BUILD.gn"), "utf8");
  assert.match(config, /if \(is_win\) \{\s*if \(is_clang && v8jsi_use_stock_llvm\) \{[^}]*defines \+= \[ "_LIBCPP_HAS_NO_PRAGMA_SYSTEM_HEADER" \]/);
  assert.match(config, /defines \+= \[ "_LIBCPP_HAS_NO_PRAGMA_SYSTEM_HEADER" \]\s*cflags_cc \+= \[\s*"\/clang:-isystem" \+ rebase_path\("\$libcxx_prefix\/include", root_build_dir\),\s*\]\s*\} else \{\s*cflags_cc \+=\s*\[ "-I" \+ rebase_path\("\$libcxx_prefix\/include", root_build_dir\) \]/);
  assert.equal((config.match(/"-I" \+ rebase_path\("\$libcxx_prefix\/include"/g) ?? []).length, 1);
  const source = readFileSync(join(repoRoot, "scripts/sbox-build.ts"), "utf8");
  assert.match(source, /"symbol_level = 2"/);
});

test("sandbox gates enforce the BinSkim source-checksum rule", () => {
  const source = readFileSync(join(repoRoot, "scripts/sbox-build.ts"), "utf8");
  const rules = /const acceptedSandboxBinSkimRules = new Set\(\[([^\]]*)\]\)/.exec(source);
  assert.ok(rules, "sandbox BinSkim accepted-rule set");
  assert.doesNotMatch(rules[1], /BA2004/);
  assert.match(source, /analyzeBinSkim\(/);
});

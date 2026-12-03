// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

type Launch = (exe: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;

export function runSnapshotCetTests(
  outDir: string, sandbox: boolean, cetAvailable: boolean, environment = process.env, launch: Launch = spawnSync,
): void {
  const tool = path.join(outDir, "mkv8snapshot.exe");
  if (!existsSync(tool)) throw new Error(`Required CET snapshot tool missing: ${tool}`);
  const env = { ...environment };
  for (const key of Object.keys(env)) {
    if (/^(CETRUN_|V8JSI_TEST_|GTEST_)/i.test(key)) delete env[key];
  }
  if (cetAvailable || environment.CETRUN_REQUIRE_CET === "1") env.CETRUN_REQUIRE_CET = "1";
  if (!cetAvailable && env.CETRUN_REQUIRE_CET) throw new Error("User CET is required for snapshot rows");
  env.CETRUN_TIMEOUT_MS = "60000";
  const root = mkdtempSync(path.join(tmpdir(), "v8jsi-snapshot-cet-"));
  try {
    const builder = path.join(root, "builder.js");
    writeFileSync(builder, "globalThis.snapshotMarker = 41 + 1;\n");
    const invoke = (name: string, mode: string, exe: string, args: string[], childEnv = env, success?: string) => {
      const result = launch(path.join(outDir, "cetrun.exe"), [mode, exe, ...args], {
        env: childEnv, encoding: "utf8", timeout: 90000, maxBuffer: 1024 * 1024,
      });
      console.log(result.stdout);
      console.error(result.stderr);
      if (result.error || result.signal || result.status !== 0 ||
          (cetAvailable && !result.stderr.includes("cetrun: child policy shadowstack=")) ||
          /ignoring incompatible startup snapshot:|SKIP: user CET not available/.test(result.stderr) ||
          (success && !result.stdout.includes(success))) {
        throw new Error(`CET snapshot ${name} FAILED: exit=${result.status} signal=${result.signal}`, { cause: result.error });
      }
      console.log(`CET snapshot ${name}: PASS`);
    };
    const blobs = ["default", "opted"].map(name => {
      const blob = path.join(root, `${name}.bin`);
      invoke(`build ${name}/off`, "off", tool,
        ["--engine", sandbox ? "v8jsi2sb.dll" : "v8jsi2.dll", "--engine-dir", outDir,
          "--builder", builder, "--out", blob, ...(name === "opted" ? ["--cet-compatible"] : [])]);
      return blob;
    });
    const tags = blobs.map(blob => readFileSync(blob).readUInt32LE(8));
    if ((tags[0] === tags[1]) !== sandbox) throw new Error(`Unexpected CET snapshot tags: ${tags.join(", ")}`);
    console.log(`CET snapshot tags: default=${tags[0]} opted=${tags[1]}`);
    const rows: [string, string, string, boolean][] = sandbox ?
      blobs.flatMap((blob, i) => ["off", "compat", "strict"].map(mode =>
        [i ? "opted" : "default", blob, mode, false] as [string, string, string, boolean])) :
      [["default", blobs[0], "off", false], ["opted", blobs[1], "compat", false],
        ["opted", blobs[1], "strict", false], ["opted", blobs[1], "off", true]];
    for (const [name, blob, mode, hostOptIn] of rows) {
      const label = `${name}/${mode}${hostOptIn ? "+host-opt-in" : ""}`;
      if (!cetAvailable && mode !== "off") {
        console.log(`CET snapshot ${label}: SKIP: user CET not available`);
        continue;
      }
      invoke(label, mode, path.join(outDir, "v8jsi_test.exe"),
        ["--gtest_filter=CetShadowStack.SnapshotFromFile", "--gtest_fail_if_no_test_selected=1", "--gtest_brief=1"],
        { ...env, V8JSI_TEST_CET_CHILD: "1", V8JSI_TEST_SNAPSHOT_BLOB: blob,
          ...(hostOptIn ? { V8JSI_TEST_V8_FLAGS: "--cet-compatible" } : {}) },
        "snapshot-file compatible; marker=42 before eval");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

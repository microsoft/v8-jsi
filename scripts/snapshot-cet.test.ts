// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { runSnapshotCetTests } from "./snapshot-cet.ts";

test("snapshot rows require the staged tool", () => {
  const out = mkdtempSync(path.join(tmpdir(), "snapshot-missing-"));
  try { assert.throws(() => runSnapshotCetTests(out, false, true), /tool missing/); }
  finally { rmSync(out, { recursive: true, force: true }); }
});

test("required snapshot rows fail without user CET before launching", () => {
  const out = mkdtempSync(path.join(tmpdir(), "snapshot-required-"));
  try {
    writeFileSync(path.join(out, "mkv8snapshot.exe"), "");
    assert.throws(() => runSnapshotCetTests(out, false, false, { CETRUN_REQUIRE_CET: "1" },
      () => assert.fail("must not launch")), /User CET is required/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("without user CET off snapshot rows pass without policy diagnostics and shadow-stack rows skip", (t) => {
  const out = mkdtempSync(path.join(tmpdir(), "snapshot-no-cet-"));
  const messages: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => messages.push(args.join(" ")));
  let builds = 0;
  let runs = 0;
  try {
    writeFileSync(path.join(out, "mkv8snapshot.exe"), "");
    runSnapshotCetTests(out, false, false, {}, (_exe, args, options) => {
      assert.equal(args[0], "off");
      assert.equal(options.env!.CETRUN_REQUIRE_CET, undefined);
      if (args[1].endsWith("mkv8snapshot.exe")) {
        const blob = Buffer.alloc(24);
        blob.writeUInt32LE(++builds, 8);
        writeFileSync(args[args.indexOf("--out") + 1], blob);
      } else {
        ++runs;
      }
      return { pid: 1, output: [], signal: null, status: 0,
        stdout: "snapshot-file compatible; marker=42 before eval", stderr: "" };
    });
    assert.equal(builds, 2);
    assert.equal(runs, 2);
    assert.deepEqual(messages.filter(message => /^CET snapshot .*: (PASS|SKIP)/.test(message)), [
      "CET snapshot build default/off: PASS",
      "CET snapshot build opted/off: PASS",
      "CET snapshot default/off: PASS",
      "CET snapshot opted/compat: SKIP: user CET not available",
      "CET snapshot opted/strict: SKIP: user CET not available",
      "CET snapshot opted/off+host-opt-in: PASS",
    ]);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

// Both engine matrices and independent child faults protect row selection and fail-closed checks.
for (const [sandbox, fault] of [[false, "none"], [true, "none"], [false, "exit"],
  [false, "build-exit"], [false, "warning"], [false, "marker"], [false, "policy"], [false, "timeout"]] as const) {
  test(`snapshot rows validate results and clean fixtures (${sandbox ? "sandbox" : "normal"}, ${fault})`, () => {
    const out = mkdtempSync(path.join(tmpdir(), "snapshot-rows-"));
    let fixture = "";
    let calls = 0;
    try {
      writeFileSync(path.join(out, "mkv8snapshot.exe"), "");
      const policies: string[] = [];
      const run = () => runSnapshotCetTests(out, sandbox, true, {
        CETRUN_REQUIRE_CET: "1", CETRUN_TEST_NO_CET: "1", V8JSI_TEST_V8_FLAGS: "--jitless",
        V8JSI_TEST_CET_CHILD: "ambient", V8JSI_TEST_SNAPSHOT_BLOB: "ambient", V8JSI_TEST_CET: "strict",
        GTEST_REPEAT: "0",
      }, (exe, args, options) => {
        ++calls;
        assert.equal(path.basename(exe), "cetrun.exe");
        assert.equal(options.env!.CETRUN_REQUIRE_CET, "1");
        assert.equal(options.env!.CETRUN_TEST_NO_CET, undefined);
        assert.equal(options.env!.V8JSI_TEST_CET, undefined);
        assert.equal(options.env!.GTEST_REPEAT, undefined);
        assert.equal(options.timeout, 90000);
        assert.equal(options.maxBuffer, 1024 * 1024);
        const building = args[1].endsWith("mkv8snapshot.exe");
        if (building) {
          assert.equal(args[0], "off");
          fixture = path.dirname(args[args.indexOf("--builder") + 1]);
          assert.ok(existsSync(path.join(fixture, "builder.js")));
          assert.equal(options.env!.V8JSI_TEST_V8_FLAGS, undefined);
          assert.equal(options.env!.V8JSI_TEST_CET_CHILD, undefined);
          const blob = Buffer.alloc(24);
          blob.writeUInt32LE(sandbox ? 1 : calls, 8);
          writeFileSync(args[args.indexOf("--out") + 1], blob);
        } else {
          policies.push(args[0]);
          assert.ok(args.includes("--gtest_filter=CetShadowStack.SnapshotFromFile"));
          assert.ok(args.includes("--gtest_fail_if_no_test_selected=1"));
          assert.equal(options.env!.V8JSI_TEST_CET_CHILD, "1");
          assert.ok(existsSync(options.env!.V8JSI_TEST_SNAPSHOT_BLOB!));
          assert.equal(options.env!.V8JSI_TEST_V8_FLAGS, !sandbox && calls === 6 ? "--cet-compatible" : undefined);
        }
        return { pid: 1, output: [], signal: null, status: fault === "build-exit" || (!building && fault === "exit") ? 23 : 0,
          stdout: fault === "marker" ? "" : "snapshot-file compatible; marker=42 before eval",
          stderr: fault === "policy" ? "" : "cetrun: child policy shadowstack=0\n" +
            (!building && fault === "warning" ? "ignoring incompatible startup snapshot:" : ""),
          ...(!building && fault === "timeout" ? { error: new Error("ETIMEDOUT") } : {}) };
      });
      if (fault === "none") {
        run();
        assert.deepEqual(policies, sandbox ? ["off", "compat", "strict", "off", "compat", "strict"] :
          ["off", "compat", "strict", "off"]);
      } else assert.throws(run, /CET snapshot .* FAILED/);
      assert.ok(fixture);
      assert.equal(existsSync(fixture), false);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
}

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Usage (Node.js v24+): node scripts/gen-notice.ts [--check] [--root <dir>]
// --check reports stale notices without writing; --root selects a manifest root.

import { parseArgs } from "node:util";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { repoRoot } from "./build-common.ts";
import { HEADER, loadManifest, render as renderScoped } from "./notices.ts";

const SEP = "-".repeat(78);

interface Notice {
  component: string;
  text: string;
}

// Third-party source we ship as HEADERS that has no vendored license file of
// its own (its upstream license text, reproduced here for attribution).
const JSI_NOTICES: Notice[] = [
  {
    component: "facebook/hermes — JSI interface (src/jsi/jsi.{h,cpp}, jsi-inl.h, instrumentation.h)",
    text: `MIT License

Copyright (c) Facebook, Inc. and its affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`,
  },
];

// The Rust standard library, which libnode links in for Temporal (the
// deps/nodejs/deps/crates static library). It comes from the Rust toolchain,
// not deps/, so it has no vendored license file. The crate list is the
// toolchain's crates in that static library (`ar t libnode_crates.a`).
const RUST_STD_NOTICES: Notice[] = [
  {
    component:
      "Rust standard library, from the Rust toolchain: core, alloc, std, std_detect, " +
      "panic_unwind, unwind, and compiler_builtins, and the crates they use: addr2line, " +
      "adler2, cfg-if, gimli, hashbrown, libc, memchr, miniz_oxide, object, and rustc-demangle",
    text: `Copyright (c) The Rust Project Developers and the authors of the crates above.

Each of these crates is available under the MIT license below; most are also
available under the Apache License, Version 2.0, and memchr also under the
Unlicense. The Unicode tables in core are Copyright (c) Unicode, Inc., under the
Unicode License v3, which is reproduced with ICU's license below.
compiler_builtins includes code from LLVM's compiler-rt, under the Apache
License v2.0 with LLVM Exceptions.

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`,
  },
];
// The NOTICE.txt files: the license files found under each one's roots (the
// vendored third-party trees), plus its inline notices.
const NOTICES: { out: string; roots: string[]; inline: Notice[] }[] = [
  {
    out: path.join(repoRoot, "scripts", "nuget", "NOTICE.txt"),
    roots: ["deps/chromium", "deps/nodejs", "deps/asio", "deps/gn"],
    inline: JSI_NOTICES,
  },
  {
    out: path.join(repoRoot, "scripts", "nuget-libnode", "NOTICE.txt"),
    roots: ["deps/nodejs"],
    inline: RUST_STD_NOTICES,
  },
];

// A filename is a license notice if it matches this and is not source/script.
const LICENSE_NAME = /^(LICENSE|LICENCE|COPYING|COPYRIGHT)([._-].*)?$/i;
const NOT_LICENSE_EXT = /\.(cc|cpp|cxx|h|hpp|js|ts|py|pm|sh|rs|go|in|cmake|gn|gni)$/i;

// List vendored files via git (tracked + new-but-not-ignored), so freshly added
// license files are picked up before they are committed.
function vendoredFiles(roots: string[]): string[] {
  const run = (cmd: string): string[] =>
    execSync(cmd, { cwd: repoRoot, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 })
      .split(/\r?\n/)
      .filter((l) => l.length > 0);
  const tracked = run(`git ls-files -- ${roots.join(" ")}`);
  let untracked: string[] = [];
  try {
    untracked = run(`git ls-files --others --exclude-standard -- ${roots.join(" ")}`);
  } catch {
    /* no untracked; fine */
  }
  return Array.from(new Set([...tracked, ...untracked]));
}

// Discover every license file under the scanned roots, sorted for a stable,
// diff-able output.
function discoverLicenseFiles(roots: string[]): string[] {
  return vendoredFiles(roots)
    .filter((f) => {
      const base = path.basename(f);
      return LICENSE_NAME.test(base) && !NOT_LICENSE_EXT.test(base);
    })
    .sort((a, b) => a.localeCompare(b));
}

// Build the NOTICE.txt content from the header, the inline notices, and every
// discovered license file (verbatim).
function render(inline: Notice[], licenseFiles: string[]): string {
  const parts: string[] = [HEADER];
  for (const inl of inline) {
    parts.push(`${SEP}\n\nComponent: ${inl.component}\n\n${inl.text.trimEnd()}\n`);
  }
  for (const rel of licenseFiles) {
    const text = fs.readFileSync(path.join(repoRoot, rel), "utf-8").replace(/\r\n/g, "\n");
    const component = path.dirname(rel).replace(/\\/g, "/");
    parts.push(
      `${SEP}\n\nComponent: ${component}\nLicense file: ${rel.replace(/\\/g, "/")}\n\n${text.trimEnd()}\n`,
    );
  }
  return parts.join("\n");
}

function main(): void {
  const { values: args } = parseArgs({
    options: { check: { type: "boolean", default: false }, root: { type: "string" } },
    allowNegative: true,
  });

  let stale = false;
  const root = path.resolve(args.root ?? repoRoot);
  const manifest = loadManifest(root);
  for (const pkg of manifest.packages) {
    const output = path.join(root, pkg.notice);
    const content = renderScoped(manifest, pkg.id, root);
    if (args.check) {
      if (!fs.existsSync(output) || fs.readFileSync(output, "utf8") !== content) {
        console.error(`${pkg.notice} is STALE. Run node scripts/gen-notice.ts.`);
        stale = true;
      } else console.log(`${pkg.notice} is up to date.`);
    } else {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, content);
      console.log(`Wrote ${pkg.notice}.`);
    }
  }
  for (const notice of args.root ? [] : NOTICES) {
    const licenseFiles = discoverLicenseFiles(notice.roots);
    const content = render(notice.inline, licenseFiles);
    const count = notice.inline.length + licenseFiles.length;
    const name = path.relative(repoRoot, notice.out).replace(/\\/g, "/");

    if (args.check) {
      const current = fs.existsSync(notice.out)
        ? fs.readFileSync(notice.out, "utf-8").replace(/\r\n/g, "\n")
        : "";
      if (current.trimEnd() !== content.trimEnd()) {
        console.error(
          `${name} is STALE. Re-run \`node scripts/gen-notice.ts\` and commit the result.\n` +
            `(scanned ${count} third-party notices)`,
        );
        stale = true;
      } else {
        console.log(`${name} is up to date (${count} third-party notices).`);
      }
      continue;
    }

    fs.writeFileSync(notice.out, content, "utf-8");
    console.log(`Wrote ${name} (${count} third-party notices from ${licenseFiles.length} license files).`);
  }
  if (stale) process.exit(1);
}

try { main(); } catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Usage (Node.js v24+): node scripts/gen-notice.ts [--check] [--root <dir>]

import { parseArgs } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import { repoRoot } from "./build-common.ts";
import { loadManifest, render } from "./notices.ts";

function main(): void {
  const { values: args } = parseArgs({
    options: { check: { type: "boolean", default: false }, root: { type: "string" } },
    allowNegative: true,
  });
  const root = path.resolve(args.root ?? repoRoot);
  const manifest = loadManifest(root);
  let stale = false;
  for (const pkg of manifest.packages) {
    const output = path.join(root, pkg.notice);
    const content = render(manifest, pkg.id, root);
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
  if (stale) process.exitCode = 1;
}

try { main(); } catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ignoredSubtrees = ["docs", ".config/1espt"];
const trackedPaths = execFileSync("git", ["ls-files", "-z", "--with-tree=HEAD", "--", "*/package.json", ...ignoredSubtrees], {
  cwd: __dirname,
  encoding: "utf8",
}).split("\0");

// Each dot directory needs an explicit segment; using a wildcard keeps path names out of the glob syntax.
const hiddenDepth = trackedPaths.reduce((max, file) =>
  Math.max(max, file.split("/").slice(0, -1).filter(part => part.startsWith(".")).length), 1);
const hiddenDirectories = Array.from({ length: hiddenDepth }, (_, i) => "**/" + ".*/**/".repeat(i + 1));

const disallowedChangeTypes = ["major", "prerelease", "prepatch", "preminor", "premajor"];
const configFields = new Map([
  ["microsoft.javascript.v8", "v8jsi_version"],
  ["reactnative.v8jsi.windows", "version"],
]);

module.exports = {
  gitTags: false,
  generateChangelog: true,
  disallowedChangeTypes,
  groups: [
    {
      name: "legacy",
      include: ["src/legacy"],
      disallowedChangeTypes: [...disallowedChangeTypes, "minor"],
    },
  ],
  ignorePatterns: [
    // Keep only the root and src/legacy manifests discoverable, and ignore removed manifests too.
    "!(src)/**/package.json",
    "src/package.json",
    "src/!(legacy)/**/package.json",
    "src/legacy/*/**/package.json",
    ...hiddenDirectories.map(glob => `${glob}package.json`),
    "package-lock.json",
    ...ignoredSubtrees.flatMap(dir => ["**/", ...hiddenDirectories].map(glob => `${dir}/${glob}{*,.*}`)),
    "README.md",
    "Readme.md",
    "AGENTS.md",
    "CLAUDE.md",
    "CODEOWNERS",
    "*.gdnbaselines",
    ".gdnbaselines",
  ],
  hooks: {
    postbump(_packagePath, packageName, version) {
      const field = configFields.get(packageName);
      if (!field) throw new Error(`Unknown version carrier: ${packageName}`);

      const configPath = path.join(__dirname, "config.json");
      const text = fs.readFileSync(configPath, "utf8");
      const pattern = new RegExp(`("${field}"\\s*:\\s*")[^"]*(")`);
      if (!pattern.test(text)) throw new Error(`config.json has no "${field}" field to update`);
      fs.writeFileSync(configPath, text.replace(pattern, (_match, prefix, suffix) => `${prefix}${version}${suffix}`));
    },
  },
};

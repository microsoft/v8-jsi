// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { repoRoot } from "./build-common.ts";

const carriers = {
  v8: { file: "package.json", packageId: "Microsoft.JavaScript.V8" },
  legacy: { file: "src/legacy/package.json", packageId: "ReactNative.V8Jsi.Windows" },
} as const;
const configFieldByPackageId = {
  "Microsoft.JavaScript.V8": "v8jsi_version",
  "ReactNative.V8Jsi.Windows": "version",
} as const;
type Family = keyof typeof carriers;
type VersionChange = { family: Family; before: string; after: string };
const families = Object.keys(carriers) as Family[];
const marker = "V8JSI-Release-Branch:";
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-0)?$/;

interface ReleaseInfo {
  schema: 1;
  commit: string;
  isReleaseBuild: boolean;
  versionCommit: string | null;
  families: Family[];
  versions: Record<Family, string>;
}

class GitRepo {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  run(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8" });
  }

  versionAt(commit: string, file: string): string | undefined {
    if (!this.run("ls-tree", commit, "--", file)) return undefined;
    return parseCarrier(this.run("show", `${commit}:${file}`), file);
  }

  logFirstParent(start: string, ...files: string[]): string[] {
    return this.run("log", "--first-parent", "--format=%H", start, "--", ...files)
      .split(/\r?\n/).filter(Boolean);
  }
}

function parseCarrier(text: string, file: string): string {
  const { version } = JSON.parse(text);
  if (typeof version !== "string" || !versionPattern.test(version)) {
    throw new Error(`${file}: expected a version of the form X.Y.Z or X.Y.Z-0`);
  }
  return version;
}

function isVersionIncrease(before: string, after: string): boolean {
  const previous = versionPattern.exec(before)!;
  const next = versionPattern.exec(after)!;
  for (let part = 1; part <= 3; part++) {
    if (previous[part] !== next[part]) return BigInt(next[part]) > BigInt(previous[part]);
  }
  return previous[4] === "-0" && next[4] === undefined;
}

function findVersionCommit(repo: GitRepo): { commit: string | null; changed: VersionChange[] } {
  for (const commit of repo.logFirstParent("HEAD", ...families.map(family => carriers[family].file))) {
    const [, parent] = repo.run("rev-list", "--parents", "-n", "1", commit).trim().split(" ");
    if (!parent) continue;
    const changed = families.flatMap(family => {
      const { file } = carriers[family];
      const before = repo.versionAt(parent, file);
      const after = repo.versionAt(commit, file);
      return before !== undefined && after !== undefined && before !== after ?
        [{ family, before, after }] : [];
    });
    if (changed.length) return { commit, changed };
  }
  return { commit: null, changed: [] };
}

function computeVersion(repo: GitRepo, releaseMode: string): ReleaseInfo {
  if (repo.run("rev-parse", "--is-shallow-repository").trim() === "true") {
    throw new Error("Computing versions requires the full first-parent Git history");
  }
  const commit = repo.run("rev-parse", "HEAD").trim();
  const branch = (process.env.BUILD_SOURCEBRANCH ||
    repo.run("rev-parse", "--abbrev-ref", "HEAD").trim()).replace(/^refs\/heads\//, "");
  const markers = repo.run("show", "-s", "--format=%b", commit)
    .split(/\r?\n/).filter(line => line.startsWith(marker));
  const isReleaseBuild = branch === "main" && (releaseMode === "true" ||
    (releaseMode === "auto" && markers.length === 1 && markers[0] === `${marker} ${branch}`));
  const latest = findVersionCommit(repo);
  const releaseChanges = isReleaseBuild && latest.commit === commit ? latest.changed : [];
  for (const { family, before, after } of releaseChanges) {
    const { file } = carriers[family];
    let highest = before;
    for (const historicalCommit of repo.logFirstParent(`${commit}^`, file)) {
      const version = repo.versionAt(historicalCommit, file);
      if (version !== undefined && isVersionIncrease(highest, version)) highest = version;
    }
    if (!isVersionIncrease(highest, after)) {
      throw new Error(`${file}: release version ${after} must be greater than the highest previous version ${highest}`);
    }
  }
  const releaseFamilies = releaseChanges.map(({ family }) => family);
  const versions = {} as Record<Family, string>;
  for (const family of families) {
    const { file } = carriers[family];
    const version = repo.versionAt(commit, file);
    if (version === undefined) throw new Error(`${file}: version carrier is missing from HEAD`);
    const [, major, minor, patch, seed] = versionPattern.exec(version)!;
    if (releaseFamilies.includes(family)) {
      if (seed) throw new Error(`${file}: a release requires a version without a prerelease suffix`);
      versions[family] = version;
    } else {
      const nextPatch = BigInt(patch) + (seed ? 0n : 1n);
      versions[family] = `${major}.${minor}.${nextPatch}-g${commit.slice(0, 8)}`;
    }
  }
  return { schema: 1, commit, isReleaseBuild, versionCommit: latest.commit,
    families: releaseFamilies, versions };
}

function writeConfig(configPath: string, versions: ReleaseInfo["versions"]): void {
  let text = fs.readFileSync(configPath, "utf8");
  for (const family of families) {
    const field = configFieldByPackageId[carriers[family].packageId];
    const fieldPattern = new RegExp(`("${field}"\\s*:\\s*")[^"]*(")`);
    if (!fieldPattern.test(text)) {
      throw new Error(`config.json has no "${field}" field to update`);
    }
    text = text.replace(fieldPattern, (_match, prefix, suffix) => `${prefix}${versions[family]}${suffix}`);
  }
  fs.writeFileSync(configPath, text);
}

function main(): void {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      json: { type: "boolean" },
      write: { type: "boolean" },
      config: { type: "string" },
      "release-info": { type: "string" },
      "is-release-build": { type: "string", default: "auto" },
    },
  });
  if (values.help) {
    console.log([
      "Usage: node scripts/compute-version.ts [options]",
      "",
      "  --is-release-build <auto|true|false>  Detect or override the release marker on main (default: auto).",
      "  --write                              Stamp config.json.",
      "  --config <path>                      Config file to stamp (default: repo-root config.json).",
      "  --release-info <path>                With --write, also write release metadata to this path.",
      "  --json                               Print release metadata as JSON.",
      "  --help                               Show this help.",
    ].join("\n"));
    return;
  }
  const releaseMode = values["is-release-build"];
  if (!["auto", "true", "false"].includes(releaseMode)) {
    throw new Error("--is-release-build must be auto, true, or false");
  }
  const info = computeVersion(new GitRepo(repoRoot), releaseMode);
  const json = JSON.stringify(info, null, 2);
  if (values.write) {
    const configPath = path.resolve(values.config ?? path.join(repoRoot, "config.json"));
    const infoPath = values["release-info"] === undefined ? undefined : path.resolve(values["release-info"]);
    if (infoPath === configPath) throw new Error("Release metadata and config must use separate files");
    writeConfig(configPath, info.versions);
    if (infoPath !== undefined) fs.writeFileSync(infoPath, `${json}\n`);
  }
  if (values.json) {
    console.log(json);
  } else {
    for (const family of families) console.log(`${carriers[family].packageId}: ${info.versions[family]}`);
  }
}

main();

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Shared helpers for the v8-jsi build scripts. Imported by build.ts (the
// v8jsi/v8jsisb engine build over vcbuild.bat), sbox-build.ts (the Chromium
// sandbox binaries over gn/ninja), and libnode-build.ts (the libnode build and
// packages). Run with Node.js v24+ (TypeScript strip-types); import with the
// explicit ".ts" extension.
//
// This module is side-effect-free: no CLI parsing and no top-level execution, so
// any script can import it without triggering another's behavior.

import {
  execFileSync,
  execSync,
  type ExecSyncOptions,
} from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as https from "node:https";

// Repo root (this file lives in scripts/).
export const repoRoot = path.resolve(import.meta.dirname, "..");

export function shouldDeferCetTests(control: string | undefined, cetAvailable: boolean, runtimeOnly: boolean): boolean {
  return control === "1" && !cetAvailable && !runtimeOnly;
}

// DLL names are literals so C/C++ consumers and package staging share one source.
export type V8JsiNames = Record<
  "V8JSI_DLL_NAME" | "V8JSI_SB_DLL_NAME" | "V8SBHOST_DLL_NAME", string>;

export function readV8JsiNames(
  header = fs.readFileSync(path.join(repoRoot, "src/public/v8jsi_names.h"), "utf8"),
): V8JsiNames {
  const names = {} as V8JsiNames;
  for (const key of ["V8JSI_DLL_NAME", "V8JSI_SB_DLL_NAME", "V8SBHOST_DLL_NAME"] as const) {
    for (const wide of [false, true]) {
      const macro = `${key}${wide ? "_W" : ""}`;
      const definitions = header.split(/\r?\n/).filter((line) =>
        new RegExp(`^\\s*#\\s*define\\s+${macro}(?:\\s|$)`).test(line));
      const match = definitions.length === 1 && new RegExp(
        `^\\s*#\\s*define\\s+${macro}\\s+${wide ? "L" : ""}"([a-z0-9]+\\.dll)"\\s*$`,
      ).exec(definitions[0]);
      if (!match) throw new Error(`${macro} must be a single ${wide ? "wide " : ""}DLL name literal`);
      if (wide && names[key] !== match[1]) throw new Error(`${macro} does not match ${key}`);
      names[key] = match[1];
    }
  }
  if (new Set(Object.values(names)).size !== 3) throw new Error("DLL names must be distinct");
  return names;
}

// Called after staging, not just copying: aggregator jobs have no local binaries.
// Optional sandbox/host payloads must also match the published names.
export function checkV8JsiPayload(ridDir: string, names: V8JsiNames): void {
  const expected = names.V8JSI_DLL_NAME;
  const allowed = Object.values(names).flatMap((name) => [name, `${name}.lib`, `${name}.pdb`]);
  const entries = fs.existsSync(ridDir) ? fs.readdirSync(ridDir) : [];
  for (const file of entries) {
    if (/^v8jsi(?:[0-9]+)?(?:sb)?\.dll(?:\.(?:lib|pdb))?$|^v8jsi(?:sb)?\.(?:lib|pdb)$|^v8(?:sb)?host\.dll(?:\.(?:lib|pdb))?$/i.test(file) &&
        !allowed.includes(file)) {
      throw new Error(`Stale engine payload ${file} at ${ridDir}; expected ${Object.values(names).join(", ")}`);
    }
  }
  if (!fs.statSync(path.join(ridDir, expected), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing ${expected} at ${ridDir} (v8jsi_names.h)`);
  }
}

// =============================================================================
// BinSkim / NuGet constants
// =============================================================================

export const binskimPackageName = "Microsoft.CodeAnalysis.BinSkim";
export const binskimVersion = "4.4.9";
// Install BinSkim from the ms/react-native-public ADO feed, not nuget.org, which
// the locked-down CI pools blackhole. The feed proxies nuget.org via an
// authenticated upstream, so reaching it needs NuGetAuthenticate + the
// 'Nuget - ms/react-native-public' service connection. Override for local runs.
export const binskimNuGetSource =
  process.env.BINSKIM_NUGET_SOURCE ??
  "https://pkgs.dev.azure.com/ms/react-native/_packaging/react-native-public/nuget/v3/index.json";

export const nugetDownloadUrl =
  "https://dist.nuget.org/win-x86-commandline/latest/nuget.exe";

// =============================================================================
// Generic fs / process utilities
// =============================================================================

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function deleteDir(dirPath: string): void {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
}

export function run(
  command: string,
  args: string[],
  runOptions?: ExecSyncOptions,
): void {
  const cmdLine = [command, ...args].join(" ");
  console.log(`> ${cmdLine}`);
  try {
    execSync(cmdLine, { stdio: "inherit", ...runOptions });
  } catch (error: unknown) {
    const exitCode =
      error && typeof error === "object" && "status" in error
        ? (error as { status: number }).status
        : 1;
    console.error(`Command failed with exit code: ${exitCode}`);
    process.exit(exitCode || 1);
  }
}

// Prepend a directory to the EXISTING path variable in place. Windows stores it
// as "Path"; assigning env.PATH on a copied env object would add a second,
// conflicting key that shadows the real one (dropping System32, so cmd.exe and
// vcbuild can't be found).
export function prependToPath(env: NodeJS.ProcessEnv, dir: string): void {
  const pathKey =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
  env[pathKey] = `${dir};${env[pathKey] ?? ""}`;
}

// =============================================================================
// Python interpreter selection
// =============================================================================

// vcbuild.bat (tools\msvs\find_python.cmd) and the Chromium gn/ninja build
// (script_executable = "python.exe") run the first python.exe on PATH, and the
// Node.js `configure` script rejects any Python outside its acceptable_pythons
// list. The CI images float the PATH Python on python.org's latest release,
// which can move past that list (3.15.0 did). ensureSupportedPython keeps the
// PATH Python when configure accepts it; otherwise it puts the best accepted
// interpreter from the PEP 514 registry or the Azure Pipelines tool cache first
// on PATH for the child build.

export interface PythonInterpreter {
  exe: string;
  version: [major: number, minor: number, micro: number];
  // sysconfig.get_platform(): "win-amd64", "win-arm64", or "win32".
  platform: string;
}

// Read the [major, minor] pairs from configure's `acceptable_pythons = (...)`,
// either the single-line or the multi-line form.
export function parseAcceptablePythons(
  configureText: string,
): Array<[number, number]> {
  const start = configureText.indexOf("acceptable_pythons");
  const open = start < 0 ? -1 : configureText.indexOf("(", start);
  if (open < 0) {
    throw new Error("acceptable_pythons not found in deps/nodejs/configure");
  }
  let depth = 0;
  let end = open;
  for (; end < configureText.length; end++) {
    const ch = configureText[end];
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) break;
  }
  const versions = [
    ...configureText
      .slice(open, end + 1)
      .matchAll(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/g),
  ].map((m): [number, number] => [Number(m[1]), Number(m[2])]);
  if (versions.length === 0) {
    throw new Error("acceptable_pythons in deps/nodejs/configure is empty");
  }
  return versions;
}

export function isAcceptedPython(
  python: PythonInterpreter,
  acceptable: Array<[number, number]>,
): boolean {
  return acceptable.some(
    ([major, minor]) =>
      python.version[0] === major && python.version[1] === minor,
  );
}

// Prefer an interpreter native to the machine (no emulation, and configure's
// host-arch detection stays trivially correct), then the newest version.
export function pickPython(
  candidates: PythonInterpreter[],
  acceptable: Array<[number, number]>,
  nativePlatform: string,
): PythonInterpreter | undefined {
  const isNative = (p: PythonInterpreter) => Number(p.platform === nativePlatform);
  return candidates
    .filter((p) => isAcceptedPython(p, acceptable))
    .sort(
      (a, b) =>
        isNative(b) - isNative(a) ||
        b.version[0] - a.version[0] ||
        b.version[1] - a.version[1] ||
        b.version[2] - a.version[2],
    )[0];
}

export function nativePythonPlatform(): string {
  const arch = (
    process.env.PROCESSOR_ARCHITEW6432 ??
    process.env.PROCESSOR_ARCHITECTURE ??
    "AMD64"
  ).toUpperCase();
  if (arch === "ARM64") return "win-arm64";
  if (arch === "X86") return "win32";
  return "win-amd64";
}

function probePython(exe: string): PythonInterpreter | undefined {
  try {
    const out = execFileSync(
      exe,
      [
        "-c",
        "import sys, sysconfig; print(*sys.version_info[:3], sysconfig.get_platform())",
      ],
      {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 30_000,
        windowsHide: true,
      },
    );
    const m = /^(\d+) (\d+) (\d+) (\S+)/.exec(out.trim());
    if (!m) return undefined;
    return {
      exe,
      version: [Number(m[1]), Number(m[2]), Number(m[3])],
      platform: m[4],
    };
  } catch {
    return undefined;
  }
}

// The Microsoft Store "python.exe" app-execution alias is a stub, not CPython.
function isStoreAlias(exe: string): boolean {
  return /\\WindowsApps\\/i.test(exe);
}

function pathPythons(env: NodeJS.ProcessEnv): string[] {
  try {
    return execFileSync("where.exe", ["python.exe"], {
      encoding: "utf-8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// PEP 514: <hive>\Software\Python\PythonCore\<tag>\InstallPath (default value).
function registryPythons(): string[] {
  const roots = [
    "HKCU\\Software\\Python\\PythonCore",
    "HKLM\\SOFTWARE\\Python\\PythonCore",
    "HKLM\\SOFTWARE\\WOW6432Node\\Python\\PythonCore",
  ];
  const exes: string[] = [];
  for (const root of roots) {
    let out: string;
    try {
      out = execFileSync("reg.exe", ["query", root, "/s", "/ve"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      continue;
    }
    let key = "";
    for (const line of out.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line)) {
        key = line.trim();
        continue;
      }
      const value = /\sREG_(?:EXPAND_)?SZ\s+(.+)$/.exec(line)?.[1]?.trim();
      if (value && /\\InstallPath$/i.test(key)) {
        exes.push(path.join(value, "python.exe"));
      }
    }
  }
  return exes;
}

// Azure Pipelines tool cache layout: <root>\Python\<version>\<arch>\python.exe.
function toolCachePythons(env: NodeJS.ProcessEnv): string[] {
  const roots = [
    env.AGENT_TOOLSDIRECTORY,
    env.RUNNER_TOOL_CACHE,
    "C:\\ToolCache",
    "C:\\hostedtoolcache\\windows",
  ].filter((r): r is string => !!r);
  const exes: string[] = [];
  for (const root of roots) {
    const pythonDir = path.join(root, "Python");
    if (!fs.existsSync(pythonDir)) continue;
    for (const version of fs.readdirSync(pythonDir)) {
      const versionDir = path.join(pythonDir, version);
      if (!fs.statSync(versionDir).isDirectory()) continue;
      for (const arch of fs.readdirSync(versionDir)) {
        exes.push(path.join(versionDir, arch, "python.exe"));
      }
    }
  }
  return exes;
}

function describePython(p: PythonInterpreter): string {
  return `Python ${p.version.join(".")} (${p.platform}) at ${p.exe}`;
}

// Make `env` resolve python.exe to an interpreter that Node.js configure
// accepts. Throws if none is installed.
export function ensureSupportedPython(env: NodeJS.ProcessEnv): void {
  const configurePath = path.join(repoRoot, "deps", "nodejs", "configure");
  const acceptable = parseAcceptablePythons(
    fs.readFileSync(configurePath, "utf-8"),
  );
  const acceptedList = acceptable.map((v) => v.join(".")).join(", ");

  const onPath = pathPythons(env);
  const first = onPath[0];
  const current =
    first && !isStoreAlias(first) ? probePython(first) : undefined;
  if (current && isAcceptedPython(current, acceptable)) {
    console.log(`Using ${describePython(current)} (from PATH)`);
    return;
  }

  const seen = new Set<string>();
  const candidates: PythonInterpreter[] = [];
  for (const exe of [
    ...onPath,
    ...registryPythons(),
    ...toolCachePythons(env),
  ]) {
    const key = path.resolve(exe).toLowerCase();
    if (seen.has(key) || isStoreAlias(exe) || !fs.existsSync(exe)) continue;
    seen.add(key);
    const probed = probePython(exe);
    if (probed) candidates.push(probed);
  }

  const reason = current
    ? `PATH python.exe is Python ${current.version.join(".")}`
    : "no usable python.exe on PATH";
  // An arm64 interpreter runs only on an ARM64 machine, which an emulated x64
  // Node.js process cannot see in its own environment.
  const nativePlatform = candidates.some((p) => p.platform === "win-arm64")
    ? "win-arm64"
    : nativePythonPlatform();
  const pick = pickPython(candidates, acceptable, nativePlatform);
  if (!pick) {
    throw new Error(
      `${reason}, and no other installed Python is accepted by Node.js ` +
        `configure (accepted: ${acceptedList}). Install one of those versions ` +
        `(scripts\\install-prerequisites.ps1, python.org, or the Azure Pipelines ` +
        `tool cache) or put it first on PATH.`,
    );
  }
  console.log(
    `${reason}; Node.js configure accepts ${acceptedList}. ` +
      `Using ${describePython(pick)}`,
  );
  prependToPath(env, path.dirname(pick.exe));
}

export function copyFile(
  fileName: string,
  sourcePath: string,
  targetPath: string,
  optional = false,
): void {
  ensureDir(targetPath);
  const sourceFile = path.join(sourcePath, fileName);
  const targetFile = path.join(targetPath, fileName);

  if (optional && !fs.existsSync(sourceFile)) {
    console.log(`Skipping copy of ${fileName} (file not found, optional)`);
    return;
  }

  fs.copyFileSync(sourceFile, targetFile);
}

export function downloadFile(url: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    ensureDir(path.dirname(destPath));
    const file = fs.createWriteStream(destPath);

    const request = (requestUrl: string) => {
      https
        .get(requestUrl, (response) => {
          // Follow redirects
          if (
            response.statusCode &&
            response.statusCode >= 300 &&
            response.statusCode < 400 &&
            response.headers.location
          ) {
            file.close();
            fs.unlinkSync(destPath);
            request(response.headers.location);
            return;
          }

          if (response.statusCode !== 200) {
            file.close();
            fs.unlinkSync(destPath);
            reject(new Error(`Download failed with status ${response.statusCode}`));
            return;
          }

          response.pipe(file);
          file.on("finish", () => {
            file.close();
            resolve();
          });
        })
        .on("error", (err) => {
          file.close();
          fs.unlinkSync(destPath);
          reject(err);
        });
    };

    request(url);
  });
}

export async function ensureNuGet(toolsPath: string): Promise<string> {
  // Check tools directory first
  const localNuget = path.join(toolsPath, "nuget.exe");
  if (fs.existsSync(localNuget)) {
    return localNuget;
  }

  // Check PATH
  try {
    const result = execSync("where nuget.exe", { encoding: "utf-8" }).trim();
    if (result) {
      return result.split("\n")[0].trim();
    }
  } catch {
    // Not on PATH
  }

  // Download
  console.log("Downloading nuget.exe...");
  await downloadFile(nugetDownloadUrl, localNuget);
  console.log(`Downloaded nuget.exe to ${localNuget}`);
  return localNuget;
}

export function nasmRequiredForTarget(targetArch: string): boolean {
  return targetArch === "x64" || targetArch === "x86";
}

// Ensure NASM is available and return the directory containing nasm.exe.
// CI uses only the image's installation; developers follow find_nasm.cmd's order.
// Callers skip this only for ARM64 targets, regardless of the host architecture.
export function ensureNasm(
  env: NodeJS.ProcessEnv,
  exists: (exe: string) => boolean = fs.existsSync,
  probe: (exe: string) => string = (exe) => execFileSync(exe, ["-v"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
  }),
): string {
  const envValue = (name: string): string | undefined =>
    env[Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase()) ?? name];
  const ci = /^true$/i.test(envValue("TF_BUILD") ?? "");
  const localAppData = envValue("LOCALAPPDATA");
  const folders = [
    ...(!ci ? (envValue("PATH") ?? "").split(";").filter(Boolean) : []),
    ...[envValue("ProgramFiles"), envValue("ProgramFiles(x86)")]
      .filter((p): p is string => !!p).map((p) => path.join(p, "NASM")),
    ...(!ci && localAppData ? [path.join(localAppData, "bin", "NASM")] : []),
  ];
  const exe = folders.map((p) => path.join(p.replace(/^"(.*)"$/, "$1"), "nasm.exe"))
    .find(exists);
  if (!exe) {
    throw new Error(ci
      ? "NASM is missing from the CI image; check .ado/image/windows-2025-1espt-x64.json."
      : "NASM is missing. Run scripts\\install-prerequisites.ps1 or " +
        "winget install --id NASM.NASM --exact --source winget.");
  }
  let version: string;
  try {
    version = probe(exe).trim();
    if (!version) throw new Error("empty version output");
  } catch (error) {
    throw new Error(`NASM version probe failed (${exe} -v): ${error}`);
  }
  console.log(`Using NASM at ${exe}: ${version}`);
  return path.dirname(exe);
}

// =============================================================================
// Visual Studio toolchain discovery (vswhere / dumpbin)
// =============================================================================

// Locate vswhere.exe (ships under Program Files (x86) regardless of VS edition).
// Returns undefined if it is not installed.
export function vswhereExe(): string | undefined {
  const programFilesX86 =
    process.env["ProgramFiles(x86)"] ??
    process.env["ProgramFiles"] ??
    "C:\\Program Files (x86)";
  const vswhere = path.join(
    programFilesX86,
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  return fs.existsSync(vswhere) ? vswhere : undefined;
}

// Compare only parseable MSVC versions numerically, not in discovery order.
export function pickNewestMsvcTool(paths: string[]): string | undefined {
  const candidates = paths.flatMap((file) => {
    const match = /[\\/]MSVC[\\/](\d+\.\d+\.\d+)[\\/]/i.exec(file);
    return match ? [{ file, version: match[1].split(".").map(Number) }] : [];
  });
  candidates.sort((a, b) => {
    const av = a.version, bv = b.version;
    return bv[0] - av[0] || bv[1] - av[1] || bv[2] - av[2];
  });
  return candidates[0]?.file;
}

// Prefer VCToolsInstallDir (the linking toolset in a developer prompt), then
// vswhere's default toolset, newest discovered MSVC, and PATH. Cache the lookup.
let cachedDumpbin: string | undefined;
export function findDumpbin(): string {
  if (cachedDumpbin) return cachedDumpbin;

  const tool = path.join("bin", "Hostx64", "x64", "dumpbin.exe");
  if (process.env.VCToolsInstallDir) {
    const candidate = path.join(process.env.VCToolsInstallDir, tool);
    if (fs.existsSync(candidate)) return cachedDumpbin = candidate;
  }
  const vswhere = vswhereExe();
  if (vswhere) {
    try {
      const installation = (requires: string) => execSync(
        `"${vswhere}" -latest -products * ${requires} -property installationPath`,
        { encoding: "utf8" },
      ).trim();
      const root = installation("-requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64")
        || installation("");
      if (root) {
        const versionFile = path.join(root, "VC", "Auxiliary", "Build", "Microsoft.VCToolsVersion.default.txt");
        const version = fs.readFileSync(versionFile, "utf8").trim();
        const candidate = path.join(root, "VC", "Tools", "MSVC", version, tool);
        if (fs.existsSync(candidate)) return cachedDumpbin = candidate;
      }
    } catch {
      // Missing default toolset; try the newest discovered MSVC next.
    }
  }
  if (vswhere) {
    try {
      const out = execSync(
        `"${vswhere}" -latest -products * -find "**\\Hostx64\\x64\\dumpbin.exe"`,
        { encoding: "utf8" },
      );
      const newest = pickNewestMsvcTool(out.split(/\r?\n/).map((l) => l.trim())
        .filter((l) => l.length > 0 && fs.existsSync(l)));
      if (newest) return cachedDumpbin = newest;
    } catch {
      // Fall through to the PATH lookup.
    }
  }

  try {
    const onPath = execSync("where dumpbin.exe", { encoding: "utf-8" })
      .split(/\r?\n/)
      .find((l: string) => l.trim().length > 0)
      ?.trim();
    if (onPath && fs.existsSync(onPath)) {
      cachedDumpbin = onPath;
      return onPath;
    }
  } catch {
    // Not on PATH either.
  }

  throw new Error(
    "dumpbin.exe not found (install the Visual Studio C++ tools or run from a VS developer prompt).",
  );
}

// Validate dumpbin /headers without loading the binary (including cross-arch PEs).
export function checkCetHeaders(headers: string, expected: boolean, binary: string, dumpbin = "dumpbin"): void {
  if (!/^\s*FILE HEADER VALUES\s*$/m.test(headers)) {
    throw new Error(`CET header gate: invalid dumpbin /headers output for ${binary}\ndumpbin: ${dumpbin}`);
  }
  let block: "optional" | "debug" | undefined;
  let listIndent: number | undefined;
  let recognized = false;
  let actual = false;
  const characteristics: string[] = [];
  const debugRows: string[] = [];
  const banner = headers.match(/^Microsoft \(R\) COFF\/PE Dumper Version[^\r\n]*/m)?.[0];
  for (const line of headers.split(/\r?\n/)) {
    const text = line.trim();
    const indent = line.length - line.trimStart().length;
    if (text === "OPTIONAL HEADER VALUES" || text === "Debug Directories") {
      block = text === "OPTIONAL HEADER VALUES" ? "optional" : "debug";
      listIndent = undefined;
      continue;
    }
    if (text && indent === 0) block = undefined;
    // Keep table rows (including unknown types from older readers), not sections.
    if (block === "debug" && debugRows.length < 8 &&
        /^\s+[0-9A-Fa-f]+\s+\S+\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]+(?:\s|$)/.test(line)) {
      debugRows.push(text);
    }
    const list = /^\s+[0-9A-Fa-f]+ (DLL characteristics|extended DLL characteristics)\s*$/.exec(line);
    if ((block === "optional" && list?.[1] === "DLL characteristics") ||
        (block === "debug" && list?.[1] === "extended DLL characteristics")) {
      recognized = true;
      listIndent = indent;
      characteristics.push(line);
      continue;
    }
    // List entries are indented beneath their numeric characteristics value.
    // A blank line, next field, or section heading ends the list.
    if (!text || (listIndent !== undefined && indent <= listIndent)) listIndent = undefined;
    if (listIndent !== undefined) {
      if (characteristics.length < 24) characteristics.push(line);
      if (text === "CET compatible") actual = true;
    }
  }
  if (!recognized) {
    throw new Error(`CET header gate: no recognizable DLL characteristics block in dumpbin /headers output for ${binary}\ndumpbin: ${dumpbin}`);
  }
  if (actual !== expected) {
    const details = [
      `dumpbin: ${dumpbin}`,
      ...(banner ? [banner] : []),
      `Characteristics: ${characteristics.map((line) => line.trim()).join("; ")}`,
      ...(debugRows.length ? ["Debug Directories (Time Type Size RVA Pointer):", ...debugRows] : []),
    ];
    throw new Error(`CET header gate: ${binary} must ${expected ? "" : "NOT "}be CET compatible\n${details.join("\n")}`);
  }
}

// Parse a PE's exported symbol names via `dumpbin /EXPORTS`. The export table is
// the region between the "ordinal hint RVA name" header and the "Summary"
// section; rows look like "    1    0 00001000 napi_foo = napi_foo" (ordinal,
// hex hint, 8-hex-digit RVA, name [, " = " forwarder/demangled]). Bounding the
// scan + requiring an 8-hex RVA avoids matching dumpbin's own summary lines
// ("... date stamp", "number of functions/names").
export function dumpbinExportNames(filePath: string): string[] {
  const dumpbin = findDumpbin();
  // libnode.dll exports V8, OpenSSL, and ICU too: tens of megabytes of text.
  const out = execSync(`"${dumpbin}" /EXPORTS "${filePath}"`, {
    encoding: "utf-8",
    maxBuffer: 512 * 1024 * 1024,
  });
  const rowRe = /^\s+\d+\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]{8}\s+(\S+)/;
  const names: string[] = [];
  let inTable = false;
  for (const line of out.split(/\r?\n/)) {
    if (/^\s*ordinal\s+hint\s+RVA\s+name/.test(line)) {
      inTable = true;
      continue;
    }
    if (/^\s*Summary\b/.test(line)) break;
    if (!inTable) continue;
    const m = rowRe.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

// The CRT-related lines from a PE's `dumpbin /DEPENDENTS`. Hybrid CRT means the
// only shared runtime is the UCRT (api-ms-win-crt-* / ucrtbase.dll); a violation
// is any vcruntime140 / msvcp140 import (App-CRT must be statically private).
export function crtDependencyLines(filePath: string): string[] {
  const dumpbin = findDumpbin();
  const out = execSync(`"${dumpbin}" /DEPENDENTS "${filePath}"`, {
    encoding: "utf-8",
  });
  const crtRe = /vcruntime|msvcp|ucrtbase|api-ms-win-crt|ucrt/i;
  return out
    .split(/\r?\n/)
    .map((l: string) => l.trim())
    .filter((l: string) => crtRe.test(l));
}

// =============================================================================
// BinSkim
// =============================================================================

// Install (if needed) and locate BinSkim.exe. Shared by the v8jsi and sandbox
// BinSkim gates.
export async function ensureBinSkimExe(toolsPath: string): Promise<string> {
  const nugetExe = await ensureNuGet(toolsPath);
  const binskimDir = path.join(toolsPath, "binskim");

  // Install BinSkim if not present
  const binskimPkgDir = path.join(
    binskimDir,
    `${binskimPackageName}.${binskimVersion}`,
  );
  if (!fs.existsSync(binskimPkgDir)) {
    run(`"${nugetExe}"`, [
      "install",
      binskimPackageName,
      "-Version",
      binskimVersion,
      "-Source",
      `"${binskimNuGetSource}"`,
      "-OutputDirectory",
      `"${binskimDir}"`,
      "-NonInteractive",
    ]);
  }

  // Find BinSkim.exe
  const toolsDir = path.join(binskimPkgDir, "tools");
  if (fs.existsSync(toolsDir)) {
    for (const runtime of fs.readdirSync(toolsDir)) {
      const candidate = path.join(toolsDir, runtime, "win-x64", "BinSkim.exe");
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  console.error("BinSkim.exe not found in installed package");
  process.exit(1);
}

// Run BinSkim over `files`, evaluate the SARIF against `acceptedRules`, and
// return whether the scan is clean (no unaccepted findings). Does not exit; the
// caller decides how to aggregate pass/fail across binaries.
export function analyzeBinSkim(
  binskimExe: string,
  files: string[],
  sarifPath: string,
  label: string,
  acceptedRules: Set<string>,
): boolean {
  const fileArgs = files.map((f) => `"${f}"`).join(" ");
  if (fs.existsSync(sarifPath)) {
    fs.rmSync(sarifPath);
  }

  // BinSkim exits non-zero when it reports any failing result, so capture the
  // SARIF and decide pass/fail ourselves against the accepted-residuals list.
  const cmdLine = [
    `"${binskimExe}"`,
    "analyze",
    "--config",
    "default",
    "--output",
    `"${sarifPath}"`,
    "--ignorePdbLoadError",
    "--ignorePELoadErrors",
    "True",
    "--hashes",
    "--disable-telemetry",
    "True",
    fileArgs,
  ].join(" ");
  console.log(`> ${cmdLine}`);
  try {
    execSync(cmdLine, { stdio: "inherit" });
  } catch {
    // Non-zero exit means findings were reported; the SARIF below is the source
    // of truth for whether any are unaccepted.
  }

  if (!fs.existsSync(sarifPath)) {
    console.error(`BinSkim produced no SARIF output at ${sarifPath}`);
    return false;
  }

  const sarif = JSON.parse(fs.readFileSync(sarifPath, "utf-8"));
  const breaking: string[] = [];
  const accepted: string[] = [];
  for (const sarifRun of sarif.runs ?? []) {
    // Rule default levels, used when a result omits an explicit level.
    const ruleLevels = new Map<string, string>();
    for (const rule of sarifRun.tool?.driver?.rules ?? []) {
      if (rule.id && rule.defaultConfiguration?.level) {
        ruleLevels.set(rule.id, rule.defaultConfiguration.level);
      }
    }
    for (const result of sarifRun.results ?? []) {
      const ruleId: string = result.ruleId ?? "<unknown>";
      // BinSkim only emits failing results by default; treat absent level via
      // the rule default, then SARIF's "warning" default.
      const level: string =
        result.level ?? ruleLevels.get(ruleId) ?? "warning";
      const where =
        result.locations?.[0]?.physicalLocation?.artifactLocation?.uri ??
        "<binary>";
      const line = `${ruleId} (${level}) - ${where}`;
      if (acceptedRules.has(ruleId)) {
        accepted.push(line);
      } else if (level === "error" || level === "warning") {
        breaking.push(line);
      }
    }
  }

  if (accepted.length > 0) {
    console.log(
      `\nBinSkim ${label}: ${accepted.length} accepted residual finding(s) ` +
        `(rationale in the accepted-rules set passed by the caller):`,
    );
    for (const a of accepted) {
      console.log(`  - ${a}`);
    }
  }
  if (breaking.length > 0) {
    console.error(`\nBinSkim FAILED (${label}): ${breaking.length} unaccepted finding(s):`);
    for (const b of breaking) {
      console.error(`  - ${b}`);
    }
    console.error(
      "\nIf a finding is a genuine fix, address it at the source; if it is a " +
        "vetted residual, add it to .ado/guardian/sdl/.gdnsuppress and to the " +
        "accepted-rules set for this binary.",
    );
    return false;
  }
  console.log(`\nBinSkim OK (${label}): no unaccepted findings.`);
  return true;
}

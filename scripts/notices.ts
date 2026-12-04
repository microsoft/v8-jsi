// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { repoRoot } from "./build-common.ts";

interface Text { file: string; encoding?: "utf-8" | "windows-1252"; start?: string; end?: string }
export interface Component {
  id: string; name: string; license: string; paths?: string[]; texts: Text[]; in: string[]; evidence?: string;
}
export interface Manifest {
  aliases: Record<string, string[]>;
  projectOwned: string[];
  ignore: { path: string; reason: string }[];
  components: Component[];
  packages: { id: string; notice: string; contents: string[] }[];
}
const targets = new Set(["v8jsi.dll", "v8jsi2.dll", "v8jsi2sb.dll", "sbox.exe", "v8sbhost.dll",
  "mkv8snapshot.exe", "libnode.dll", "libnode.so", "libnode.dylib", "legacy-sources", "v8-sources", "libnode-headers"]);
const lf = (text: string) => text.replace(/\r\n?/g, "\n");
const ordinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const fail = (message: string): never => { throw new Error(message); };
const relative = (file: string) => typeof file === "string" && !!file && !file.includes("\\") &&
  !file.startsWith("/") && !file.includes(":") && !file.split("/").some(part => part === ".." || part === ".");
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !/[\r\n]/.test(value);
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonempty) && new Set(value).size === value.length;
}
function expand(manifest: Manifest, names: readonly string[]): string[] {
  return [...new Set(names.flatMap(name => manifest.aliases[name] ?? [name]))];
}
function textAt(root: string, text: Text): string {
  const decoded = new TextDecoder(text.encoding ?? "utf-8", { fatal: true })
    .decode(fs.readFileSync(path.join(root, text.file)));
  if (decoded.includes("\ufffd")) fail(`Replacement character in text: ${text.file}`);
  const lines = lf(decoded).split("\n");
  if (text.start === undefined) return lines.join("\n");
  const start = lines.findIndex(line => line.includes(text.start!));
  const end = lines.findIndex((line, index) => index >= start && line.includes(text.end!));
  if (start < 0 || end < start) fail(`Missing excerpt markers: ${text.file}`);
  return lines.slice(start, end + 1).join("\n");
}

export function loadManifest(root = repoRoot): Manifest {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "scripts/notices/notices.json"), "utf8"));
  validate(manifest, root);
  return manifest;
}

export function sourceOwner(manifest: Manifest, source: string): Component | "project" | "ignore" | undefined {
  const rules = [
    ...manifest.components.flatMap(component => (component.paths ?? []).map(fragment => ({ fragment, owner: component }))),
    ...manifest.projectOwned.map(fragment => ({ fragment, owner: "project" as const })),
    ...manifest.ignore.map(rule => ({ fragment: rule.path, owner: "ignore" as const })),
  ].filter(rule => source.toLowerCase().startsWith(rule.fragment.toLowerCase()))
    .sort((a, b) => b.fragment.length - a.fragment.length);
  if (rules[0] && rules[1]?.fragment.length === rules[0].fragment.length) fail(`Ambiguous ownership: ${source}`);
  const rule = rules[0];
  if (rule && /(?:^|\/)third[-_]party\//i.test(source.slice(rule.fragment.length))) return undefined;
  return rule?.owner;
}

export function validate(manifest: Manifest, root = repoRoot): void {
  if (!manifest || !manifest.aliases || typeof manifest.aliases !== "object" || Array.isArray(manifest.aliases) ||
      !strings(manifest.projectOwned) || !Array.isArray(manifest.ignore) ||
      !Array.isArray(manifest.components) || !Array.isArray(manifest.packages)) fail("Invalid manifest structure");
  for (const [alias, members] of Object.entries(manifest.aliases)) {
    if (!/^@[a-z][a-z0-9-]*$/.test(alias) || !strings(members) || !members.length ||
        members.some(member => !targets.has(member))) fail(`Invalid alias: ${alias}`);
  }
  const membership = (names: string[]) => strings(names) && names.every(name => targets.has(name) || Object.hasOwn(manifest.aliases, name));
  const ids = new Set<string>();
  const fragments: string[] = [...manifest.projectOwned];
  for (const rule of manifest.ignore) {
    if (!rule || !relative(rule.path) || !nonempty(rule.reason)) fail("Invalid ignore rule");
    fragments.push(rule.path);
  }
  for (const component of manifest.components) {
    if (!component || !/^[a-z][a-z0-9-]*$/.test(component.id) || ids.has(component.id) ||
        !nonempty(component.name) || !nonempty(component.license)) fail(`Invalid component: ${component?.id}`);
    ids.add(component.id);
    if (!membership(component.in) || !component.in.length) fail(`Invalid membership: ${component.id}`);
    if ((component.paths !== undefined && !strings(component.paths)) ||
        (!component.paths?.length && !nonempty(component.evidence)) ||
        (component.evidence !== undefined && !nonempty(component.evidence))) fail(`Missing paths/evidence: ${component.id}`);
    fragments.push(...component.paths ?? []);
    if (!Array.isArray(component.texts) || !component.texts.length) fail(`Missing texts: ${component.id}`);
    for (const text of component.texts) {
      if (!text || !relative(text.file) ||
          (text.encoding !== undefined && text.encoding !== "utf-8" && text.encoding !== "windows-1252") ||
          ((text.start !== undefined || text.end !== undefined) &&
          (!nonempty(text.start) || !nonempty(text.end)))) fail(`Invalid text: ${component.id}`);
      if (!textAt(root, text).trim()) fail(`Empty text: ${text.file}`);
    }
    if (component.license.includes("Apache-2.0")) {
      for (const fragment of component.paths ?? []) {
        const directory = path.join(root, fragment);
        if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) continue;
        for (const file of fs.readdirSync(directory).filter(file => /^NOTICE(?:\.[^/]+)?$/i.test(file))) {
          const notice = path.posix.join(fragment, file);
          if (!component.texts.some(text => text.file === notice && text.start === undefined)) fail(`Missing Apache NOTICE: ${notice}`);
        }
      }
    }
  }
  if (fragments.some(fragment => !relative(fragment)) ||
      new Set(fragments.map(fragment => fragment.toLowerCase())).size !== fragments.length) fail("Invalid or ambiguous ownership paths");
  const packages = new Set<string>(), outputs = new Set<string>();
  for (const pkg of manifest.packages) {
    if (!pkg || !nonempty(pkg.id) || !/^[a-z0-9_.-]+$/i.test(pkg.id) || packages.has(pkg.id.toLowerCase()) || !relative(pkg.notice) ||
        outputs.has(pkg.notice.toLowerCase()) || !membership(pkg.contents)) fail(`Invalid package: ${pkg?.id}`);
    packages.add(pkg.id.toLowerCase()); outputs.add(pkg.notice.toLowerCase());
    for (const target of expand(manifest, pkg.contents)) {
      // The snapshot tool loads the engine dynamically and has no third-party implementation.
      if (target !== "mkv8snapshot.exe" &&
          !manifest.components.some(component => expand(manifest, component.in).includes(target))) fail(`Uncovered target: ${target}`);
    }
  }
  for (const component of manifest.components) {
    for (const target of expand(manifest, component.in)) {
      if (!manifest.packages.some(pkg => expand(manifest, pkg.contents).includes(target))) fail(`Unpackaged target: ${target}`);
    }
  }
  const sources = path.join(root, "src/legacy/sources.json");
  if (manifest.packages.some(pkg => expand(manifest, pkg.contents).includes("legacy-sources"))) {
    if (!fs.existsSync(sources)) fail("Missing shipped-source manifest: src/legacy/sources.json");
    const files: { path: string; packagePath?: string }[] = JSON.parse(fs.readFileSync(sources, "utf8")).files;
    for (const file of files.filter(file => file.packagePath)) {
      const owner = sourceOwner(manifest, file.path);
      if (!owner || (typeof owner !== "string" && !expand(manifest, owner.in).includes("legacy-sources"))) fail(`Uncovered shipped source: ${file.path}`);
    }
  }
}

export function componentsFor(manifest: Manifest, contents: readonly string[]): Component[] {
  const selected = expand(manifest, contents);
  return manifest.components.filter(component => expand(manifest, component.in).some(target => selected.includes(target)))
    .sort((a, b) => ordinal(a.name.toLowerCase(), b.name.toLowerCase()) || ordinal(a.id, b.id));
}

export function classifySources(manifest: Manifest, sources: readonly string[]): { components: Component[]; findings: string[] } {
  const components = new Set<Component>(), findings: string[] = [];
  for (const source of new Set(sources.map(source => source.replaceAll("\\", "/")))) {
    const owner = sourceOwner(manifest, source);
    if (owner && typeof owner !== "string") components.add(owner);
    else if (!owner && /^deps\/|(?:^|\/)third[-_]party\//i.test(source)) {
      findings.push(`unlisted third-party source: ${source}; list its component (or an ignore with a reason) in scripts/notices/notices.json`);
    }
  }
  return { components: [...components], findings };
}

export function binaryForPdb(manifest: Manifest, pdb: string): string {
  const name = path.posix.basename(pdb.replaceAll("\\", "/")).replace(/\.pdb$/i, "").toLowerCase();
  const binaries = [...new Set(expand(manifest, manifest.packages.flatMap(pkg => pkg.contents))
    .filter(target => /\.(dll|exe)$/i.test(target)))];
  const candidates = binaries.filter(binary => binary.toLowerCase() === name ||
    (!/\.(dll|exe)$/.test(name) && path.posix.parse(binary).name.toLowerCase() === name));
  if (!/\.pdb$/i.test(pdb) || candidates.length !== 1) fail(`Unknown or ambiguous PDB binary: ${pdb}`);
  return candidates[0];
}

export function auditBinary(manifest: Manifest, pdb: string, sources: readonly string[]): {
  binary: string; components: string[]; findings: string[];
} {
  const binary = binaryForPdb(manifest, pdb);
  const expected = componentsFor(manifest, [binary]);
  const { components, findings } = classifySources(manifest, sources);
  for (const component of components) {
    if (!expected.includes(component)) findings.push(`${component.id}: linked but not listed for ${binary}`);
  }
  for (const component of expected) {
    if (!component.evidence && !components.includes(component)) findings.push(`${component.id}: listed without evidence for ${binary}`);
  }
  return { binary, findings, components: [...new Set([
    ...components.map(component => component.id),
    ...expected.filter(component => component.evidence).map(component => component.id),
  ])].sort(ordinal) };
}

export const HEADER = `NOTICES AND INFORMATION
Do Not Translate or Localize

This software incorporates material from third parties. Microsoft makes
certain open source code available at https://3rdpartysource.microsoft.com,
or you may send a check or money order for US $5.00, including the product
name, the open source component name, and version number, to:

Source Code Compliance Team
Microsoft Corporation
One Microsoft Way
Redmond, WA 98052
USA

Notwithstanding any other terms, you may reverse engineer this software to
the extent required to debug changes to any libraries licensed under the
GNU Lesser General Public License.
`;

export function render(manifest: Manifest, packageId: string, root = repoRoot): string {
  const pkg = manifest.packages.find(pkg => pkg.id === packageId) ?? fail(`Unknown package: ${packageId}`);
  if (!pkg.contents.length) return "This package contains no third-party code. Each dependency package carries its own notices.\n";
  return HEADER + componentsFor(manifest, pkg.contents).map(component =>
    `\n${"-".repeat(78)}\n\nComponent: ${component.name}\nLicense: ${component.license}\n\n` +
    component.texts.map(text => `License file: ${text.file}${text.start === undefined ? "" : " (excerpt)"}\n\n${textAt(root, text).trimEnd()}\n`).join("\n")).join("");
}

export interface Package {
  files: string[];
  texts: Record<string, Buffer>;
  metadata: Record<string, string>;
}
export function checkPackageBinaries(
  files: readonly string[], packageId: string, root = repoRoot, warn: (message: string) => void = console.warn,
): void {
  const manifest = loadManifest(root);
  const pkg = manifest.packages.find(pkg => pkg.id === packageId) ?? fail(`Unknown package: ${packageId}`);
  const expected = expand(manifest, pkg.contents).filter(name => /\.(dll|exe|so|dylib)$/i.test(name)).map(name => name.toLowerCase());
  const actual = files.filter(file => /\.(dll|exe|so|dylib)$/i.test(file))
    .map(file => path.posix.basename(file.replaceAll("\\", "/")));
  for (const file of actual) {
    if (!expected.includes(file.toLowerCase())) fail(`Unexpected binary ${file} in ${packageId}`);
  }
  for (const file of expected) {
    if (!actual.some(name => name.toLowerCase() === file)) warn(`Warning: ${packageId} is missing optional binary ${file}`);
  }
}
export function readPackage(file: string): Package {
  const escaped = path.resolve(file).replaceAll("'", "''");
  const data = JSON.parse(execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $z = [IO.Compression.ZipFile]::OpenRead('${escaped}')
    try {
      $texts = @{}; $metadata = @{}
      $files = @($z.Entries | ForEach-Object { $_.FullName.Replace('\\', '/') })
      foreach ($e in $z.Entries) {
        $name = $e.FullName.Replace('\\', '/')
        if ($name -imatch '^(LICENSE|NOTICE\\.txt|[^/]+\\.nuspec)$') {
          $stream = $e.Open(); $memory = [IO.MemoryStream]::new()
          try { $stream.CopyTo($memory); $bytes = $memory.ToArray() } finally { $stream.Dispose(); $memory.Dispose() }
          if ($texts.ContainsKey($name)) { throw "Duplicate legal entry: $name" }
          $texts[$name] = [Convert]::ToBase64String($bytes)
          if ($name -imatch '\\.nuspec$') {
            $xml = [Xml.XmlDocument]::new(); $inputStream = [IO.MemoryStream]::new($bytes)
            try { $xml.Load($inputStream) } finally { $inputStream.Dispose() }
            foreach ($field in @('id','license','licenseUrl','copyright')) {
              $nodes = @($xml.SelectNodes("/*[local-name()='package']/*[local-name()='metadata']/*[local-name()='$field']"))
              if ($nodes.Count -ne 1) { throw "Expected one nuspec $field" }
              $metadata[$field] = $nodes[0].InnerText
              if ($field -eq 'license') { $metadata['licenseType'] = $nodes[0].GetAttribute('type') }
            }
          }
        }
      }
      @{ files = $files; texts = $texts; metadata = $metadata } | ConvertTo-Json -Compress -EscapeHandling EscapeNonAscii
    } finally { $z.Dispose() }
  `], { encoding: "utf8", stdio: "pipe", maxBuffer: 8 * 1024 * 1024 }));
  return { ...data, texts: Object.fromEntries(Object.entries(data.texts as Record<string, string>)
    .map(([name, bytes]) => [name, Buffer.from(bytes, "base64")])) };
}

export function checkPackedLegal(pkg: Package, packageId: string, root = repoRoot): void {
  const manifest = loadManifest(root);
  const notice = manifest.packages.find(item => item.id === packageId)?.notice ?? fail(`Unknown package: ${packageId}`);
  const license = /^Microsoft\.JavaScript\.LibNode(?:\.|$)/.test(packageId) ? "deps/nodejs/LICENSE" : "LICENSE";
  for (const [name, source] of [["LICENSE", license], ["NOTICE.txt", notice]]) {
    const matches = pkg.files.filter(file => file.toLowerCase() === name.toLowerCase());
    if (matches.length !== 1 || matches[0] !== name ||
        !pkg.texts[name]?.equals(fs.readFileSync(path.join(root, source)))) fail(`Missing, duplicate, or stale ${name}`);
  }
  if (pkg.files.some(file => /^license[\\/]/i.test(file))) fail("Unexpected license/ entry");
  if (pkg.files.filter(file => /^[^/]+\.nuspec$/i.test(file)).length !== 1 ||
      pkg.metadata.id !== packageId || pkg.metadata.license !== "MIT" || pkg.metadata.licenseType !== "expression" ||
      pkg.metadata.licenseUrl !== "https://licenses.nuget.org/MIT" ||
      pkg.metadata.copyright !== "© Microsoft Corporation. All rights reserved.") fail("Invalid nuspec legal metadata");
}

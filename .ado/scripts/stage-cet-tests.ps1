# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.
param(
    [Parameter(Mandatory)][string] $RepoRoot,
    [Parameter(Mandatory)][string] $Destination,
    [Parameter(Mandatory)][string] $Archive,
    [ValidateSet('Release', 'Debug')][string] $Configuration = 'Release',
    [string] $PackagedTool,
    [switch] $Sandbox,
    [switch] $Legacy
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
function Copy-Required([string] $Source, [string] $Target) {
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) { throw "Required CET payload missing: $Source" }
    New-Item -ItemType Directory -Force (Split-Path $Target) | Out-Null
    Copy-Item -LiteralPath $Source -Destination $Target
}

function Get-NodeApiTestInventory([string] $RepoRoot) {
    # Derive output-relative addon and fixture paths from the build's inputs.
    $source = "$RepoRoot/src/node-api/test"
    $gyp = Get-Content "$source/node_api_tests.gyp" -Raw
    $inventory = @{
        Addons = @([regex]::Matches($gyp, "'target_name': '([^']+)',\s*'type': 'loadable_module'") |
            ForEach-Object { $_.Groups[1].Value + '.dll' })
        Fixtures = @(Get-ChildItem $source -Recurse -File -Filter '*.js' |
            ForEach-Object { 'test-js-files/' + [IO.Path]::GetRelativePath($source, $_.FullName) })
    }
    if (-not $inventory.Addons.Count -or -not $inventory.Fixtures.Count) { throw 'Empty Node-API test inventory' }
    $inventory
}

if ($MyInvocation.InvocationName -ne '.') {
    if ($Sandbox -and $Legacy) { throw 'Sandbox and legacy payloads must be isolated' }
    if ((Test-Path $Destination) -and (Get-ChildItem $Destination -Force)) { throw 'CET staging directory must be empty' }
    $out = Join-Path $RepoRoot "deps/nodejs/out/$Configuration"
    if ($Legacy) {
        foreach ($file in 'cetrun_legacy.exe', 'v8jsi_legacy_startup_tests.exe') {
            Copy-Required "$out/$file" "$Destination/legacy/$Configuration/$file"
        }
    } else {
        # Resolve once: images can have more than one Node application on PATH.
        $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $version = & $node -p 'process.versions.node'
        if ($LASTEXITCODE -ne 0 -or $version -notmatch '^24\.') { throw "Node 24.x required; found $version" }
        Copy-Required $node "$Destination/tooling/node.exe"
        $dst = "$Destination/deps/nodejs/out/$Configuration"
        $engine = if ($Sandbox) { 'v8jsi2sb.dll' } else { 'v8jsi2.dll' }
        $tool = "$out/mkv8snapshot.exe"
        $builtHash = (Get-FileHash -LiteralPath $tool -Algorithm SHA256).Hash
        if ($PackagedTool) {
            $packageHash = (Get-FileHash -LiteralPath $PackagedTool -Algorithm SHA256).Hash
            if ($packageHash -ne $builtHash) { throw 'Packaged CET snapshot tool differs from the built tool' }
            $tool = $PackagedTool
            Write-Output "CET snapshot tool package/build SHA-256 match: $builtHash"
        }
        Copy-Required $tool "$dst/mkv8snapshot.exe"
        if ((Get-FileHash -LiteralPath "$dst/mkv8snapshot.exe" -Algorithm SHA256).Hash -ne $builtHash) {
            throw 'Staged CET snapshot tool hash mismatch'
        }
        Write-Output "CET snapshot tool staged SHA-256: $builtHash"
        foreach ($file in $engine, 'v8jsi_test.exe', 'node_api_tests.exe', 'node_lite.exe', 'cetrun.exe') {
            Copy-Required "$out/$file" "$dst/$file"
        }
        $inventory = Get-NodeApiTestInventory $RepoRoot
        foreach ($file in $inventory.Addons + $inventory.Fixtures) {
            Copy-Required "$out/$file" "$dst/$file"
        }
        if ($Sandbox) {
            # Use the tested developer payload, not the signed release-trust layout.
            $relative = 'deps/chromium/out/sandbox-x64'
            foreach ($file in 'sbox.exe', 'v8sbhost.dll', 'v8sbhost_broker_tests.exe',
                'v8jsi2.dll', 'v8jsi2sb.dll', 'msvcp140.dll', 'msvcp140_atomic_wait.dll',
                'vcruntime140.dll', 'vcruntime140_1.dll') {
                Copy-Required "$RepoRoot/$relative/$file" "$Destination/$relative/$file"
            }
        }
    }
    New-Item -ItemType Directory -Force (Split-Path $Archive) | Out-Null
    & tar.exe -cf $Archive -C $Destination .
    if ($LASTEXITCODE -ne 0) { throw "CET tar failed (exit $LASTEXITCODE)" }
    $bytes = (Get-ChildItem $Destination -Recurse -File | Measure-Object Length -Sum).Sum
    Write-Output "CET payload: $bytes bytes; archive: $((Get-Item $Archive).Length) bytes"
}

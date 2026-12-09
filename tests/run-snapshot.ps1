# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.
#
# Startup-snapshot e2e scenario (one of the tests/ integration suite).
#
# Proves a consumer can BUILD a startup snapshot with the packaged
# mkv8snapshot.exe and USE it through the public V8RuntimeArgs::startupSnapshotBlob
# surface - for both engines. Everything below runs against the freshly packed
# per-RID NuGet (packaged mkv8snapshot.exe + engine DLL + headers + consumer
# sources), so it exercises the real shipped chain end-to-end.
#
# For the engine this surface targets (v8jsi by default; v8jsisb with
# -UseV8Sandbox):
#   1. run `mkv8snapshot.exe --engine <dll>` on a tiny builder
#      (globalThis.snapshotMarker = 41 + 1) to produce a container blob;
#   2. build the consumer and run it `--snapshot <blob>` - asserts the baked-in
#      global is restored (marker === 42) with NO script evaluated;
#   3. if the OTHER engine's DLL is also in the package, build a blob with it and
#      run the consumer `--snapshot-reject <that blob>` - asserts the engine
#      rejects the cross-engine blob and falls back (marker absent), never crashes.
#   4. on x64, compare default and --cet-compatible blob tags (different for the
#      normal engine, identical for sandbox) and load the opted blob, with host
#      opt-in for the normal engine; non-x64 must reject the option without output.
# With -CetLauncher <cetrun.exe>, require real x64 CET: create blobs under off,
# load opted blobs under compat/strict, and reject the normal default blob under
# strict. Sandbox default blobs also load under compat/strict. Positive rows
# require compatible validation, the restored marker, and no fallback warning.
#
# Exit codes:
#   0 = snapshot e2e green
#   non-0 = any failure (no .nupkg, missing tool/engine, blob build, EXE assert)
#
# Run after `node scripts/build.ts --no-build --pack`. Shared restore/build logic
# lives in test-helpers.ps1.

[CmdletBinding()]
param(
    [string]$RepoRoot,
    [string]$Configuration = 'Release',
    [string]$Platform = 'x64',
    [string]$PkgDir,
    [switch]$UseV8Sandbox,
    [string]$CetLauncher,
    [string]$PreservedSnapshot
)

$ErrorActionPreference = 'Stop'
$harnessDir = $PSScriptRoot
if (-not $harnessDir) { $harnessDir = Split-Path -Parent $MyInvocation.MyCommand.Definition }
if (-not $RepoRoot) { $RepoRoot = (Resolve-Path (Join-Path $harnessDir '..')).Path }
. (Join-Path $harnessDir 'test-helpers.ps1')

if ($CetLauncher -and ($Platform -ne 'x64' -or -not (Test-Path $CetLauncher -PathType Leaf))) {
    throw '-CetLauncher requires x64 and an existing cetrun.exe'
}
if ($CetLauncher) { $CetLauncher = (Resolve-Path $CetLauncher).Path }
if ($PreservedSnapshot) { $PreservedSnapshot = (Resolve-Path $PreservedSnapshot).Path }

# Keep stderr separate: a successful fallback is not a successful snapshot load.
function Invoke-SnapshotProcess {
    param([string]$File, [string[]]$Arguments, [string]$Mode = 'off')
    $start = [System.Diagnostics.ProcessStartInfo]::new()
    $start.FileName = if ($CetLauncher) { $CetLauncher } else { $File }
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($key in @('CETRUN_TEST_NO_CET', 'CETRUN_TEST_ATTRIBUTE_FAILURE',
                       'CETRUN_TEST_CREATE_FAILURE', 'CETRUN_TEST_QUERY_FAILURE', 'CETRUN_TEST_MISMATCH')) {
        $start.Environment.Remove($key) | Out-Null
    }
    if ($CetLauncher) {
        $start.Environment['CETRUN_REQUIRE_CET'] = '1'
        $start.Environment['CETRUN_TIMEOUT_MS'] = '60000'
        $start.ArgumentList.Add($Mode)
        $start.ArgumentList.Add($File)
    }
    foreach ($arg in $Arguments) { $start.ArgumentList.Add($arg) }
    $process = [System.Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(90000)) {
            $process.Kill($true)
            $process.WaitForExit()
            throw "Snapshot process timed out: $File"
        }
        $result = [pscustomobject]@{
            ExitCode = $process.ExitCode
            Stdout = $stdout.GetAwaiter().GetResult()
            Stderr = $stderr.GetAwaiter().GetResult()
        }
        Write-Host $result.Stdout
        Write-Host $result.Stderr
        if ($CetLauncher -and $result.Stderr -notmatch 'cetrun: child policy shadowstack=') {
            throw 'Missing cetrun child policy diagnostic'
        }
        return $result
    } finally { $process.Dispose() }
}

$PkgDir = (Resolve-Path (Get-PkgDir -RepoRoot $RepoRoot -PkgDir $PkgDir)).Path
$rid = Get-Rid -Platform $Platform
$pkg = Restore-V8Package -HarnessDir $harnessDir -PkgDir $PkgDir -Rid $rid

if ($UseV8Sandbox -and -not (Test-SandboxConsumerPlatform $Platform)) {
    Assert-SandboxUnsupported -HarnessDir $harnessDir -Configuration $Configuration `
        -Platform $Platform -Rid $rid -PkgProps $pkg.PkgProps -PkgTargets $pkg.PkgTargets
    Write-Host "tests: snapshot e2e OK (no sandbox leg for $Platform consumers)"
    exit 0
}

# The packaged offline snapshot builder + engine DLLs all live in the per-RID
# native dir. mkv8snapshot LoadLibrary's the engine from --engine-dir.
$nativeDir = $pkg.NativeDir
$mkv8 = Join-Path $nativeDir 'mkv8snapshot.exe'
if (-not (Test-Path $mkv8)) {
    throw "Packaged mkv8snapshot.exe not found at $mkv8 - the pack did not stage the snapshot tool."
}

# This surface's own engine, plus the other engine (for the cross-engine
# rejection check). mkv8snapshot auto-derives --jitless from the engine name
# (on for *sb*), matching how each engine is configured at runtime.
if ($UseV8Sandbox) {
    $ownDll = 'v8jsi2sb.dll'; $otherDll = 'v8jsi2.dll'
} else {
    $ownDll = 'v8jsi2.dll';   $otherDll = 'v8jsi2sb.dll'
}

$snapDir = Join-Path ([IO.Path]::GetTempPath()) ("v8jsi-snapshot-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $snapDir | Out-Null
try {
    $builderJs = Join-Path $snapDir 'builder.js'
    Set-Content -Path $builderJs -Value 'globalThis.snapshotMarker = 41 + 1;' -Encoding ascii

    # Build a snapshot blob with a given packaged engine. Returns the blob path, or
    # $null if that engine isn't in the package.
    function New-Snapshot {
        param([string]$EngineDll, [switch]$CetCompatible)
        $enginePath = Join-Path $nativeDir $EngineDll
        if (-not (Test-Path $enginePath)) { return $null }
        $suffix = if ($CetCompatible) { '-cet.bin' } else { '.bin' }
        $out = Join-Path $snapDir ([System.IO.Path]::GetFileNameWithoutExtension($EngineDll) + $suffix)
        Write-Host "tests: building snapshot with $EngineDll -> $out"
        $arguments = @('--engine', $EngineDll, '--engine-dir', $nativeDir, '--builder', $builderJs, '--out', $out)
        if ($CetCompatible) { $arguments += '--cet-compatible' }
        $result = Invoke-SnapshotProcess -File $mkv8 -Arguments $arguments
        if ($CetCompatible -and $Platform -ne 'x64') {
            if ($result.ExitCode -ne 2 -or $result.Stderr -notmatch 'x64-only' -or (Test-Path $out)) {
                throw "Non-x64 --cet-compatible must fail without output ($EngineDll)"
            }
            return $null
        }
        if ($result.ExitCode -ne 0) { throw "mkv8snapshot failed for $EngineDll (exit $($result.ExitCode))" }
        if (-not (Test-Path $out)) { throw "mkv8snapshot did not produce $out" }
        return $out
    }

    $ownBlob = New-Snapshot -EngineDll $ownDll
    if (-not $ownBlob) { throw "Own engine $ownDll not found in the package native dir $nativeDir" }
    $otherBlob = New-Snapshot -EngineDll $otherDll   # may be $null if not packaged
    $cetBlob = New-Snapshot -EngineDll $ownDll -CetCompatible
    if ($otherBlob -and $Platform -ne 'x64') {
        $null = New-Snapshot -EngineDll $otherDll -CetCompatible
    }

    $exe = Build-Consumer -HarnessDir $harnessDir -Configuration $Configuration `
        -Platform $Platform -Rid $rid -PkgProps $pkg.PkgProps -PkgTargets $pkg.PkgTargets `
        -UseV8Sandbox:$UseV8Sandbox

    function Assert-SnapshotConsumer {
        param([string]$Blob, [string]$Mode = 'off', [switch]$HostOptIn, [switch]$Reject,
              [string]$Reason)
        $arguments = @($(if ($Reject) { '--snapshot-reject' } else { '--snapshot' }), $Blob)
        if ($HostOptIn) { $arguments += '--cet-compatible' }
        $result = Invoke-SnapshotProcess -File $exe -Arguments $arguments -Mode $Mode
        if ($result.ExitCode -ne 0) { throw "snapshot consumer failed ($Mode, exit $($result.ExitCode))" }
        if ($Reason -and $result.Stdout -notmatch [regex]::Escape("snapshot validation: $Reason")) {
            throw "Expected snapshot compatibility reason: $Reason"
        }
        $warning = 'ignoring incompatible startup snapshot:'
        if ($Reject) {
            if ($result.Stderr -notmatch $warning -or
                $result.Stdout -notmatch 'snapshot reject \(incompatible blob fell back\) OK' -or
                $result.Stdout -notmatch 'snapshot validation: (?!compatible)\S+') {
                throw 'Expected incompatible snapshot validation, warning, absent marker, and live runtime'
            }
        } elseif ($result.Stderr -match $warning -or
                  $result.Stdout -notmatch 'snapshot validation: compatible' -or
                  $result.Stdout -notmatch 'snapshot consume \(marker restored\) OK') {
            throw 'Expected compatible snapshot, restored marker, and no fallback warning'
        }
    }

    Assert-SnapshotConsumer -Blob $ownBlob
    # Each mutation isolates one compatibility field while retaining a real payload.
    $bytes = [IO.File]::ReadAllBytes($ownBlob)
    if ($bytes.Length -lt 32 -or [BitConverter]::ToUInt32($bytes, 4) -ne 2) {
        throw 'Expected a version 2 snapshot container'
    }
    foreach ($case in @(
        @{ Name = 'previous-format'; Offset = 4; Value = 1; Reason = 'unsupported container format version' },
        @{ Name = 'full-version'; Offset = 24; Value = ($bytes[24] -bxor 1); Reason = 'V8 version or CachedDataVersionTag mismatch' },
        @{ Name = 'build-flags'; Offset = 12; Value = ($bytes[12] -bxor 1); Reason = 'engine build-flags mismatch' }
    )) {
        $changed = $bytes.Clone()
        $changed[$case.Offset] = [byte]$case.Value
        $path = Join-Path $snapDir ($case.Name + '.bin')
        [IO.File]::WriteAllBytes($path, $changed)
        Assert-SnapshotConsumer -Blob $path -Reject -Reason $case.Reason
    }
    if ($PreservedSnapshot) {
        Assert-SnapshotConsumer -Blob $PreservedSnapshot -Reject
    }
    if ($cetBlob) {
        $defaultTag = [BitConverter]::ToUInt32([IO.File]::ReadAllBytes($ownBlob), 8)
        $cetTag = [BitConverter]::ToUInt32([IO.File]::ReadAllBytes($cetBlob), 8)
        Write-Host "tests: packaged snapshot tags default=$defaultTag cet=$cetTag"
        if ($UseV8Sandbox) {
            if ($defaultTag -ne $cetTag) { throw 'Sandbox CET opt-in must not change the tag' }
            Assert-SnapshotConsumer -Blob $cetBlob
        } else {
            if ($defaultTag -eq $cetTag) { throw 'Normal x64 CET opt-in must change the off-host tag' }
            Assert-SnapshotConsumer -Blob $cetBlob -HostOptIn
        }
        if ($CetLauncher) {
            foreach ($mode in @('compat', 'strict')) {
                Assert-SnapshotConsumer -Blob $cetBlob -Mode $mode
                if ($UseV8Sandbox) { Assert-SnapshotConsumer -Blob $ownBlob -Mode $mode }
            }
            if (-not $UseV8Sandbox) { Assert-SnapshotConsumer -Blob $ownBlob -Mode strict -Reject }
        }
    }

    # Negative: cross-engine blob -> rejected + graceful fallback (marker absent).
    if ($otherBlob) {
        Write-Host "tests: cross-engine rejection ($otherDll blob into $ownDll) ..."
        Assert-SnapshotConsumer -Blob $otherBlob -Reject
    } else {
        Write-Host "tests: cross-engine rejection skipped ($otherDll not in this package)"
    }

    Write-Host "tests: snapshot e2e OK ($ownDll)"
} finally {
    Remove-Item -Recurse -Force $snapDir
}

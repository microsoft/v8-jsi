# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

<#
.SYNOPSIS
Validates a folder of NuGet packages against an inventory.
.EXAMPLE
pwsh -File .ado/scripts/validate-packages.ps1 -Inventory .ado/package-inventory.json -PackagesPath ./packages -Phase signed -ExpectedVersion 1.2.3 -ExpectedCommit 0123456789abcdef0123456789abcdef01234567
.NOTES
Exit codes: 0 passed; 1 validation failed; 2 invalid inputs or tool error.
#>
param()

function Write-ValidationIssue([string] $Type, [string] $Message) {
    $safe = ($Message -replace '[\x00-\x1f]', ' ').Replace('##', '# #')
    if ($env:TF_BUILD) {
        Write-Host "##vso[task.logissue type=$Type]$($safe.Replace('%', '%AZP25'))"
    } else {
        Write-Host "${Type}: $safe"
    }
}

function Invoke-Tool([string] $Exe, [string[]] $Arguments, [switch] $AllowFailure) {
    $PSNativeCommandUseErrorActionPreference = $false
    $output = (& $Exe @Arguments 2>&1) -join "`n"
    if ($LASTEXITCODE -ne 0 -and -not $AllowFailure) {
        throw "$Exe failed (exit $LASTEXITCODE): $output"
    }
    @{ ExitCode = $LASTEXITCODE; Output = $output }
}

function Find-Dumpbin {
    $programFiles = ${env:ProgramFiles(x86)} ?? $env:ProgramFiles
    $vswhere = Join-Path $programFiles 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        $result = Invoke-Tool $vswhere @('-latest', '-products', '*', '-find', '**\Hostx64\x64\dumpbin.exe')
        $result.Output -split '\r?\n' | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
            Select-Object -First 1
    }
}

function Find-Dotnet {
    $command = Get-Command dotnet.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($command) { return @($command)[0].Source }
    $fallback = Join-Path $env:ProgramFiles 'dotnet/dotnet.exe'
    if (Test-Path -LiteralPath $fallback -PathType Leaf) { $fallback }
}

function Assert-Keys($Object, [string] $Context, [string[]] $Required) {
    if ($Object -isnot [Collections.IDictionary]) { throw "Inventory $Context must be an object" }
    $remaining = [Collections.Generic.HashSet[string]]::new($Required, [StringComparer]::Ordinal)
    foreach ($key in $Object.Keys) {
        if (-not $remaining.Remove($key)) { throw "Unknown inventory key ${Context}.$key" }
    }
    foreach ($key in $remaining) { throw "Missing inventory key ${Context}.$key" }
}

function Assert-StringList($Value, [string] $Context, [switch] $AllowEmpty) {
    if ($Value -isnot [array] -or (-not $AllowEmpty -and -not $Value.Count)) {
        throw "Inventory $Context must be an array of strings"
    }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $Value) {
        if ($item -isnot [string] -or [string]::IsNullOrWhiteSpace($item) -or -not $seen.Add($item)) {
            throw "Inventory $Context must contain distinct nonempty strings"
        }
    }
}

function Test-RelativeEntry([string] $Name) {
    $Name -notmatch '\A[/\\]|[:\x00-\x1f]|[. ](?:[/\\]|\z)'
}

function Read-Inventory([string] $Path, $Fields) {
    $data = Get-Content -LiteralPath $Path -Raw -Encoding utf8 | ConvertFrom-Json -AsHashtable -NoEnumerate
    Assert-Keys $data inventory @('signers', 'metadata', 'rootFiles', 'packages')
    Assert-Keys $data.signers signers @('authenticode', 'nuget')
    Assert-Keys $data.metadata metadata @($Fields.Keys)
    foreach ($value in @($data.signers.Values) + @($data.metadata.Values)) {
        if ($value -isnot [string] -or [string]::IsNullOrWhiteSpace($value)) {
            throw 'Inventory signers and metadata must contain nonempty strings'
        }
    }
    Assert-StringList $data.rootFiles rootFiles
    foreach ($file in $data.rootFiles) {
        if ($file -match '[/\\]' -or -not (Test-RelativeEntry $file)) { throw "Invalid inventory root file: $file" }
    }
    if ($data.packages -isnot [array] -or -not $data.packages.Count) { throw 'Inventory packages must be a nonempty array' }
    $ids = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($package in $data.packages) {
        Assert-Keys $package package @('id', 'binaries', 'dependencyGroups', 'dependencies')
        if ($package.id -isnot [string] -or $package.id -notmatch '\A[A-Za-z0-9_][A-Za-z0-9_.-]*\z' -or
            -not $ids.Add($package.id)) { throw "Invalid or duplicate inventory package id: $($package.id)" }
        Assert-StringList $package.binaries binaries -AllowEmpty
        Assert-StringList $package.dependencyGroups dependencyGroups -AllowEmpty
        Assert-StringList $package.dependencies dependencies -AllowEmpty
        if ($package.dependencies.Count -and -not $package.dependencyGroups.Count) {
            throw "Inventory package $($package.id) declares dependencies without dependency groups"
        }
        foreach ($binary in $package.binaries) {
            if (-not (Test-RelativeEntry $binary) -or $binary -match '\\|/\z') { throw "Invalid inventory binary: $binary" }
        }
    }
    foreach ($package in $data.packages) {
        foreach ($id in $package.dependencies) {
            if ([StringComparer]::OrdinalIgnoreCase.Equals($id, $package.id)) { throw "Inventory package $($package.id) depends on itself" }
            if (-not $ids.Contains($id)) { throw "Undeclared inventory dependency: $id" }
        }
    }
    $data
}

function Read-FullBuffer([IO.Stream] $Stream, [byte[]] $Buffer, [int] $Count) {
    for ($offset = 0; $offset -lt $Count; $offset += $read) {
        $read = $Stream.Read($Buffer, $offset, $Count - $offset)
        if ($read -eq 0) { throw [IO.EndOfStreamException]::new() }
    }
}

function Test-Pe($Entry) {
    if ($Entry.Length -lt 64) { return $false }
    $stream = $Entry.Open()
    try {
        $header = [byte[]]::new(64)
        Read-FullBuffer $stream $header $header.Length
        if ($header[0] -ne 0x4d -or $header[1] -ne 0x5a) { return $false }
        $offset = [BitConverter]::ToUInt32($header, 60)
        if ($offset -le 60) { return [BitConverter]::ToUInt32($header, $offset) -eq 0x4550 }
        if ($offset -lt 64 -or $offset -gt ($Entry.Length - 4)) { return $false }
        $buffer = [byte[]]::new(8192)
        for ($remaining = $offset - 64; $remaining -gt 0; $remaining -= $count) {
            $count = [Math]::Min($remaining, $buffer.Length)
            Read-FullBuffer $stream $buffer $count
        }
        Read-FullBuffer $stream $buffer 4
        [BitConverter]::ToUInt32($buffer, 0) -eq 0x4550
    } finally { $stream.Dispose() }
}

function Test-Nuspec($Entry, $Package, $Expected, $Fields, $Failures) {
    $stream = $Entry.Open()
    $reader = [Xml.XmlReader]::Create($stream)
    try {
        $document = [Xml.Linq.XDocument]::Load($reader)
    } finally { $reader.Dispose(); $stream.Dispose() }
    $ns = $document.Root.Name.Namespace
    $metadata = @($document.Root.Elements($ns + 'metadata'))
    if (-not [StringComparer]::Ordinal.Equals($document.Root.Name.LocalName, 'package') -or $metadata.Count -ne 1) {
        $Failures.Add('Expected one nuspec package metadata element')
        return
    }
    foreach ($key in $Expected.Keys) {
        $element, $attribute = ($Fields[$key] ?? $key) -split '@', 2
        $nodes = @($metadata[0].Elements($ns + $element))
        $actual = if ($nodes.Count -eq 1) {
            if ($attribute) { $nodes[0].Attribute($attribute).Value } else { $nodes[0].Value }
        }
        if ($key -eq 'commit' -and $actual) { $actual = $actual.ToLowerInvariant() }
        if (-not [StringComparer]::Ordinal.Equals($actual, $Expected[$key])) { $Failures.Add("Nuspec $($Fields[$key] ?? $key) mismatch") }
    }
    $containers = @($metadata[0].Elements($ns + 'dependencies'))
    if ($containers.Count -gt 1 -or ($Package.dependencyGroups.Count -and -not $containers.Count)) {
        $Failures.Add('Unexpected nuspec dependencies element count')
        return
    }
    $groups = @(if ($containers.Count) { $containers[0].Elements() })
    if ($groups.Count -ne $Package.dependencyGroups.Count) { $Failures.Add('Unexpected nuspec dependency group count') }
    foreach ($framework in $Package.dependencyGroups) {
        $group = @($groups | Where-Object {
            $_.Name.Equals($ns + 'group') -and [StringComparer]::Ordinal.Equals($_.Attribute('targetFramework').Value, $framework)
        })
        if ($group.Count -ne 1) { $Failures.Add("Expected one dependency group $framework"); continue }
        $dependencies = @($group[0].Elements())
        if ($dependencies.Count -ne $Package.dependencies.Count) { $Failures.Add("Unexpected dependency count in $framework") }
        foreach ($id in $Package.dependencies) {
            $match = @($dependencies | Where-Object {
                $_.Name.Equals($ns + 'dependency') -and [StringComparer]::Ordinal.Equals($_.Attribute('id').Value, $id)
            })
            if ($match.Count -ne 1) { $Failures.Add("Expected dependency id $id in $framework"); continue }
            $version = $Expected.version
            $actualVersion = $match[0].Attribute('version').Value
            if (-not [StringComparer]::Ordinal.Equals($actualVersion, $version) -and
                -not [StringComparer]::Ordinal.Equals($actualVersion, "[$version]")) {
                $Failures.Add("Dependency version mismatch for $id in $framework")
            }
        }
    }
}

function Test-NugetSignature($Zip, $File, $Dotnet, $Config, $Subject, $Failures, $Warnings) {
    $settings = @{ NUGET_CERT_REVOCATION_MODE = 'offline'; DOTNET_CLI_TELEMETRY_OPTOUT = '1'; DOTNET_NOLOGO = '1' }
    $saved = @{}
    try {
        foreach ($name in $settings.Keys) {
            $saved[$name] = [Environment]::GetEnvironmentVariable($name)
            [Environment]::SetEnvironmentVariable($name, $settings[$name])
        }
        $result = Invoke-Tool $Dotnet @('nuget', 'verify', '--all', $File, '--configfile', $Config) -AllowFailure
    } finally {
        foreach ($name in $saved.Keys) {
            if ($null -eq $saved[$name]) { Remove-Item -LiteralPath "Env:$name" }
            else { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
        }
    }
    if ($result.ExitCode -ne 0) { $Failures.Add("NuGet verify failed (exit $($result.ExitCode)): $($result.Output)"); return }
    if ($result.Output -match '\bNU3018\b') { $Warnings.Add("NuGet verify: $($result.Output)") }
    $entry = $Zip.GetEntry('.signature.p7s')
    if (-not $entry) { $Failures.Add('Missing NuGet signature entry'); return }
    $stream = $entry.Open()
    $bytes = [IO.MemoryStream]::new()
    try {
        $stream.CopyTo($bytes)
        $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
        $cms.Decode($bytes.ToArray())
        if ($cms.SignerInfos.Count -ne 1 -or -not [StringComparer]::Ordinal.Equals($cms.SignerInfos[0].Certificate.Subject, $Subject)) {
            $Failures.Add('NuGet signer mismatch')
        }
    } catch [Security.Cryptography.CryptographicException] {
        $Failures.Add('Invalid NuGet signature entry')
    } finally { $stream.Dispose(); $bytes.Dispose() }
}

function Invoke-PackageValidation([string] $Inventory, [string] $PackagesPath, [string] $Phase,
    [string] $ExpectedVersion, [string] $ExpectedCommit) {
    $ErrorActionPreference = 'Stop'
    $failures = [Collections.Generic.List[string]]::new()
    $warnings = [Collections.Generic.List[string]]::new()
    $packages = $pes = 0
    $scriptSignature = 'Unavailable'
    $temp = $null
    $code = 0
    try {
        $scriptSignature = (Get-AuthenticodeSignature -LiteralPath $PSCommandPath).Status
        $number = '(?:0|[1-9][0-9]*)'
        $pre = "(?:$number|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
        if ($ExpectedVersion -cnotmatch "\A$number\.$number\.$number(?:-$pre(?:\.$pre)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z") {
            throw 'ExpectedVersion must be a SemVer version'
        }
        if ($ExpectedCommit -notmatch '\A[0-9a-f]{40}\z') { throw 'ExpectedCommit must be a 40-hex commit' }
        if (-not [StringComparer]::Ordinal.Equals($Phase, 'signed') -and -not [StringComparer]::Ordinal.Equals($Phase, 'unsigned')) {
            throw 'Phase must be signed or unsigned'
        }
        if (-not $PackagesPath -or -not (Test-Path -LiteralPath $PackagesPath -PathType Container)) {
            throw 'PackagesPath must be an existing directory'
        }
        if (-not $Inventory -or -not (Test-Path -LiteralPath $Inventory -PathType Leaf)) { throw 'Inventory must be an existing file' }
        $fields = [ordered]@{
            authors = 'authors'; license = 'license'; licenseType = 'license@type'; licenseUrl = 'licenseUrl'
            projectUrl = 'projectUrl'; repositoryUrl = 'repository@url'; copyright = 'copyright'
            requireLicenseAcceptance = 'requireLicenseAcceptance'
        }
        $policy = Read-Inventory $Inventory $fields
        $dumpbin = Find-Dumpbin
        if (-not $dumpbin) { throw 'dumpbin.exe not found' }
        if ($Phase -eq 'signed') {
            $dotnet = Find-Dotnet
            if (-not $dotnet) { throw 'dotnet.exe not found' }
            Write-Host "NuGet verification tool: $dotnet"
        } else { Write-Host 'Unsigned phase: signatures not checked' }
        $root = if ($env:AGENT_TEMPDIRECTORY) { $env:AGENT_TEMPDIRECTORY } else { [IO.Path]::GetTempPath() }
        $temp = [IO.Directory]::CreateDirectory((Join-Path $root "package-validation-$([guid]::NewGuid())"))
        $config = Join-Path $temp.FullName 'NuGet.config'
        if ($Phase -eq 'signed') {
            [IO.File]::WriteAllText($config, '<configuration><packageSources><clear /></packageSources></configuration>')
        }
        $expectedNames = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($package in $policy.packages) { [void]$expectedNames.Add("$($package.id).$ExpectedVersion.nupkg") }
        $files = @(Get-ChildItem -LiteralPath $PackagesPath -Recurse -Force -File -Filter '*.nupkg')
        foreach ($file in $files) {
            if (-not $expectedNames.Contains($file.Name)) { $failures.Add("Undeclared package or wrong version: $($file.Name)") }
        }
        foreach ($package in $policy.packages) {
            $name = "$($package.id).$ExpectedVersion.nupkg"
            $selected = @($files | Where-Object { [StringComparer]::Ordinal.Equals($_.Name, $name) })
            if ($selected.Count -ne 1) { $failures.Add("Expected exactly one $name; found $($selected.Count)"); continue }
            $packages++
            $issues = [Collections.Generic.List[string]]::new()
            $notes = [Collections.Generic.List[string]]::new()
            try {
                $zip = [IO.Compression.ZipFile]::OpenRead($selected[0].FullName)
                try {
                    $nuspec = @($zip.Entries | Where-Object FullName -Match '\A[^/\\]+\.nuspec\z')
                    if ($nuspec.Count -eq 1) {
                        $expected = @{ id = $package.id; version = $ExpectedVersion; commit = $ExpectedCommit.ToLowerInvariant() }
                        foreach ($key in $fields.Keys) { $expected[$key] = $policy.metadata[$key] }
                        $mapping = $fields + @{ commit = 'repository@commit' }
                        try { Test-Nuspec $nuspec[0] $package $expected $mapping $issues }
                        catch [Xml.XmlException] { $issues.Add('Invalid nuspec XML') }
                    } else { $issues.Add('Expected one root nuspec') }
                    foreach ($file in $policy.rootFiles) {
                        $entries = @($zip.Entries | Where-Object { [StringComparer]::OrdinalIgnoreCase.Equals($_.FullName, $file) })
                        if ($entries.Count -ne 1 -or -not [StringComparer]::Ordinal.Equals($entries[0].FullName, $file) -or -not $entries[0].Length) {
                            $issues.Add("Expected one nonempty root file named $file (exact case)")
                        }
                    }
                    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
                    $remaining = [Collections.Generic.HashSet[string]]::new([string[]]$package.binaries, [StringComparer]::Ordinal)
                    foreach ($entry in $zip.Entries) {
                        $path = $entry.FullName
                        if (-not (Test-RelativeEntry $path)) { $issues.Add("Invalid ZIP entry path: $path"); continue }
                        if (-not $seen.Add($path.Replace('\', '/'))) { $issues.Add("Duplicate ZIP entry: $path"); continue }
                        if (-not (Test-Pe $entry)) { continue }
                        $pes++
                        if (-not $remaining.Remove($path)) { $issues.Add("Unexpected PE: $path") }
                        # Use a generated name so ZIP paths are never used as filesystem paths.
                        $binary = Join-Path $temp.FullName "$pes.dll"
                        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $binary)
                        $imports = (Invoke-Tool $dumpbin @('/DEPENDENTS', $binary)).Output
                        $forbidden = [regex]::Matches($imports, '(?im)^[ \t]*((?:vcruntime|msvcp|msvcr|concrt|vccorlib)[^\s]*\.dll|ucrtbased\.dll)[ \t]*\r?$')
                        foreach ($match in $forbidden) { $issues.Add("$path`: Hybrid CRT forbids $($match.Groups[1].Value)") }
                        if ($imports -notmatch '(?im)^[ \t]*(?:api-ms-win-crt-[^\s]+\.dll|ucrtbase\.dll)[ \t]*\r?$') {
                            $issues.Add("$path`: Hybrid CRT requires a UCRT import")
                        }
                        if ($Phase -eq 'signed') {
                            $signature = Get-AuthenticodeSignature -LiteralPath $binary
                            if ($signature.Status -ne 'Valid' -or
                                -not [StringComparer]::Ordinal.Equals($signature.SignerCertificate.Subject, $policy.signers.authenticode)) {
                                $issues.Add("$path`: Authenticode status $($signature.Status) or signer mismatch")
                            }
                        }
                    }
                    foreach ($path in $remaining) { $issues.Add("Missing PE: $path") }
                    if ($Phase -eq 'signed') {
                        Test-NugetSignature $zip $selected[0].FullName $dotnet $config $policy.signers.nuget $issues $notes
                    }
                } finally { $zip.Dispose() }
            } catch [IO.InvalidDataException], [IO.EndOfStreamException] {
                $issues.Add('Invalid package ZIP data')
            } finally {
                foreach ($issue in $issues) { $failures.Add("${name}: $issue") }
                foreach ($note in $notes) { $warnings.Add("${name}: $note") }
            }
        }
        if ($failures.Count) { $code = 1 }
    } catch {
        $failures.Add($_.Exception.Message)
        $code = 2
    } finally {
        if ($temp) {
            try { $temp.Delete($true) }
            catch { $failures.Add("Temporary directory cleanup failed: $($_.Exception.Message)"); $code = 2 }
        }
    }
    foreach ($failure in $failures) { Write-ValidationIssue error $failure }
    foreach ($warning in $warnings) { Write-ValidationIssue warning $warning }
    if ($code -eq 1) {
        Write-Host "Inventory file: $($Inventory -replace '[\x00-\x1f]', ' ' -replace '#(?=#)', '# ')"
    }
    $result = if ($code -eq 0) {
        if ($Phase -eq 'signed') { 'PASS: Hybrid CRT, Authenticode Valid, NuGet signer matches' }
        else { 'PASS: Hybrid CRT' }
    } else { 'FAIL' }
    Write-Host "$result; $packages packages, $pes PEs, $($failures.Count) failures, $($warnings.Count) warnings; validator Authenticode: $scriptSignature"
    $code
}

if ($MyInvocation.InvocationName -ne '.') {
    # Handle usage errors here so PowerShell's parameter binder does not set the exit code.
    $required = [Collections.Generic.HashSet[string]]::new(
        [string[]]@('Inventory', 'PackagesPath', 'Phase', 'ExpectedVersion', 'ExpectedCommit'), [StringComparer]::OrdinalIgnoreCase)
    $options = @{}
    for ($i = 0; $i -lt $args.Count; $i += 2) {
        $argument = [string]$args[$i]
        $key = $argument -replace '\A-([A-Za-z]+):?\z', '$1'
        if (-not $argument.StartsWith('-') -or -not $required.Contains($key) -or
            $options.ContainsKey($key) -or $i + 1 -ge $args.Count) {
            Write-ValidationIssue error "Invalid or incomplete argument: $argument"
            exit 2
        }
        $options[$key] = $args[$i + 1]
    }
    foreach ($key in $required) {
        if (-not $options.ContainsKey($key)) { Write-ValidationIssue error "Missing argument: -$key"; exit 2 }
    }
    exit (Invoke-PackageValidation @options)
}

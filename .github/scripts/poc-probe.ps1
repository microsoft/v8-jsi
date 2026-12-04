#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Local', 'Hosted', 'PoolA', 'PoolB', 'PoolBuild')][string]$Mode = 'Local',
    [ValidateSet('x64', 'arm64')][string]$Platform = 'x64',
    [switch]$CheckIdentity
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$pool = $Mode -like 'Pool*'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$notes = [Collections.Generic.List[string]]::new()

function Write-Evidence([string]$Line) {
    $notes.Add($Line)
    Write-Information $Line -InformationAction Continue
}

function Get-ToolVersion([string]$Tool, [string[]]$Arguments) {
    if ($Tool -and (Get-Command $Tool -CommandType Application -ErrorAction SilentlyContinue)) {
        $text = (& $Tool @Arguments 2>&1) -join ' '
        if ($LASTEXITCODE -eq 0 -and $text -match '\b\d+(?:\.\d+){1,4}\b') { return $Matches[0] }
    }
    return 'unavailable'
}

function Get-ImdsResponse($Client, [string]$Path, [switch]$HeadersOnly) {
    $request = [Net.Http.HttpRequestMessage]::new('GET', "http://169.254.169.254/metadata/$Path")
    $request.Headers.Add('Metadata', 'true')
    $response = $null
    try {
        $completion = if ($HeadersOnly) { 'ResponseHeadersRead' } else { 'ResponseContentRead' }
        $response = $Client.SendAsync($request, $completion).GetAwaiter().GetResult()
        $status = [int]$response.StatusCode
        $data = if (!$HeadersOnly -and $status -eq 200) {
            $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
        }
        return @{ Status = $status; Data = $data }
    } catch { return @{ Status = 'unavailable' } }
    finally { if ($response) { $response.Dispose() }; $request.Dispose() }
}

function Test-Endpoint([string]$Alias, [uri]$Uri, [switch]$RangeGet) {
    $budget = [Threading.CancellationTokenSource]::CreateLinkedTokenSource($networkBudget.Token)
    $budget.CancelAfter(4500)
    $token = $budget.Token
    $tcp = [Net.Sockets.TcpClient]::new()
    $tls = $request = $response = $null
    $phase = 'DNS'
    $connected = $false
    $redirect = $null
    try {
        $addresses = [Net.Dns]::GetHostAddressesAsync($Uri.DnsSafeHost).WaitAsync($token).GetAwaiter().GetResult()
        $phase = 'TCP'
        $tcp.ConnectAsync($addresses, 443, $token).GetAwaiter().GetResult()
        $connected = $true
        $phase = 'TLS'
        $tls = [Net.Security.SslStream]::new($tcp.GetStream())
        $options = [Net.Security.SslClientAuthenticationOptions]@{ TargetHost = $Uri.DnsSafeHost }
        $tls.AuthenticateAsClientAsync($options, $token).GetAwaiter().GetResult()
        $phase = 'HTTP'
        $method = if ($RangeGet) { 'GET' } else { 'HEAD' }
        $request = [Net.Http.HttpRequestMessage]::new($method, $Uri)
        $request.Headers.UserAgent.ParseAdd('v8-jsi-runner-probe/1.0')
        if ($RangeGet) { $request.Headers.Range = [Net.Http.Headers.RangeHeaderValue]::new(0, 0) }
        $response = $http.SendAsync($request, 'ResponseHeadersRead', $token).GetAwaiter().GetResult()
        $status = [int]$response.StatusCode
        Write-Evidence "$Alias DNS=ok TCP=ok TLS=ok HTTP=$status"
        $location = $response.Headers.Location
        if ($Alias -eq 'ado-package' -and $status -ge 300 -and $status -lt 400 -and $location -and
            $location.IsAbsoluteUri -and $location.Scheme -eq 'https' -and $location.IsDefaultPort -and
            $location.DnsSafeHost -match '^[a-z0-9-]+\.vsblob\.vsassets\.io$') {
            # Measure reachability without replaying the signed package URL.
            $redirect = [uri]"https://$($location.DnsSafeHost)/"
        }
    } catch {
        $result = if ($token.IsCancellationRequested) { 'timeout' } else { 'failed' }
        Write-Evidence "$Alias stopped at $phase ($result)"
    } finally {
        foreach ($resource in $response, $request, $tls, $tcp, $budget) { if ($resource) { $resource.Dispose() } }
    }
    return @{ Connected = $connected; Redirect = $redirect }
}

function Invoke-NetworkProbe {
    $feed = 'https://pkgs.dev.azure.com/ms/react-native/_packaging/react-native-public/nuget/v3'
    $endpoints = [ordered]@{
        github = 'https://github.com'; api = 'https://api.github.com'
        actions = 'https://pipelines.actions.githubusercontent.com'; codeload = 'https://codeload.github.com'
        results = 'https://results-receiver.actions.githubusercontent.com'; objects = 'https://objects.githubusercontent.com'
        releases = 'https://release-assets.githubusercontent.com'; lfs = 'https://github-cloud.githubusercontent.com'
        'lfs-s3' = 'https://github-cloud.s3.amazonaws.com'; nuget = 'https://api.nuget.org/v3/index.json'
        npm = 'https://registry.npmjs.org'; pypi = 'https://pypi.org/simple/'
        'pypi-files' = 'https://files.pythonhosted.org'
    }
    Write-Evidence 'artifact-blob-storage: not probed (wildcard host)'
    $networkBudget = [Threading.CancellationTokenSource]::new(110000)
    $http = [Net.Http.HttpClient]::new([Net.Http.SocketsHttpHandler]@{ UseProxy = $false; AllowAutoRedirect = $false; UseCookies = $false; MaxResponseDrainSize = 0 })
    try {
        if ($pool -and $env:POC_APPROVED_PRIVATE_HOST) {
            if ($env:POC_APPROVED_PRIVATE_HOST -notmatch '^[a-z0-9-]+(?:\.[a-z0-9-]+)+$') { throw 'Invalid private probe configuration' }
            $private = Test-Endpoint 'private destination' "https://$env:POC_APPROVED_PRIVATE_HOST/"
            if ($private.Connected) { throw 'Unexpected private TCP reachability' }
        } else { Write-Evidence 'Private destination: not tested' }
        foreach ($entry in $endpoints.GetEnumerator()) { $null = Test-Endpoint $entry.Key $entry.Value }
        $null = Test-Endpoint 'ado-feed' "$feed/index.json" -RangeGet
        $package = 'reactnative.v8jsi.windows/0.79.5/reactnative.v8jsi.windows.0.79.5.nupkg'
        $result = Test-Endpoint 'ado-package' "$feed/flat2/$package" -RangeGet
        if ($result.Redirect) { $null = Test-Endpoint 'ado-package-redirect' $result.Redirect }
        else { Write-Evidence 'ADO package redirect: not observed' }
    } finally { $http.Dispose(); $networkBudget.Dispose() }
}

function Invoke-StrictCet([string]$Vs) {
    if (!$Vs) { Write-Evidence 'CET: not tested (VS C++ tools unavailable)'; return 1 }
    $scratch = [IO.Directory]::CreateTempSubdirectory('v8-jsi-cet-')
    $savedTemp, $savedTmp = $env:TEMP, $env:TMP
    try {
        Get-ChildItem Env:CETRUN_*, Env:CL, Env:_CL_, Env:LINK, Env:_LINK_ -ErrorAction SilentlyContinue | Remove-Item
        $env:POC_VCVARS = Join-Path $Vs 'VC/Auxiliary/Build/vcvars64.bat'
        $env:POC_CET_DIR = $scratch.FullName
        $env:POC_CET_SRC = Join-Path $repo 'src/cetrun.c'
        $null = & $env:ComSpec /d /c 'call "%POC_VCVARS%" && cd /d "%POC_CET_DIR%" && cl /nologo /TC "%POC_CET_SRC%" /Fe:cetrun.exe' 2>&1
        if ($LASTEXITCODE -ne 0) { Write-Evidence 'CET: launcher compile failed'; return 1 }
        $env:TEMP = $env:TMP = $scratch.FullName
        $env:CETRUN_TIMEOUT_MS = '15000'
        if ($pool) { $env:CETRUN_REQUIRE_CET = '1' }
        # Use a no-argument child because cetrun quotes arguments that cmd.exe expects unquoted.
        $text = (& (Join-Path $scratch.FullName 'cetrun.exe') strict (Join-Path $env:SystemRoot 'System32/hostname.exe') 2>&1) -join "`n"
        $code = $LASTEXITCODE
        if ($text -match 'user_cet=(yes|no) forced_unavailable=0') {
            Write-Evidence "CET: user_cet=$($Matches[1]) forced_unavailable=0"
        }
        if ($text -match 'user_cet=no forced_unavailable=0' -and
            (($code -eq 6 -and $pool) -or ($code -eq 0 -and $text -match 'SKIP: user CET not available'))) {
            Write-Evidence 'CET: unavailable (strict child not started)'
            return 6
        }
        if ($code -eq 0 -and $text -match 'user_cet=yes forced_unavailable=0') {
            Write-Evidence 'CET: strict child passed'
            return 0
        }
        Write-Evidence "CET: strict child failed (launcher exit $code)"
        return 1
    } finally { $env:TEMP = $savedTemp; $env:TMP = $savedTmp; $scratch.Delete($true) }
}

$exitCode = 0
try {
    $osArch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    $processArch = [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant()
    $os = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 5
    $cpu = Get-CimInstance Win32_Processor -OperationTimeoutSec 5 | Select-Object -First 1
    $disk = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($repo)).AvailableFreeSpace
    Write-Evidence "OS: $($os.Version), boot UTC $($os.LastBootUpTime.ToUniversalTime().ToString('s')); OS/process: $osArch/$processArch"
    Write-Evidence ("CPU: {0}; RAM: {1:N1} GiB; free disk: {2:N1} GiB" -f $cpu.Name.Trim(), ($os.TotalVisibleMemorySize / 1MB), ($disk / 1GB))
    if ($env:ImageVersion -match '^\d+(?:\.\d+){1,4}$') { Write-Evidence "Runner image version: $env:ImageVersion" }
    Write-Evidence "PowerShell: $($PSVersionTable.PSVersion)"
    $vswhere = (Get-Command vswhere.exe -CommandType Application -ErrorAction SilentlyContinue).Source
    if (!$vswhere -and ${env:ProgramFiles(x86)}) { $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe' }
    $vs = $vsVersion = $cl = $clang = $sdk = $null
    Write-Evidence "vswhere: $(Get-ToolVersion $vswhere '-?')"
    if ($vswhere -and (Test-Path -LiteralPath $vswhere)) {
        $vsArgs = @('-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64')
        if ($pool) { $vsArgs += '-version', '[18.0,19.0)', '-requires', 'Microsoft.VisualStudio.Component.VC.Llvm.Clang' }
        if ($pool -and $Platform -eq 'arm64') { $vsArgs += '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' }
        $vs = & $vswhere @vsArgs -property installationPath 2>$null | Select-Object -First 1
        if ($LASTEXITCODE -ne 0) { $vs = $null }
        $vsVersion = & $vswhere @vsArgs -property installationVersion 2>$null | Select-Object -First 1
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($vsVersion)) { $vsVersion = $null }
        if ($vs) {
            $msvc = Get-Content (Join-Path $vs 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt') -ErrorAction SilentlyContinue | Select-Object -First 1
            $toolsArch = if ($osArch -eq 'arm64') { 'arm64' } else { 'x64' }
            $cl = (Get-Item (Join-Path $vs "VC/Tools/MSVC/$msvc/bin/Host$toolsArch/$toolsArch/cl.exe") -ErrorAction SilentlyContinue).VersionInfo.FileVersion
            if ([string]::IsNullOrWhiteSpace($cl)) { $cl = $null }
            $clang = Get-ToolVersion (Join-Path $vs "VC/Tools/Llvm/$toolsArch/bin/clang-cl.exe") '--version'
        }
    }
    $kits = (Get-ItemProperty 'HKLM:/SOFTWARE/Microsoft/Windows Kits/Installed Roots' -ErrorAction SilentlyContinue).KitsRoot10
    if ($kits) {
        $sdk = Get-ChildItem (Join-Path $kits 'Include') -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' -and (Test-Path (Join-Path $_.FullName 'um/windows.h')) } |
            Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty Name
    }
    Write-Evidence "VS: $($vsVersion ?? 'unavailable'); cl: $($cl ?? 'unavailable'); clang-cl: $($clang ?? 'unavailable'); SDK: $($sdk ?? 'unavailable')"
    $node = 'unavailable'
    if (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue) {
        $reported = (& node.exe -p 'process.version + process.arch' 2>$null) -join ' '
        if ($LASTEXITCODE -eq 0 -and $reported -match '^v\d+\.\d+\.\d+(x64|arm64|ia32)$') { $node = $reported }
    }
    Write-Evidence "Node (version/arch): $node"
    $python = 'unavailable'
    $pythonInfo = 'import platform,sysconfig;print(platform.python_version(),sysconfig.get_platform())'
    $pythonPattern = '^\d+\.\d+\.\d+ (win-amd64|win-arm64|win32)$'
    if ($node -match '^v(2[4-9]|[3-9]\d)\.') {
        $selected = (& node.exe --input-type=module -e @'
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const { ensureSupportedPython } = await import(pathToFileURL(process.argv[1]).href);
console.log = () => {};
const env = { ...process.env };
ensureSupportedPython(env);
process.stdout.write(execFileSync('python.exe', ['-c', 'import platform,sysconfig;print(platform.python_version(),sysconfig.get_platform())'], {env, timeout: 5000}));
'@ (Join-Path $repo 'scripts/build-common.ts') 2>$null) -join ' '
        if ($LASTEXITCODE -eq 0 -and $selected -match $pythonPattern) { $python = $selected }
    }
    Write-Evidence "Python (build-selected version/arch): $python"
    if (!$pool -and $python -eq 'unavailable') {
        $pythonOnPath = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue
        if ($pythonOnPath -and $pythonOnPath.Source -notlike '*\WindowsApps\*') {
            $reported = (& $pythonOnPath.Source -c $pythonInfo 2>$null) -join ' '
            if ($LASTEXITCODE -eq 0 -and $reported -match $pythonPattern) { Write-Evidence "Python (PATH version/arch): $reported" }
        }
    }
    $nasm = 'not applicable'
    if ($osArch -eq 'x64') {
        $nasm = Get-ToolVersion 'nasm.exe' '-v'
        foreach ($folder in $env:ProgramFiles, ${env:ProgramFiles(x86)}) {
            if ($folder -and $nasm -eq 'unavailable') { $nasm = Get-ToolVersion (Join-Path $folder 'NASM/nasm.exe') '-v' }
        }
    }
    $git = Get-ToolVersion 'git.exe' '--version'
    Write-Evidence "NASM: $nasm; Git: $git; Git LFS: $(Get-ToolVersion 'git.exe' @('lfs', 'version'))"
    Write-Evidence ".NET: $(Get-ToolVersion 'dotnet.exe' '--version'); Rust: $(Get-ToolVersion 'rustc.exe' '-V'); NuGet: $(Get-ToolVersion 'nuget.exe' 'help')"

    if ($Mode -ne 'Local') {
        $imds = [Net.Http.HttpClient]::new([Net.Http.SocketsHttpHandler]@{ UseProxy = $false; AllowAutoRedirect = $false; UseCookies = $false; MaxResponseDrainSize = 0 })
        $imds.Timeout = [TimeSpan]::FromSeconds(3)
        $imds.MaxResponseContentBufferSize = 32768
        try {
            if ($CheckIdentity) {
                $identity = Get-ImdsResponse $imds 'identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F' -HeadersOnly
                Write-Evidence "IMDS identity HTTP: $($identity.Status)"
                if ($identity.Status -is [int] -and $identity.Status -ge 200 -and $identity.Status -lt 300) {
                    if ($pool) { throw 'Unexpected managed identity response' }
                    Write-Evidence 'Finding: identity endpoint answered'
                }
            } else { Write-Evidence 'IMDS identity: not queried' }
            $metadata = Get-ImdsResponse $imds 'instance/compute?api-version=2025-04-07'
            Write-Evidence "IMDS compute HTTP: $($metadata.Status)"
            $vmHash = $null
            if ($metadata.Data.vmId -match '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') {
                $vmHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($metadata.Data.vmId.ToLowerInvariant())))
                Write-Evidence "IMDS VM ID SHA-256: $vmHash"
            }
            $image = $metadata.Data.version
            foreach ($field in @(@('size', $metadata.Data.vmSize, '^Standard_[a-z0-9_-]+$'), @('region', $metadata.Data.location, '^[a-z]+\d?$'), @('image version', $image, '^\d+(?:\.\d+){1,4}$'))) {
                if ($field[1] -match $field[2]) { Write-Evidence "IMDS $($field[0]): $($field[1])" }
            }
        } finally { $imds.Dispose() }
    }

    Invoke-NetworkProbe
    if ($pool -and ($osArch -ne $Platform -or $processArch -ne $Platform -or $node -notmatch "^v24\.\d+\.\d+$Platform$" -or
        !$cl -or $clang -eq 'unavailable' -or !$sdk -or $python -eq 'unavailable' -or $git -eq 'unavailable' -or $nasm -eq 'unavailable')) {
        throw 'Pool requires native Windows, PowerShell and Node 24, and the reported build tools'
    }
    if ($Mode -in 'PoolA', 'PoolB') {
        if ($env:GITHUB_RUN_ID -notmatch '^\d+$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^\d+$') { throw 'Invalid runner marker scope' }
        $marker = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) "v8-jsi-poc-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT.marker"
        if (Test-Path -LiteralPath $marker) { throw 'Runner marker already exists' }
        if (!$vmHash) { throw 'VM ID unavailable; independent allocation evidence required' }
        if ($Mode -eq 'PoolA') {
            Set-Content -LiteralPath $marker -Value 'runner isolation probe'
            "vm_hash=$vmHash" | Add-Content -LiteralPath $env:GITHUB_OUTPUT
            Write-Evidence 'Runner marker created'
        } else {
            if ($env:POC_PREVIOUS_VM_HASH -notmatch '^[a-f0-9]{64}$' -or $env:POC_PREVIOUS_VM_HASH -eq $vmHash) {
                throw 'Runner VM ID is reused or previous hash unavailable'
            }
            Write-Evidence 'Runner marker absent and VM ID differs'
        }
    }
    if ($osArch -eq 'arm64') { Write-Evidence 'CET: x64 probe not applicable' }
    elseif ($osArch -eq 'x64') {
        $cetVs = if ($vs -and $cl -and $sdk -and (Test-Path (Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'))) { $vs }
        $cet = Invoke-StrictCet $cetVs
        if ($pool -or ($cetVs -and $cet -ne 6)) { $exitCode = $cet }
    }
} catch {
    $exitCode = 1
    $reason = $_.Exception.Message
    if ($reason -notmatch '^(Invalid private probe configuration|Unexpected private TCP reachability|Unexpected managed identity response|Pool requires native Windows, PowerShell and Node 24, and the reported build tools|Invalid runner marker scope|Runner marker already exists|VM ID unavailable; independent allocation evidence required|Runner VM ID is reused or previous hash unavailable)$') {
        $reason = 'Probe failed during inventory or runner setup'
    }
    Write-Evidence $reason
} finally {
    if ($env:GITHUB_STEP_SUMMARY) {
        try { (@("### Runner probe ($Mode)", '```text') + $notes.ToArray() + '```') | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY }
        catch { Write-Evidence 'Summary unavailable' }
    }
}
exit $exitCode

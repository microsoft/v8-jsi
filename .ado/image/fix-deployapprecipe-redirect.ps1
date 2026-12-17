# Adds the System.Text.Json binding redirect that DeployAppRecipe.exe.config
# lacks in Visual Studio 18.13. DeployAppRecipe.exe loads the Visual Studio
# telemetry library, which references System.Text.Json 9.0.0.0, but the IDE
# ships a newer System.Text.Json, so every deployment fails with a
# FileLoadException. The redirect is copied from devenv.exe.config so it always
# matches the installed version, and the script does nothing once Visual Studio
# ships the redirect itself.
# Embedded base64-encoded as the "Script" of the windows-powershell-invokecommand
# artifact that follows windows-visualstudio-bootstrapper.
param(
    [string[]]$IdeFolder
)
$ErrorActionPreference = 'Stop'

if (-not $IdeFolder) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $IdeFolder = & $vswhere -all -products * -property installationPath |
        ForEach-Object { Join-Path $_ 'Common7\IDE' }
}

$namespace = 'urn:schemas-microsoft-com:asm.v1'
$query = "//a:dependentAssembly[a:assemblyIdentity/@name='System.Text.Json']"
foreach ($ide in $IdeFolder) {
    $source = Join-Path $ide 'devenv.exe.config'
    $target = Join-Path $ide 'DeployAppRecipe.exe.config'
    if (-not (Test-Path $source) -or -not (Test-Path $target)) {
        continue
    }

    $devenv = New-Object Xml.XmlDocument
    $devenv.Load($source)
    $devenvNs = New-Object Xml.XmlNamespaceManager $devenv.NameTable
    $devenvNs.AddNamespace('a', $namespace)
    $redirect = $devenv.SelectSingleNode($query, $devenvNs)
    if (-not $redirect) {
        Write-Host "No System.Text.Json redirect in $source"
        continue
    }

    $config = New-Object Xml.XmlDocument
    $config.PreserveWhitespace = $true
    $config.Load($target)
    $configNs = New-Object Xml.XmlNamespaceManager $config.NameTable
    $configNs.AddNamespace('a', $namespace)
    if ($config.SelectSingleNode($query, $configNs)) {
        Write-Host "$target already redirects System.Text.Json"
        continue
    }

    $binding = $config.SelectSingleNode('//a:assemblyBinding', $configNs)
    if (-not $binding) {
        Write-Host "No assemblyBinding element in $target"
        continue
    }

    $binding.AppendChild($config.ImportNode($redirect, $true)) | Out-Null
    $config.Save($target)
    Write-Host "Added the System.Text.Json redirect to $target"
}

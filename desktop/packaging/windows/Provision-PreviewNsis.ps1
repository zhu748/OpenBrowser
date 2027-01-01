# Provision a pinned official portable NSIS compiler in a disposable hosted
# Windows CI job. No machine-wide install, elevation, PATH, registry, fallback
# package manager or unverified provider.
[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $env:RUNNER_TEMP) {
    throw 'NSIS provisioning is only for a disposable GitHub-hosted Windows runner'
}

# Original release and published digest:
# https://sourceforge.net/projects/nsis/files/NSIS%203/3.11/nsis-3.11.zip/download
$version = '3.11'
$url = 'https://downloads.sourceforge.net/project/nsis/NSIS%203/3.11/nsis-3.11.zip'
$expected = 'c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1'
$expectedBytes = 2361546

$base = Get-Item -LiteralPath $env:RUNNER_TEMP
if (-not $base.PSIsContainer -or -not [IO.Path]::IsPathFullyQualified($base.FullName) -or
    ($base.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'Expected an ordinary hosted-runner temporary directory'
}
$stage = Join-Path $base.FullName ("openbrowser-nsis-$version-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $stage
$archive = Join-Path $stage 'nsis-3.11.zip'
$extract = Join-Path $stage 'portable'
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
if (-not (Test-Path -LiteralPath $curl -PathType Leaf)) { throw 'Windows curl.exe unavailable' }

# SourceForge's official download service may redirect to its HTTPS mirrors.
# Do not permit HTTP downgrade, unauthenticated archive fallback or a
# provider substitution. SourceForge HTML/error bodies fail the size/digest.
Write-Host "Downloading pinned official NSIS $version portable archive"
& $curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-redirs 8 --connect-timeout 15 --max-time 100 --retry 2 --retry-delay 2 --max-filesize 5000000 --output $archive $url
if ($LASTEXITCODE -ne 0) { throw "Official NSIS download failed: curl exit $LASTEXITCODE" }
if ((Get-Item -LiteralPath $archive).Length -ne $expectedBytes -or
    (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
    throw 'Official NSIS archive failed pinned size/SHA-256 check; refusing extraction'
}

# Only the exact reviewed archive is extracted, to a fresh runner-owned leaf.
Expand-Archive -LiteralPath $archive -DestinationPath $extract
$toolRoot = Join-Path $extract 'nsis-3.11'
$launcher = Join-Path $toolRoot 'makensis.exe'
$compiler = Join-Path $toolRoot 'Bin\makensis.exe'
foreach ($relative in @('makensis.exe', 'Bin\makensis.exe', 'Include\LogicLib.nsh', 'Include\x64.nsh', 'Plugins\x86-unicode\System.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $toolRoot $relative) -PathType Leaf)) { throw "Portable NSIS is missing $relative" }
}
if ((Get-FileHash -LiteralPath $launcher -Algorithm SHA256).Hash.ToLowerInvariant() -cne 'f497e92deb9f179f7b8f7553fcb3bd04f511bb2949e5e4a2aee80a10f7b20431' -or
    (Get-FileHash -LiteralPath $compiler -Algorithm SHA256).Hash.ToLowerInvariant() -cne '42850802704ecb11163f7e0329d35ee54bd288953200d4966e226d572848cfc5') {
    throw 'Extracted official NSIS launcher/compiler integrity check failed'
}
# Narrowly scope NSIS data discovery to the verified portable tree in this
# build process. No persistent setting or machine install is written.
$env:NSISDIR = $toolRoot
$reported = & $launcher /VERSION
if ($LASTEXITCODE -ne 0 -or ($reported -join '').Trim() -cne "v$version") {
    throw 'Unexpected NSIS version from the verified launcher'
}
Write-Host "Verified official NSIS v${version}: $launcher"
# Return only the absolute launcher path for explicit -MakeNsis use.
Write-Output $launcher
